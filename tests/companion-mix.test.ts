import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {standalone,sine,hz,dB,ms} from '../packages/sdk/src/index.js';
import {prepareProject} from '../packages/sdk/src/runtime.js';
import {NativeDevSession} from '../packages/sdk/src/dev/native-session.js';
import {validateAdjustments,validateMixState,validateRemovedMixTargets,sameAdjustments} from '../packages/sdk/src/dev/mix.js';

const hash='sha256:'+'a'.repeat(64);
const point={kind:'graph' as const,id:'main',trimDb:-6,mute:false,solo:false};
test('mix boundary rejects malformed, duplicate and mutable adjustment/state snapshots',()=>{
  for(const invalid of [null,{},[null],[{...point,trimDb:NaN}],[{...point,trimDb:13}],[{...point,id:'../other'}],[{...point,kind:'master'}],[{...point,extra:true}],[point,point],Array(65).fill(point)]) assert.throws(()=>validateAdjustments(invalid),{code:'INVALID_MIX'});
  const original={...point};const copy=validateAdjustments([original]);original.trimDb=-3;
  assert.equal(copy[0]!.trimDb,-6);assert.ok(Object.isFrozen(copy)&&Object.isFrozen(copy[0]));
  for(const value of [{generation:-1,hash,graphIdentity:null,adjustments:[]},{generation:0,hash:'no',graphIdentity:null,adjustments:[]},{generation:0,hash,graphIdentity:null,adjustments:[{...point,trimDb:0}]}])assert.throws(()=>validateMixState(value),{code:'INVALID_SESSION_FRAME'});
  assert.throws(()=>validateRemovedMixTargets([{kind:'graph',id:'main',reason:'missing'},{kind:'graph',id:'main',reason:'incompatible'}]),{code:'INVALID_SESSION_FRAME'});
  assert.equal(sameAdjustments([point],[{...point,trimDb:-5.999}]),false);
});

