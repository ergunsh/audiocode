import assert from "node:assert/strict";
import test from "node:test";
import {mkdtemp, readFile, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {AudioCodeError, arrange, audioClip, bars, beats, bpm, bus, dB, hz, instrument, master, meterMap, ms, note, project, registry, render, sample, sec, section, sine, standalone, transition, type Transition} from "../packages/sdk/src/index.js";
import {compileProjectIr, migrateIr} from "../packages/sdk/src/ir.js";
import {prepareProject} from "../packages/sdk/src/runtime.js";
import {NativeDevSession} from "../packages/sdk/src/dev/native-session.js";
import {channel, inspectWav} from "./audio-helpers.js";

const code = (expected: string) => (error: unknown) => error instanceof AudioCodeError && error.code === expected;
const voice = instrument(() => sine(hz(220)).gain(dB(-20)));
const part = () => note("A3", {duration: beats(8)}).sound(voice);
const routed = (song: ReturnType<typeof arrange>, root?: string) => project({arrangement: song, tempo: bpm(120), master: master({input: bus({id:"main",input:song})}), ...(root ? {executionContext:{projectRoot:root}} : {})});

test("section transitions snapshot units, preserve transforms, resolve precedence and reject ambiguous form", () => {
  const mutable = {unit:"beats",value:1};
  const fade = transition.fade({duration:mutable as never}); mutable.value=99;
  assert.equal(fade.duration!.value,1);
  for(const duration of [null,{unit:"ms",value:1},{unit:"beats",value:0},{unit:"bars",value:Infinity}]) {
    assert.throws(()=>transition.fade({duration:duration as never}),code("INVALID_TRANSITION"));
  }
  assert.throws(()=>transition.overlap(null as never),code("INVALID_TRANSITION"));
  assert.throws(()=>section("bad",{length:beats(2),layers:[part()],transitionIn:{} as never}),code("INVALID_TRANSITION"));
  const base=section("base",{length:beats(2),layers:[part()],transitionOut:fade});
  assert.equal(base.id("renamed").withLayer(part()).transitionOut,fade);
  const next=section("next",{length:beats(2),layers:[part()],transitionIn:transition.cut()});
  assert.throws(()=>compileProjectIr(routed(arrange(base,next))),code("AMBIGUOUS_TRANSITION"));
  for(const [incoming,outgoing] of [[transition.overlap({duration:beats(1)}),undefined],[undefined,transition.overlap({duration:beats(1)})]] as const) {
    assert.throws(()=>compileProjectIr(routed(arrange(section("edge",{length:beats(2),layers:[part()],...(incoming?{transitionIn:incoming}:{}),...(outgoing?{transitionOut:outgoing}:{})})))),code("INVALID_TRANSITION"));
  }
  for(const value of [transition.fade({duration:beats(3)}),transition.overlap({duration:beats(3)})]) {
    assert.throws(()=>compileProjectIr(routed(arrange(section("left",{length:beats(2),layers:[part()],transitionOut:value}),section("right",{length:beats(2),layers:[part()]})))),code("INVALID_TRANSITION"));
  }
  const repeated=base.repeat(2,{variations:[s=>s,s=>section("changed",{length:beats(2),layers:s.layers,transitionOut:transition.cut()})]});
  const ir=compileProjectIr(routed(arrange(repeated))).ir;
  const items=ir.arrangements[ir.roots.arrangement]!.items;
  assert.equal(items[1]!.kind,"section");
  assert.equal((items[1] as any).transitionOut.kind,"cut");
  const stale=structuredClone(ir) as any;stale.schemaVersion="2.27";stale.engineProfile.compilerVersion="0.1.6";
  assert.throws(()=>migrateIr(stale),code("UNSUPPORTED_SCHEMA_VERSION"));
  const oldCut=structuredClone(ir) as any;oldCut.engineProfile.dspPrimitiveVersions.sectionTransition="1";
  assert.throws(()=>migrateIr(oldCut),code("ENGINE_PROFILE_MISMATCH"));
  const song=arrange(
    section("four",{length:beats(4),layers:[part()],transitionOut:transition.overlap({duration:bars(.5)})}),
    section("three",{length:bars(1),layers:[part()]}));
  const meter=meterMap([{at:beats(0),numerator:4,denominator:4},{at:beats(4),numerator:3,denominator:4}]);
  // Build its routed form with the same authored map: start=2, one bar spans
  // half a 4/4 bar and half a 3/4 bar, so the final end is beat 5.5.
  const compiled=compileProjectIr(project({arrangement:song,meterMap:meter,master:master({input:bus({id:"main",input:song})})}));
  assert.deepEqual(compiled.ir.standalone.arrangement!.durationBeats,{numerator:"11",denominator:"2"});
});

test("native section envelopes, cuts and overlap match independent source sums at all rates", async t => {
  const root=await mkdtemp(join(tmpdir(),"audiocode-transitions-"));t.after(()=>rm(root,{recursive:true,force:true}));
  const cases: {name:string;out?:Transition;incoming?:Transition;start:number;left:(t:number)=>number;right:(t:number)=>number}[]=[
    {name:"natural",start:1,left:()=>1,right:()=>1},
    {name:"cut-out",out:transition.cut(),start:1,left:t=>t<1?1:0,right:()=>1},
    {name:"cut-in",incoming:transition.cut(),start:1,left:t=>t<1?1:0,right:()=>1},
    {name:"fade-out",out:transition.fade({duration:beats(1)}),start:1,left:t=>Math.max(0,Math.min(1,(1-t)/.5)),right:()=>1},
    {name:"fade-in",incoming:transition.fade({duration:beats(1)}),start:1,left:()=>1,right:t=>Math.max(0,Math.min(1,t/.5))},
    {name:"overlap-out",out:transition.overlap({duration:beats(.5)}),start:.75,left:()=>1,right:()=>1},
    {name:"overlap-in",incoming:transition.overlap({duration:beats(.5)}),start:.75,left:()=>1,right:()=>1},
  ];
  for(const sampleRate of [44100,48000,96000] as const) {
    const raw=channel(inspectWav(await readFile((await render(standalone(part(),{tempo:bpm(120),executionContext:{projectRoot:root}}),"master",{sampleRate,tail:"truncate"})).path)));
    for(const scenario of cases) {
      const left=part().id("left-part"),right=part().id("right-part");
      const song=arrange(section("left",{length:beats(2),layers:[left],...(scenario.out?{transitionOut:scenario.out}:{})}),section("right",{length:beats(2),layers:[right],...(scenario.incoming?{transitionIn:scenario.incoming}:{})}));
      const authored=routed(song,root);
      const result=await render(authored,"master",{sampleRate,tail:"truncate",quality:"preview",intent:"preview"});
      const wav=inspectWav(await readFile(result.path));
      assert.equal(wav.frames,(scenario.start+1)*sampleRate);
      let worst=0;
      for(let c=0;c<2;c++)for(const [frame,actual] of channel(wav,c).entries()) {
        const local=frame-scenario.start*sampleRate;
        const a=Math.fround(raw[frame]!*Math.fround(scenario.left(frame/sampleRate)));
        const b=local<0?0:Math.fround(raw[local]!*Math.fround(scenario.right(local/sampleRate)));
        worst=Math.max(worst,Math.abs(actual-Math.fround(a+b)));
      }
      assert.ok(worst<1e-7,`${sampleRate} ${scenario.name}: ${worst}`);
      // Explicit taps must receive precisely the same one-time envelope.
      const tapped=project({arrangement:song,tempo:bpm(120),master:master({input:bus({id:"main",input:[left,right]})}),executionContext:{projectRoot:root}});
      assert.equal((await render(tapped,"master",{sampleRate,tail:"truncate",quality:"preview",intent:"preview"})).nativePcmHash,result.nativePcmHash);
      const excerpt=await render(authored,"master",{sampleRate,tail:"truncate",quality:"preview",intent:"preview",range:sec(.613,1.413)});
      const meta=JSON.parse(await readFile(excerpt.manifestPath,"utf8"));
      assert.deepEqual((await readFile(excerpt.path)).subarray(44),wav.bytes.subarray(44+meta.range.startFrame*8,44+meta.range.endFrame*8));
    }
    t.diagnostic(`${sampleRate} Hz: seven independent source/envelope sums, routed taps and exact excerpts pass`);
  }
});

test("section boundaries survive irregular playback chunks and persisted restart", async t => {
  const root=await mkdtemp(join(tmpdir(),"audiocode-transition-state-"));t.after(()=>rm(root,{recursive:true,force:true}));
  const song=arrange(section("intro",{length:beats(6),layers:[part()],transitionOut:transition.fade({duration:beats(4)})}),section("main",{length:beats(6),layers:[part()],transitionOut:transition.overlap({duration:beats(2)})}),section("outro",{length:beats(6),layers:[part()],transitionOut:transition.cut()}));
  const authored=routed(song,root);
  for(const sampleRate of [44100,48000,96000] as const) {
    const full=await render(authored,"master",{sampleRate,tail:"truncate",quality:"preview",intent:"preview"});
    const expected=(await readFile(full.path)).subarray(44),prepared=(await prepareProject(authored)).prepared;
    for(const mode of ["fast","exact"] as const) {
      const session=await NativeDevSession.open(prepared,sampleRate,mode);
      try {
        let cursor=0,index=0;
        while(cursor<session.opened.durationFrames) {
          const end=Math.min(cursor+[1,127,511,513,4093,8191][index++%6]!,session.opened.durationFrames);
          assert.deepEqual((await session.advanceFrames(cursor,end)).bytes.subarray(44),expected.subarray(cursor*8,end*8));cursor=end;
        }
      } finally {await session.close();}
      const restarted=await NativeDevSession.open(prepared,sampleRate,mode);
      try {
        for(const seconds of [2.3,3.1,5.3]) {
          const target=Math.round(seconds*sampleRate),seek=await restarted.seekFrames(target);
          if(mode==="fast")assert.ok((seek.restoredFrame??0)>0,"restore real persisted section state");
          for(let cursor=seek.cursorFrame;cursor<target+997;) {
            const end=Math.min(cursor+8191,target+997);
            assert.deepEqual((await restarted.advanceFrames(cursor,end)).bytes.subarray(44),expected.subarray(cursor*8,end*8));cursor=end;
          }
        }
      } finally {await restarted.close();}
    }
  }
});

test("Buffer and materialization clips receive one section envelope while direct overlays remain independent", async t => {
  const root=await mkdtemp(join(tmpdir(),"audiocode-transition-clips-"));t.after(()=>rm(root,{recursive:true,force:true}));
  const signal=sine(hz(331)).gain(dB(-20));
  const exported=await render(standalone(signal,{duration:sec(4),executionContext:{projectRoot:root}}),"master");
  await registry(root).import(exported.path,{as:"section-tone"});
  for(const source of [sample("section-tone"),signal.freeze({duration:ms(4000)})]) for(const sampleRate of [44100,48000,96000] as const) {
    const clip=audioClip(source,{duration:beats(8)}).fade({in:ms(50),out:ms(80)}).id("local-clip");
    const overlay=audioClip(source,{start:beats(6),duration:beats(4),gain:dB(-10)}).id("overlay");
    const song=arrange(section("fading",{length:beats(8),layers:[clip],transitionIn:transition.fade({duration:beats(2)}),transitionOut:transition.fade({duration:beats(4)})}),overlay);
    const full=await render(routed(song,root),"master",{sampleRate,tail:"truncate",quality:"preview",intent:"preview"});
    const wav=inspectWav(await readFile(full.path)); assert.equal(wav.frames,5*sampleRate);
    const raw=channel(inspectWav(await readFile((await render(routed(arrange(clip),root),"master",{sampleRate,tail:"truncate",quality:"preview",intent:"preview"})).path)));
    const direct=channel(inspectWav(await readFile((await render(routed(arrange(overlay),root),"master",{sampleRate,tail:"truncate",quality:"preview",intent:"preview"})).path)));
    let worst=0;
    for(let c=0;c<2;c++)for(const [frame,actual] of channel(wav,c).entries()) {
      const time=frame/sampleRate,scale=Math.fround(Math.min(1,time)*Math.max(0,Math.min(1,(4-time)/2)));
      const expected=Math.fround(Math.fround((raw[frame]??0)*scale)+direct[frame]!);
      worst=Math.max(worst,Math.abs(actual-expected));
    }
    assert.ok(worst<1e-7,`${source.constructor.name} ${sampleRate}: independent clip envelope ${worst}`);
    const tapped=project({arrangement:song,tempo:bpm(120),master:master({input:bus({id:"main",input:[clip,overlay]})}),executionContext:{projectRoot:root}});
    assert.equal((await render(tapped,"master",{sampleRate,tail:"truncate",quality:"preview",intent:"preview"})).nativePcmHash,full.nativePcmHash);
    const expected=wav.bytes.subarray(44),prepared=(await prepareProject(tapped)).prepared;
    const session=await NativeDevSession.open(prepared,sampleRate,"fast");
    try {
      for(let cursor=0;cursor<session.opened.durationFrames;) {
        const end=Math.min(cursor+8191,session.opened.durationFrames);
        assert.deepEqual((await session.advanceFrames(cursor,end)).bytes.subarray(44),expected.subarray(cursor*8,end*8));cursor=end;
      }
    } finally {await session.close();}
    const restarted=await NativeDevSession.open(prepared,sampleRate,"fast");
    try {
      const target=Math.round(3.3*sampleRate),seek=await restarted.seekFrames(target);
      assert.ok((seek.restoredFrame??0)>0);
      for(let cursor=seek.cursorFrame;cursor<target+997;) {
        const end=Math.min(cursor+8191,target+997);
        assert.deepEqual((await restarted.advanceFrames(cursor,end)).bytes.subarray(44),expected.subarray(cursor*8,end*8));cursor=end;
      }
    } finally {await restarted.close();}
  }
});
