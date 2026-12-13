import assert from "node:assert/strict";
import test from "node:test";
import {mkdtemp, readFile, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {AudioCodeError, NotePattern, arrange, bus, master, project, section, beats, bpm, dB, env, hz, instrument, ms, norm, note, notes, render, sec, seq, sine, standalone, subtractive} from "../packages/sdk/src/index.js";
import {compileProjectIr, migrateIr} from "../packages/sdk/src/ir.js";
import {prepareProject} from "../packages/sdk/src/runtime.js";
import {NativeDevSession} from "../packages/sdk/src/dev/native-session.js";
import {channel, inspectWav} from "./audio-helpers.js";

const code = (expected:string) => (error:unknown) => error instanceof AudioCodeError && error.code === expected;
const rates = [44100,48000,96000] as const;

test("mono glide has structured SDK boundaries and explicit profile/migration isolation",()=>{
  const voice=(glide=ms(80))=>subtractive({oscillators:[{wave:"sine"}],glide});
  const compile=(synth:ReturnType<typeof instrument>)=>compileProjectIr(standalone(note("A3").sound(synth))).ir;
  assert.throws(()=>compile(voice()),code("INVALID_VOICE_COUNT"));
  assert.throws(()=>compile(voice().voices(2)),code("INVALID_VOICE_COUNT"));
  for(const glide of [null,{unit:"hz",value:1},{unit:"ms",value:-1},{unit:"ms",value:Infinity}]) {
    assert.throws(()=>voice(glide as never),code("INVALID_UNIT_VALUE"));
  }
  const frozen=voice().voices(1).freeze({note:hz(220),duration:ms(100)});
  const materialized=compileProjectIr(standalone(frozen)).ir;
  assert.equal(materialized.engineProfile.dspPrimitiveVersions.voiceGate,"5","nested instruments declare their voice profile");
  const mutable={unit:"ms",value:80};
  const snapshotted=voice(mutable as never).voices(1),before=compile(snapshotted);
  mutable.value=160;
  assert.deepEqual(compile(snapshotted),before,"the instrument snapshots caller-owned glide values");
  const ir=compile(voice().voices(1));
  assert.equal(ir.schemaVersion,"2.28");assert.equal(ir.engineProfile.dspPrimitiveVersions.voiceGate,"5");
  assert.deepEqual(compile(voice(ms(0))),compile(subtractive({oscillators:[{wave:"sine"}]})));
  for(const schemaVersion of ["2.26","2.25","2.24"]){
    const old=structuredClone(ir) as any;old.schemaVersion=schemaVersion;
    assert.throws(()=>migrateIr(old),code("UNSUPPORTED_SCHEMA_VERSION"));
  }
  for(const ampEnvelope of [null,{},123])assert.throws(()=>instrument(v=>sine(v.note),{ampEnvelope:ampEnvelope as never}),code("UNSUPPORTED_ARCHITECTURE_OPTION"));
  const amplitude=compile(instrument(v=>sine(v.note),{ampEnvelope:env.adsr({attack:ms(1),decay:ms(10),sustain:norm(.3),release:ms(20)})}));
  const stale=structuredClone(amplitude) as any;stale.schemaVersion="2.26";stale.engineProfile.compilerVersion="0.1.4";stale.engineProfile.dspPrimitiveVersions.voiceGate="2";
  assert.throws(()=>migrateIr(stale),code("ENGINE_PROFILE_MISMATCH"));
  const compatible=structuredClone(compile(voice(ms(0)))) as any;
  compatible.schemaVersion="2.26";compatible.engineProfile.compilerVersion="0.1.4";compatible.engineProfile.dspPrimitiveVersions.voiceGate="2";
  assert.deepEqual(migrateIr(compatible),compile(voice(ms(0))));
  const previous = structuredClone(amplitude) as any;
  previous.engineProfile.dspPrimitiveVersions.voiceGate = "3";
  assert.deepEqual(migrateIr(previous), amplitude, "unchoked analytic envelopes preserve their sound");
  const registryOne = structuredClone(amplitude) as any;
  registryOne.engineProfile.defaultRegistryVersion = "1";
  registryOne.engineProfile.dspPrimitiveVersions.voiceGate = "4";
  assert.deepEqual(migrateIr(registryOne), amplitude, "explicit old graphs keep their sound when profile tags migrate");
  const registryTwo = structuredClone(amplitude) as any;
  registryTwo.engineProfile.defaultRegistryVersion = "2";
  assert.deepEqual(migrateIr(registryTwo), amplitude, "registry 3 promotes only the tag of explicit registry-2 graphs");
  for (const version of ["2", "3"]) {
    const choked = structuredClone(compile(voice(ms(0)).chokeGroup("hats"))) as any;
    choked.engineProfile.dspPrimitiveVersions.voiceGate = version;
    assert.throws(()=>migrateIr(choked),code("ENGINE_PROFILE_MISMATCH"));
  }
});

// Independent analytic reference, not the native envelope or a second rendering
// of the authored envelope. Multiplying an unshaped SDK sine isolates amplitude
// from the pre-existing oscillator phase arithmetic.
function heldLevel(time:number,curve:"linear"|"exponential",sustain:number):number {
  if(time<.0113){const fraction=time/.0113;return curve==='linear'?fraction:fraction**2;}
  if(time<.025){const fraction=(time-.0113)/.0137;return curve==='exponential'&&sustain>0?Math.exp(Math.log(sustain)*fraction):1-(1-sustain)*fraction;}
  return sustain;
}

test("synth ADSR PCM matches independent attack/decay/release curves at every rate",async t=>{
  const root=await mkdtemp(join(tmpdir(),'audiocode-envelope-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const project=(voice:ReturnType<typeof instrument>,off:number)=>standalone(notes(['A3'],{duration:beats(off*10),velocity:norm(1)}).sound(voice),{tempo:bpm(600),executionContext:{projectRoot:root}});
  const unshaped=instrument(()=>sine(hz(220)).gain(dB(-12)));
  for(const sampleRate of rates){
    const raw=channel(inspectWav(await readFile((await render(project(unshaped,.1),'master',{sampleRate})).path)));
    const curves:Float32Array[]=[];
    for(const curve of ['linear','exponential'] as const)for(const sustain of [.3,0])for(const off of [.005,.020,.040]){
      const voice=instrument(()=>sine(hz(220)).gain(dB(-12)),{ampEnvelope:env.adsr({attack:ms(11.3),decay:ms(13.7),sustain:norm(sustain),release:ms(17.9),curve})});
      const authored=project(voice,off), full=await render(authored,'master',{sampleRate});
      const wav=inspectWav(await readFile(full.path));
      const position=off*sampleRate,lower=Math.floor(position);
      const offFrame=position-lower===.5?lower+(lower%2):Math.round(position),offTime=offFrame/sampleRate;
      let worst=0;
      for(let c=0;c<2;c++)for(const [frame,actual] of channel(wav,c).entries()){
        const time=frame/sampleRate;
        const level=frame<offFrame?heldLevel(time,curve,sustain):heldLevel(offTime,curve,sustain)*Math.max(0,1-(frame-offFrame)/sampleRate/.0179);
        const expected=raw[frame]!*Math.fround(level);
        worst=Math.max(worst,Math.abs(actual-expected));
      }
      assert.ok(worst<1e-7,`${sampleRate} ${curve} sustain=${sustain} off=${off}: ${worst}`);
      if(sustain===.3&&off===.040)curves.push(channel(wav));
      const warm=await render(authored,'master',{sampleRate});assert.equal(warm.cached,true);assert.equal(warm.nativePcmHash,full.nativePcmHash);
    }
    assert.ok(curves[0]!.some((value,index)=>Math.abs(value-curves[1]![index]!)>.01),'the authored curves must produce distinct PCM');
    t.diagnostic(`${sampleRate} Hz: 12 complete independent ADSR references pass`);
  }
});

function monoProject(root:string){
  const voice=subtractive({oscillators:[{wave:'sine',level:dB(-18)}],glide:ms(2000),ampEnvelope:env.adsr({attack:ms(80),decay:ms(30),sustain:norm(.6),release:ms(1200)})}).voices(1);
  const part=NotePattern.from(seq(note('A3',{duration:beats(1.5),velocity:norm(1)}),note('A5',{duration:beats(1.5),velocity:norm(1)}),note('A2',{duration:beats(1.5),velocity:norm(1)}),note('A4',{duration:beats(1.5),velocity:norm(1)}))).sound(voice).cycles(2);
  const song=arrange(section('phrase',{length:beats(12),layers:[part]}));
  return project({arrangement:song,master:master({input:bus({id:'main',input:song})}),tempo:bpm(120),executionContext:{projectRoot:root}});
}

test("mono glide retained chunks, non-origin restores and exact excerpts equal offline PCM",async t=>{
  const root=await mkdtemp(join(tmpdir(),'audiocode-glide-state-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const authored=monoProject(root);
  const ir=compileProjectIr(authored).ir;assert.equal(Object.keys(ir.instruments).length,1);
  for(const sampleRate of rates){
    const full=await render(authored,'master',{sampleRate,quality:'preview',intent:'preview',tail:'truncate'});
    const fullManifest=JSON.parse(await readFile(full.manifestPath,'utf8'));
    assert.equal(fullManifest.engineProfile.dspPrimitiveVersions.voiceGate,'5');
    const bytes=await readFile(full.path);
    const pcm=channel(inspectWav(bytes));
    // Closed-form geometric-series phase, independent of the native per-frame
    // pitch/phase recurrence. Positive crossings are immune to the ADSR gain.
    const targets=[220,880,110,440,220,880,110,440];
    let from=targets[0]!;
    for(let event=0;event<targets.length;event++){
      if(event>0)from=from*(targets[event-1]!/from)**(.5/2);
      const target=targets[event]!,start=event*sampleRate/2,end=Math.min((event+1)*sampleRate/2,pcm.length);
      const logStep=Math.log(target/from)/(2*sampleRate);
      const cycles=(age:number)=>{
        const whole=Math.floor(age),fraction=age-whole;
        return logStep===0?age*from/sampleRate:from/sampleRate*(Math.expm1(whole*logStep)/Math.expm1(logStep)+fraction*Math.exp(whole*logStep));
      };
      let crossings=0,worst=0;
      for(let frame=start+1;frame<end;frame++)if(pcm[frame-1]!<0&&pcm[frame]!>=0){
        const fraction=-pcm[frame-1]!/(pcm[frame]!-pcm[frame-1]!);
        const phase=cycles(frame-1-start+fraction);
        worst=Math.max(worst,Math.abs(phase-Math.round(phase)));crossings++;
      }
      assert.ok(crossings>30,`note ${event} must contain actual pitched PCM`);
      assert.ok(worst<.002,`${sampleRate} note ${event}: geometric pitch phase error ${worst} cycles`);
    }
    const expected=bytes.subarray(44);
    const range=await render(authored,'master',{sampleRate,quality:'preview',intent:'preview',tail:'truncate',range:sec(.713,2.043)});
    const manifest=JSON.parse(await readFile(range.manifestPath,'utf8'));
    assert.deepEqual((await readFile(range.path)).subarray(44),expected.subarray(manifest.range.startFrame*8,manifest.range.endFrame*8));
    const prepared=(await prepareProject(authored)).prepared;
    for(const mode of ['fast','exact'] as const){
      const session=await NativeDevSession.open(prepared,sampleRate,mode);
      try{
        let cursor=0,index=0;
        while(cursor<session.opened.durationFrames){
          const end=Math.min(cursor+[1,127,511,512,513,4093,8191][index++%7]!,session.opened.durationFrames);
          assert.deepEqual((await session.advanceFrames(cursor,end)).bytes.subarray(44),expected.subarray(cursor*8,end*8));cursor=end;
        }
        let restored=false;
        for(const at of [2.63,.731,3.13,5.23]){
          const frame=Math.round(at*sampleRate),seek=await session.seekFrames(frame);
          restored ||= (seek.restoredFrame??0)>0;assert.ok(seek.checkpointStateBytes<=16*1024*1024);
          // Release spans the native one-second checkpoint at t=5.
          if(mode==='fast'&&at===5.23)assert.ok((seek.restoredFrame??0)>4.25*sampleRate,'restore a checkpoint inside the amplitude release');
          for(let cursor=seek.cursorFrame;cursor<frame+997;){
            const end=Math.min(cursor+8191,frame+997);
            assert.deepEqual((await session.advanceFrames(cursor,end)).bytes.subarray(44),expected.subarray(cursor*8,end*8));cursor=end;
          }
        }
        if(mode==='fast')assert.ok(restored,'must restore an actual non-origin voice checkpoint');
      }finally{await session.close();}
      const restarted=await NativeDevSession.open(prepared,sampleRate,mode);
      try{
        const target=Math.round(5.23*sampleRate),seek=await restarted.seekFrames(target);
        if(mode==='fast')assert.ok((seek.restoredFrame??0)>4.25*sampleRate,'a fresh process restores persisted release and glide state');
        for(let cursor=seek.cursorFrame;cursor<target+997;){
          const end=Math.min(cursor+8191,target+997);
          assert.deepEqual((await restarted.advanceFrames(cursor,end)).bytes.subarray(44),expected.subarray(cursor*8,end*8));cursor=end;
        }
      }finally{await restarted.close();}
    }
  }
});


test("glide keeps strict voice overflow as a structured native refusal",async t=>{
  const root=await mkdtemp(join(tmpdir(),'audiocode-glide-overflow-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const voice=subtractive({oscillators:[{wave:'sine'}],glide:ms(100)}).voices(1,{steal:'none'});
  const authored=standalone(notes(['A3','A4']).sound(voice),{executionContext:{projectRoot:root}});
  await assert.rejects(render(authored,'master'),code('VOICE_OVERFLOW'));
});