test('typed native mix bridge validates acknowledged takes, real PCM, revisions and reset at all rates',async()=>{
  const root=await mkdtemp(join(tmpdir(),'audiocode-mix-bridge-'));
  const make=(gain=-9,id='mix-tone')=>standalone(sine(hz(220)).gain(dB(gain)).id(id),{duration:ms(400),executionContext:{projectRoot:root}});
  const base=(await prepareProject(make())).prepared;
  const edit=(await prepareProject(make(-12))).prepared;
  const replaced=(await prepareProject(make(-12,'replacement-tone'))).prepared;
  const ready=async(owner:NativeDevSession,generation:number)=>{
    const deadline=Date.now()+5000;
    while(Date.now()<deadline){const status=await owner.candidateStatus(generation);if(status.state==='ready')return;if(status.state==='failed')assert.fail(JSON.stringify(status.error));await new Promise(resolve=>setTimeout(resolve,5));}
    assert.fail('native candidate did not prepare');
  };
  try {
    for(const rate of [44100,48000,96000] as const){
      const owner=await NativeDevSession.open(base,rate,'interactive');
      const reference=await NativeDevSession.open(base,rate,'interactive');
      try {
        assert.equal(owner.opened.mixState!.generation,0);
        const take=owner.opened.takeId;
        const request={...point};const pending=owner.applyMix(base.projectHash,0,[request]);request.trimDb=-3;
        const accepted=await pending;
        assert.equal(accepted.mixState.adjustments[0]!.trimDb,-6);
        assert.equal(owner.opened.mixState!.hash,accepted.mixHash);
        assert.notEqual(accepted.takeId,take);assert.equal(owner.opened.takeId,accepted.takeId);
        assert.equal(accepted.transitionFrames,0);
        const frames=Math.floor(rate/20);
        const actual=await owner.advanceFrames(0,frames);const neutral=await reference.advanceFrames(0,frames);
        assert.deepEqual(actual.channelPeaks?.find(([kind])=>kind==='graph'),['graph','main',[-15,-15,-15]]);
        assert.deepEqual(neutral.channelPeaks?.find(([kind])=>kind==='graph'),['graph','main',[-9,-9,-9]]);
        for(let i=44;i<actual.bytes.length;i+=4)assert.ok(Math.abs(actual.bytes.readFloatLE(i)-neutral.bytes.readFloatLE(i)*10**(-6/20))<1e-6);
        await assert.rejects(owner.applyMix(base.projectHash,0,[]),{code:'STALE_MIX'});
        await assert.rejects(owner.applyMix(base.projectHash,1,[{...point,id:'missing'}]),{code:'UNKNOWN_MIX_TARGET'});
        assert.equal(owner.opened.mixState!.generation,1);
        const reset=await owner.applyMix(base.projectHash,1,[]);assert.equal(reset.transitionFrames,Math.ceil(rate*3/1000));
        await owner.seekFrames(0);assert.deepEqual((await owner.advanceFrames(0,frames)).bytes.subarray(44),neutral.bytes.subarray(44));
        await owner.applyMix(base.projectHash,2,[{...point,trimDb:-6.123456789012345}]);
        const state=owner.opened.mixState!;
        // Reopened owners restore the acknowledged snapshot before any PCM.
        for(const [prepared,compatible] of [[base,true],[edit,true],[replaced,false]] as const){
          const reopened=await NativeDevSession.open(prepared,rate,'interactive');
          const control=await NativeDevSession.open(prepared,rate,'interactive');
          try {
            const restored=await reopened.restoreMix(prepared.projectHash,state);
            assert.equal(restored.mixGeneration,state.generation);assert.equal(restored.transitionFrames,0);
            assert.equal(restored.mixState.graphIdentity,reopened.opened.mixState!.graphIdentity);
            assert.deepEqual(restored.removedMixTargets,compatible?[]:[{kind:'graph',id:'main',reason:'incompatible'}]);
            if(compatible)await control.applyMix(prepared.projectHash,0,state.adjustments);
            assert.deepEqual((await reopened.advanceFrames(0,frames)).bytes.subarray(44),(await control.advanceFrames(0,frames)).bytes.subarray(44));
            await assert.rejects(reopened.restoreMix(prepared.projectHash,state),{code:'STALE_MIX'});
            await reopened.applyMix(prepared.projectHash,state.generation,[]);
          } finally {await Promise.all([reopened.close(),control.close()]);}
        }
        await owner.prepareRevision(edit,1);await ready(owner,1);
        const revised=await owner.applyRevision(1);
        assert.equal(revised.mixState.generation,3);assert.deepEqual(revised.removedMixTargets,[]);
        assert.ok(sameAdjustments(revised.mixState.adjustments,state.adjustments));assert.notEqual(revised.mixState.hash,state.hash);
        assert.equal(owner.opened.mixState!.hash,revised.mixState.hash);
        await assert.rejects(owner.applyMix(base.projectHash,3,[]),{code:'STALE_MIX'});
        await owner.prepareRevision(replaced,2);await ready(owner,2);
        const changed=await owner.applyRevision(2);
        assert.deepEqual(changed.removedMixTargets,[{kind:'graph',id:'main',reason:'incompatible'}]);assert.deepEqual(owner.opened.mixState!.adjustments,[]);
        assert.ok(Object.isFrozen(changed.mixState)&&Object.isFrozen(changed.removedMixTargets));
      } finally {await Promise.all([owner.close(),reference.close()]);}
    }
    const exact=await NativeDevSession.open(base,48000,'exact');
    try {
      assert.equal(exact.opened.mixState,null);
      assert.equal((await exact.advanceFrames(0,2400)).channelPeaks,undefined);
      await assert.rejects(exact.applyMix(base.projectHash,0,[point]),{code:'UNSUPPORTED_MIX_MODE'});
    } finally {await exact.close();}
  } finally {await rm(root,{recursive:true,force:true});}
});


