import assert from "node:assert/strict";
import test from "node:test";
import {mkdtemp,readFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {arrange,audioClip,beats,bpm,bus,dB,env,hz,instrument,kick808,master,ms,norm,note,player,project,registry,render,s,sample,saturate,sec,section,sine,standalone,transition} from "../packages/sdk/src/index.js";
import {prepareProject} from "../packages/sdk/src/runtime.js";
import {compileProjectIr} from "../packages/sdk/src/ir.js";
import {NativeDevSession} from "../packages/sdk/src/dev/native-session.js";
import {channel,inspectWav} from "./audio-helpers.js";

test("section cuts and fades preserve the pre-boundary output of nonlinear and looped sample voices",async t=>{
  const root=await mkdtemp(join(tmpdir(),"audiocode-transition-voices-"));t.after(()=>rm(root,{recursive:true,force:true}));
  const signal=sine(hz(220)).gain(dB(-20));
  const source=await render(standalone(signal,{duration:sec(.2),executionContext:{projectRoot:root}}),"master");
  await registry(root).import(source.path,{as:"loop-tone"});
  const amplitude=env.adsr({attack:ms(20),decay:ms(30),sustain:norm(.7),release:ms(250)});
  const voices=[
    instrument(v=>saturate(sine(v.note).gain(dB(-20)),norm(.4),{kind:"soft"}),{ampEnvelope:amplitude}),
    ...[sample("loop-tone"),signal.freeze({duration:ms(200)})].map(source=>player(source,{rootNote:hz(220),mode:"gated",loop:{range:sec(.05,.15),crossfade:ms(5)},ampEnvelope:amplitude})),
  ];
  for(const [index,voice] of voices.entries())for(const sampleRate of [44100,48000,96000] as const){
    const part=note("A3",{duration:beats(4),velocity:norm(1)}).sound(voice);
    const reference=channel(inspectWav(await readFile((await render(standalone(part,{tempo:bpm(120),executionContext:{projectRoot:root}}),"master",{sampleRate,quality:"preview",intent:"preview"})).path)));
    for(const kind of ["cut","fade"] as const){
      const song=arrange(section("voice",{length:beats(2),layers:[part],transitionOut:kind==="cut"?transition.cut():transition.fade({duration:beats(1)})}));
      const authored=project({arrangement:song,tempo:bpm(120),master:master({input:bus({id:"main",input:song})}),executionContext:{projectRoot:root}});
      const full=await render(authored,"master",{sampleRate,quality:"preview",intent:"preview"});
      const wav=inspectWav(await readFile(full.path));
      let worst=0,worstFrame=0;
      for(let c=0;c<2;c++)for(const [frame,actual] of channel(wav,c).entries()){
        const scale=frame>=sampleRate?0:kind==="cut"?1:Math.min(1,2*(1-frame/sampleRate));
        const expected=Math.fround((reference[frame]??0)*Math.fround(scale));
        const error=Math.abs(actual-expected);if(error>worst){worst=error;worstFrame=frame;}
      }
      assert.ok(worst<1e-7,`voice ${index} ${sampleRate} ${kind}: pre-boundary reference ${worst} at ${worstFrame}`);
      const excerpt=await render(authored,"master",{sampleRate,quality:"preview",intent:"preview",range:sec(.91,1.09)});
      const meta=JSON.parse(await readFile(excerpt.manifestPath,"utf8"));
      assert.deepEqual((await readFile(excerpt.path)).subarray(44),wav.bytes.subarray(44+meta.range.startFrame*8,44+meta.range.endFrame*8));
      const prepared=(await prepareProject(authored)).prepared,expected=wav.bytes.subarray(44);
      for(const mode of ["fast","exact"] as const){
        const session=await NativeDevSession.open(prepared,sampleRate,mode);
        try{
          let cursor=0,n=0;
          while(cursor<session.opened.durationFrames){
            const end=Math.min(cursor+[1,127,511,513,8191][n++%5]!,session.opened.durationFrames);
            assert.deepEqual((await session.advanceFrames(cursor,end)).bytes.subarray(44),expected.subarray(cursor*8,end*8));cursor=end;
          }
          const target=Math.round(1.04*sampleRate),seek=await session.seekFrames(target);
          if(mode==="fast")assert.ok((seek.restoredFrame??0)>0,"restore at the cut boundary");
          for(let cursor=seek.cursorFrame;cursor<target+997;){
            const end=Math.min(cursor+8191,target+997);
            assert.deepEqual((await session.advanceFrames(cursor,end)).bytes.subarray(44),expected.subarray(cursor*8,end*8));cursor=end;
          }
        }finally{await session.close();}
      }
    }
  }
});

test("transition-only edits invalidate audio and retained state while reusing unchanged sources",async t=>{
  const root=await mkdtemp(join(tmpdir(),"audiocode-transition-edit-"));t.after(()=>rm(root,{recursive:true,force:true}));
  const sampleRate=48000;
  const clip=audioClip(sine(hz(330)).gain(dB(-25)).freeze({duration:ms(2000)}),{duration:beats(4)}).id("frozen");
  const part=note("A3",{duration:beats(8)}).sound(instrument(v=>saturate(sine(v.note).gain(dB(-25)),norm(.4)))).id("tone");
  const make=(fade:boolean)=>{
    const song=arrange(section("intro",{length:beats(4),layers:[part,clip],transitionOut:fade?transition.fade({duration:beats(2)}):transition.cut()}),section("outro",{length:beats(4),layers:[part],transitionOut:transition.cut()}));
    return project({arrangement:song,tempo:bpm(120),master:master({input:bus({id:"main",input:song})}),executionContext:{projectRoot:root}});
  };
  const before=make(false),after=make(true),a=compileProjectIr(before),b=compileProjectIr(after);
  assert.notEqual(a.projectHash,b.projectHash);assert.deepEqual(a.ir.patterns,b.ir.patterns);assert.deepEqual(a.ir.instruments,b.ir.instruments);assert.deepEqual(a.ir.materializations,b.ir.materializations);
  const initial=await render(before,"master",{sampleRate,quality:"preview",intent:"preview"});
  const initialPrepared=(await prepareProject(before)).prepared;
  const session=await NativeDevSession.open(initialPrepared,sampleRate,"fast");
  try{for(let cursor=0;cursor<session.opened.durationFrames;){const end=Math.min(cursor+8191,session.opened.durationFrames);await session.advanceFrames(cursor,end);cursor=end;}}finally{await session.close();}
  const changed=await render(after,"master",{sampleRate,quality:"preview",intent:"preview"});
  assert.notEqual(changed.nativePcmHash,initial.nativePcmHash);assert.equal(changed.cached,false);
  assert.ok(changed.cache.hits.some(value=>value.startsWith("materialization:")),"reuse the unchanged frozen source");
  const again=await render(after,"master",{sampleRate,quality:"preview",intent:"preview"});assert.equal(again.cached,true);assert.equal(again.nativePcmHash,changed.nativePcmHash);
  const fresh=await NativeDevSession.open((await prepareProject(after)).prepared,sampleRate,"fast");
  try{
    const target=Math.round(1.41*sampleRate),seek=await fresh.seekFrames(target);
    assert.equal(seek.restoredFrame??0,0,"the old transition's checkpoints cannot restore into the edited form");
    const expected=(await readFile(changed.path)).subarray(44);
    for(let cursor=seek.cursorFrame;cursor<target+997;){const end=Math.min(cursor+8191,target+997);assert.deepEqual((await fresh.advanceFrames(cursor,end)).bytes.subarray(44),expected.subarray(cursor*8,end*8));cursor=end;}
  }finally{await fresh.close();}
});

test("a later choke cannot change the nonlinear prefix of a section that already cuts",async t=>{
  const root=await mkdtemp(join(tmpdir(),"audiocode-transition-choke-"));t.after(()=>rm(root,{recursive:true,force:true}));
  const left=note("A3",{duration:beats(8),velocity:norm(1)}).sound(instrument(v=>saturate(sine(v.note).gain(dB(-20)),norm(.4))).chokeGroup("cut-kit"));
  const right=note("C4",{duration:beats(8),velocity:norm(1)}).sound(instrument(v=>sine(v.note).gain(dB(-20))).chokeGroup("cut-kit"));
  const song=arrange(section("left",{length:beats(2),layers:[left],transitionOut:transition.cut()}),section("right",{length:beats(2),layers:[right],transitionOut:transition.cut()}));
  const authored=project({arrangement:song,tempo:bpm(120),master:master({input:bus({id:"main",input:song})}),executionContext:{projectRoot:root}});
  for(const sampleRate of [44100,48000,96000] as const){
    const a=channel(inspectWav(await readFile((await render(standalone(left,{tempo:bpm(120),executionContext:{projectRoot:root}}),"master",{sampleRate,tail:"truncate"})).path)));
    const b=channel(inspectWav(await readFile((await render(standalone(right,{tempo:bpm(120),executionContext:{projectRoot:root}}),"master",{sampleRate,tail:"truncate"})).path)));
    const full=await render(authored,"master",{sampleRate,tail:"truncate",quality:"preview",intent:"preview"});
    let worst=0,where=0;
    for(const [frame,actual] of channel(inspectWav(await readFile(full.path))).entries()){
      const error=Math.abs(actual-(frame<sampleRate?a[frame]!:b[frame-sampleRate]!));
      if(error>worst){worst=error;where=frame;}
    }
    assert.ok(worst<1e-7,`${sampleRate}: choke changed the cut prefix by ${worst} at ${where}`);
  }
});

test("placed sidechains follow section envelopes while ghosts keep their project clock",async t=>{
  const root=await mkdtemp(join(tmpdir(),"audiocode-transition-detectors-"));t.after(()=>rm(root,{recursive:true,force:true}));
  const voice=instrument(v=>sine(v.note).gain(dB(-20)));
  const part=note("A3",{duration:beats(4)}).sound(voice).id("program");
  const detector=s(kick808()).pattern("x x x x").gain(dB(-10)).id("detector");
  const ghost=s(kick808()).pattern("x x x x").gain(dB(-10)).id("ghost");
  const song=arrange(section("fading",{length:beats(4),layers:[part,detector],transitionOut:transition.fade({duration:beats(2)})}),section("return",{length:beats(4),layers:[part],transitionOut:transition.cut()}));
  const options={amount:dB(-12),attack:ms(0),release:ms(100),hold:ms(10),detector:"peak" as const};
  const authored=(kind:"plain"|"placed"|"ghost")=>{
    const music=bus({id:"music",input:part});
    return project({arrangement:song,tempo:bpm(120),master:master({input:bus({id:"main",input:[kind==="plain"?music:music.duck(kind==="placed"?detector:ghost,options),bus({id:"detect",input:detector})]})}),executionContext:{projectRoot:root}});
  };
  for(const sampleRate of [44100,48000,96000] as const){
    const plain=authored("plain");
    const program=await render(plain,"music",{sampleRate,tail:"truncate",quality:"preview",intent:"preview"});
    const placed=await render(plain,"detect",{sampleRate,tail:"truncate",quality:"preview",intent:"preview"});
    const ghostAudio=await render(standalone(ghost.cycles(2),{tempo:bpm(120),executionContext:{projectRoot:root}}),"master",{sampleRate,range:sec(0,4),tail:"truncate",quality:"preview",intent:"preview"});
    await registry(root).import(program.path,{as:`program-${sampleRate}`});
    for(const [kind,source] of [["placed",placed],["ghost",ghostAudio]] as const){
      const name=`${kind}-${sampleRate}`;await registry(root).import(source.path,{as:name});
      const music=audioClip(sample(`program-${sampleRate}`),{duration:beats(8)}),detected=audioClip(sample(name),{duration:beats(8)});
      const referenceSong=arrange(music,detected),referenceDetector=bus({id:"reference-detector",input:detected});
      const reference=project({arrangement:referenceSong,tempo:bpm(120),master:master({input:bus({id:"reference-main",input:[bus({id:"reference-music",input:music}).duck(referenceDetector,options),referenceDetector]})}),executionContext:{projectRoot:root}});
      const actual=await render(authored(kind),"music",{sampleRate,tail:"truncate",quality:"preview",intent:"preview"});
      const expected=await render(reference,"reference-music",{sampleRate,tail:"truncate",quality:"preview",intent:"preview"});
      assert.equal(actual.nativePcmHash,expected.nativePcmHash,`${kind} ${sampleRate}: independently captured program and detector PCM`);
      const full=await render(authored(kind),"master",{sampleRate,quality:"preview",intent:"preview"});
      const pcm=(await readFile(full.path)).subarray(44),prepared=(await prepareProject(authored(kind))).prepared;
      const session=await NativeDevSession.open(prepared,sampleRate,"fast");
      try{
        for(let cursor=0;cursor<session.opened.durationFrames;){
          const end=Math.min(cursor+8191,session.opened.durationFrames);
          assert.deepEqual((await session.advanceFrames(cursor,end)).bytes.subarray(44),pcm.subarray(cursor*8,end*8));cursor=end;
        }
        const target=Math.round(3.13*sampleRate),seek=await session.seekFrames(target);assert.ok((seek.restoredFrame??0)>0);
        for(let cursor=seek.cursorFrame;cursor<target+997;){
          const end=Math.min(cursor+8191,target+997);
          assert.deepEqual((await session.advanceFrames(cursor,end)).bytes.subarray(44),pcm.subarray(cursor*8,end*8));cursor=end;
        }
      }finally{await session.close();}
    }
  }
});