test('native short, late, replaced and final-frame loop ranges retain mix and match authored PCM at every rate',async(t)=>{
 const root=await mkdtemp(join(tmpdir(),'audiocode-loop-rates-'));
 const make=(gain:number)=>standalone(sine(hz(220)).gain(dB(gain)).id('loop-tone'),{duration:ms(64010),executionContext:{projectRoot:root}});
 try{
  const base=(await prepareProject(make(-9))).prepared;
  // Independently authored -15 dB signal is the reference for -9 plus -6 trim.
  const authored=(await prepareProject(make(-15))).prepared;
  for(const rate of [44100,48000,96000] as const){
   const owner=await NativeDevSession.open(base,rate,'interactive');
   const reference=await NativeDevSession.open(authored,rate,'interactive');
   try{
    const mix=await owner.applyMix(base.projectHash,0,[point]);
    const end=owner.opened.durationFrames;assert.equal(end,Math.round(64.01*rate));
    const ranges=[[0,2*rate],[2*rate,4*rate],[6*rate,8*rate],[62*rate,64*rate],[0,Math.round(.01*rate)],[64*rate,end],[end-1,end]];
    let checkedFrames=0;
    for(const [start,stop] of ranges){
     let firstHash:string|undefined;let firstPcm:Buffer|undefined;
     for(let wrap=0;wrap<3;wrap++){
      // Seeking to the current cursor is intentionally a no-op. Force the
      // same reset path at positive destinations before comparing wrap hashes;
      // continuous oscillator history and bounded reset history are distinct.
      if(start!>0){await owner.seekFrames(0);await reference.seekFrames(0);}
      const seek=await owner.seekFrames(start!);await reference.seekFrames(start!);
      if(start!>0)assert(seek.initialization,'positive destinations use native reset history');
      assert.equal(seek.cursorFrame,start);assert.equal(owner.opened.mixState!.hash,mix.mixHash);
      assert.equal(owner.opened.mixState!.generation,1);assert.deepEqual(owner.opened.mixState!.adjustments,[point]);
      const digest=createHash('sha256'),chunks:Buffer[]=[];let peak=0,part=0;
      for(let cursor=start!;cursor<stop!;){
       const next=Math.min(stop!,cursor+Math.floor(rate/(part++%2?30:20)));
       const actual=await owner.advanceFrames(cursor,next),expected=await reference.advanceFrames(cursor,next);
       assert.equal(actual.startFrame,cursor);assert.equal(actual.endFrame,next);assert.equal(actual.sampleRate,rate);
       assert.equal(actual.bytes.readUInt32LE(24),rate);assert.equal(actual.bytes.length,44+(next-cursor)*8);
       assert.equal(actual.takeId,seek.takeId);digest.update(actual.bytes.subarray(44));chunks.push(actual.bytes.subarray(44));
       for(let offset=44;offset<actual.bytes.length;offset+=4){
        const value=actual.bytes.readFloatLE(offset),oracle=expected.bytes.readFloatLE(offset);
        assert(Number.isFinite(value));assert(Math.abs(value-oracle)<1e-6,`${rate} Hz ${cursor} frame authored mix reference`);
        peak=Math.max(peak,Math.abs(value));
       }
       checkedFrames+=next-cursor;cursor=next;
      }
      assert(peak>0,'each native range, including the final frame, contains source PCM');
      const pcmHash=digest.digest('hex'),pcm=Buffer.concat(chunks);
      if(firstHash){
       let maxDifference=0,differentBytes=0;for(let i=0;i<pcm.length;i+=4){maxDifference=Math.max(maxDifference,Math.abs(pcm.readFloatLE(i)-firstPcm!.readFloatLE(i)));if(pcm.readUInt32LE(i)!==firstPcm!.readUInt32LE(i))differentBytes++;}
       assert.equal(pcmHash,firstHash,JSON.stringify({rate,start,stop,wrap,maxDifference,differentSamples:differentBytes}));
      }else{firstHash=pcmHash;firstPcm=pcm;}
     }
    }
    const muted=await owner.applyMix(base.projectHash,1,[{...point,mute:true}]);
    for(let wrap=0;wrap<3;wrap++){
     await owner.seekFrames(64*rate);const audio=await owner.advanceFrames(64*rate,end);
     assert.equal(owner.opened.mixState!.hash,muted.mixHash);
     for(let offset=44;offset<audio.bytes.length;offset+=4)assert(audio.bytes.readFloatLE(offset)===0,'muted PCM is signed or unsigned zero');
    }
    await owner.applyMix(base.projectHash,2,[]);
    const neutral=await NativeDevSession.open(base,rate,'interactive');
    try{
     await owner.seekFrames(64*rate);await neutral.seekFrames(64*rate);
     assert.deepEqual((await owner.advanceFrames(64*rate,end)).bytes.subarray(44),(await neutral.advanceFrames(64*rate,end)).bytes.subarray(44),'reset returns exact authored PCM after late wrapping');
    }finally{await neutral.close();}
    t.diagnostic(JSON.stringify({rate,ranges:ranges.length,wrapsPerRange:3,checkedFrames,mutedWraps:3,reset:true}));
   }finally{await Promise.all([owner.close(),reference.close()]);}
  }
 }finally{await rm(root,{recursive:true,force:true});}
});
