import assert from "node:assert/strict";
import test from "node:test";
import {createHash} from "node:crypto";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {chmod, mkdtemp, readFile, readdir, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {basename, resolve} from "node:path";
import {AudioCodeError, arrange, audioClip, bank, beats, bpm, build, bus, dB, estimate, hz, master, ms, player, project, ratio, registry, render, sample, sec, section, semitones, sine, standalone} from "../packages/sdk/src/index.js";
import {tempoMap} from "../packages/sdk/src/musical-time.js";
import {compileProjectIr} from "../packages/sdk/src/ir.js";
import {channel, inspectWav} from "./audio-helpers.js";
// The independently tested FFT oracle is shared with the full native matrix.
// @ts-ignore JavaScript verification helper has no public SDK declaration.
import {sustainedFrequency} from "../../scripts/production-clip-oracles.mjs";

import {nativeEnginePath, prepareProject} from "../packages/sdk/src/runtime.js";
import {NativeDevSession} from "../packages/sdk/src/dev/native-session.js";

const make = (root: string, ...clips: (ReturnType<typeof audioClip> | ReturnType<typeof section>)[]) => {
  const song = arrange(...clips);
  return project({arrangement:song, master:master({input:bus({id:"main",input:song})}), tempo:bpm(120), executionContext:{projectRoot:root}});
};
const errorCode = (code: string) => (error: unknown) => error instanceof AudioCodeError && error.code === code;

test("clip geometry shares canonical Buffer sources only within one compilation", async t => {
  const root=await mkdtemp(resolve(tmpdir(),"audiocode-clip-metadata-sharing-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const exported=await render(standalone(sine(hz(337)).gain(dB(-18)),
    {duration:sec(.1),executionContext:{projectRoot:root}}),"master");
  await registry(root).import(exported.path,{as:"tone"});
  const engine=nativeEnginePath();
  const wrapper=resolve(root,"observe-engine.mjs"),log=resolve(root,"commands.jsonl");
  // Forward every command to the real renderer. This observes subprocess work
  // without substituting source geometry or constructing a second IR path.
  await writeFile(wrapper,`#!/usr/bin/env node\nimport {appendFileSync} from 'node:fs';\nimport {spawnSync} from 'node:child_process';\nappendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2))+'\\n');\nconst result=spawnSync(${JSON.stringify(engine)},process.argv.slice(2),{stdio:'inherit'});\nprocess.exit(result.status ?? 1);\n`);
  await chmod(wrapper,0o755);
  const previous=process.env.AUDIOCODE_ENGINE;
  process.env.AUDIOCODE_ENGINE=wrapper;
  try {
    const authored=make(root,
      audioClip(sample("tone")).id("first"),
      audioClip(sample("tone")).id("equivalent"),
      audioClip(sample("tone").slice(sec(0,.05))).id("shorter"));
    const first=await prepareProject(authored);
    const ir=JSON.parse(await readFile(first.prepared.irPath,"utf8"));
    assert.deepEqual(ir.clips.first.timelineDuration,{numerator:"1",denominator:"5"});
    assert.deepEqual(ir.clips.equivalent.timelineDuration,ir.clips.first.timelineDuration);
    assert.deepEqual(ir.clips.shorter.timelineDuration,{numerator:"1",denominator:"10"});
    const queries=async()=> (await readFile(log,"utf8")).trim().split("\n")
      .map(line=>JSON.parse(line) as string[]).filter(args=>args[0]==="source-info");
    assert.equal((await queries()).length,2,"distinct wrappers share geometry; a transformed source remains distinct");
    const second=await prepareProject(authored);
    assert.equal(second.prepared.projectHash,first.prepared.projectHash);
    assert.equal((await queries()).length,4,"a later compilation revalidates both native sources");
    const sliced=make(root,
      audioClip(sample("tone"),{duration:beats(.1)}).source(sec(.01,.06)).id("cut"),
      audioClip(sample("tone"),{duration:beats(.1)}).source(sec(.03,.08)).id("other"));
    const playback=await prepareProject(sliced);
    assert.equal((await queries()).length,4,"plain slices share dev-prepare's native asset validation");
    assert.equal(playback.prepared.projectHash,(await build(sliced)).projectHash);
    assert.equal((await queries()).length,5,"ordinary builds retain the standalone metadata check");
    await assert.rejects(prepareProject(make(root,
      audioClip(sample("tone"),{duration:beats(.1)}).source(sec(.01,.11)))),errorCode("INVALID_TIME_RANGE"));
  } finally {
    if(previous===undefined) delete process.env.AUDIOCODE_ENGINE;
    else process.env.AUDIOCODE_ENGINE=previous;
  }
});

test("Interactive native-rate slices share one checked source across edits and match rendered cuts and silence",async t=>{
  const root=await mkdtemp(resolve(tmpdir(),"audiocode-clip-windows-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const exported=await render(standalone(sine(hz(337)).gain(dB(-18)),
    {duration:sec(.4),executionContext:{projectRoot:root}}),"master");
  await registry(root).import(exported.path,{as:"bank"});
  const score=(start:number)=>make(root,
    audioClip(sample("bank"),{duration:beats(.2)}).source(sec(start,start+.025)).id("padded"),
    audioClip(sample("bank"),{duration:beats(.2)}).source(sec(.2,.35)).at(beats(.2)).id("trimmed"));
  const first=score(.05),second=score(.1);
  const session=await NativeDevSession.open((await prepareProject(first)).prepared,48000,"interactive");
  try {
    for (const [i,song] of [first,second].entries()) {
      if(i){
        await session.prepareRevision((await prepareProject(song)).prepared,i);
        let status=await session.candidateStatus(i);
        for(let n=0;status.state==="preparing"&&n<500;n++){
          await new Promise(resolve=>setTimeout(resolve,5));
          status=await session.candidateStatus(i);
        }
        assert.equal(status.state,"ready");
        await session.applyRevision(i,0,true);
      }
      assert.equal(session.opened.preparedPcmBytes,19200*2*4,"only the immutable source is retained");
      const expected=await readFile((await render(song,"master",{tail:"truncate"})).path);
      for(const [a,b] of [[0,3600],[3600,8400],[8400,9600]] as const) {
        const audio=await session.advanceFrames(a,b);
        assert.deepEqual(audio.bytes.subarray(44),expected.subarray(44+a*8,44+b*8));
      }
    }
  } finally {await session.close();}
  // Even with a complete preview master on disk the live player needs its
  // source. Neither canonical lock metadata nor a render hit proves it exists.
  const cache=resolve(root,".audio/cache");
  for(const name of await readdir(cache,{recursive:true})){
    if(basename(name)==="assets")await rm(resolve(cache,name),{recursive:true,force:true});
  }
  await rm(resolve(root,".audio/assets"),{recursive:true});
  await assert.rejects(prepareProject(second),errorCode("MISSING_SAMPLE"));
});

test("implicit clip duration and source tempo walk destination clock steps", () => {
  const source=sine(hz(440)).freeze({duration:ms(2000)});
  const clock=tempoMap([{at:beats(0),bpm:bpm(120)},{at:beats(2),bpm:bpm(60)}]);
  const compile=(clip: ReturnType<typeof audioClip>) => {
    const song=arrange(clip.id("clip"));
    return compileProjectIr(project({arrangement:song,master:master({input:bus({id:"main",input:song})}),tempoMap:clock})).ir.clips.clip!;
  };
  assert.deepEqual(compile(audioClip(source).at(beats(1))).timelineDuration,{numerator:"5",denominator:"2"});
  assert.deepEqual(compile(audioClip(source).rate(ratio(2)).at(beats(1))).timelineDuration,{numerator:"3",denominator:"2"});
  assert.deepEqual(compile(audioClip(source).stretch({sourceTempo:bpm(120)}).at(beats(1))).timelineDuration,{numerator:"4",denominator:"1"});
  assert.throws(()=>compile(audioClip(source).stretch()),errorCode("MISSING_STRETCH_TARGET"));
  assert.throws(()=>compile(audioClip(source).source(sec(1,3))),errorCode("INVALID_TIME_RANGE"));
  assert.throws(()=>compile(audioClip(source).fade({out:ms(2001)})),errorCode("INVALID_CLIP"));
  for (const options of [null, [], {quality:"unknown"}, {sourceTempo:null}, {sourceTempo:{unit:"bpm",value:0}}])
    assert.throws(()=>audioClip(source).stretch(options as never), errorCode("INVALID_CLIP"));
});

test("materialization clip build stays lazy and range/reverse/fades follow canonical order", async t => {
  const root=await mkdtemp(resolve(tmpdir(),"audiocode-clip-order-")); t.after(()=>rm(root,{recursive:true,force:true}));
  const source=sine(hz(337)).gain(dB(-12)).freeze({duration:ms(200)});
  const clip=audioClip(source,{duration:beats(.3)}).source(sec(.05,.15)).reverse().fade({in:ms(10),out:ms(20)});
  const authored=make(root,clip);
  assert.equal((await build(authored)).ok,true);
  assert.equal((await readdir(resolve(root,".audio"),{recursive:true})).some(path=>path.includes("materializations")),false,"build must not render frozen music");
  const reference=channel(inspectWav(await readFile((await render(standalone(sine(hz(337)).gain(dB(-12)),{duration:sec(.2),executionContext:{projectRoot:root}}),"master")).path)));
  const result=await render(authored,"master");
  const actual=channel(inspectWav(await readFile(result.path)));
  assert.equal(actual.length,7200);
  for(let frame=0;frame<actual.length;frame++) {
    const sample=frame<4800?reference[7199-frame]!:0;
    const expected=Math.fround(sample * Math.fround(Math.min(1,frame/480)*Math.min(1,(7199-frame)/960)));
    assert.equal(actual[frame],expected === 0 ? 0 : expected,`frame ${frame}`);
  }
  const excerpt=await render(authored,"master",{range:sec(.025,.125)});
  assert.deepEqual(channel(inspectWav(await readFile(excerpt.path))),actual.slice(1200,6000));
  assert.ok(excerpt.cache.hits.some(key=>key.startsWith("clip-preparation:")));
});

test("native clips stretch and transpose both source kinds at all output rates", async t => {
  const root=await mkdtemp(resolve(tmpdir(),"audiocode-clip-pitch-")); t.after(()=>rm(root,{recursive:true,force:true}));
  const signal=sine(hz(440)).gain(dB(-18));
  const exported=await render(standalone(signal,{duration:sec(2),executionContext:{projectRoot:root}}),"master");
  await registry(root).import(exported.path,{as:"tone"});
  for(const source of [sample("tone"),signal.freeze({duration:ms(2000)})]) {
    for(const sampleRate of [44100,48000,96000] as const) {
      const clip=audioClip(source,{duration:beats(3)}).stretch().transpose(semitones(7));
      const authored=make(root,clip);
      const result=await render(authored,"master",{sampleRate});
      const wav=inspectWav(await readFile(result.path));
      assert.equal(wav.frames,sampleRate*1.5);
      const left=channel(wav), right=channel(wav,1);
      assert.deepEqual(left,right);
      const cents=1200*Math.log2(sustainedFrequency(left,sampleRate)/(440*2**(7/12)));
      assert.ok(Math.abs(cents)<=1,`pitch error ${cents} cents`);
      const warm=await render(authored,"master",{sampleRate});
      assert.equal(warm.cached,true); assert.equal(warm.nativePcmHash,result.nativePcmHash);
      const partial=await render(authored,"master",{sampleRate,range:sec(.25,.75)});
      assert.deepEqual(channel(inspectWav(await readFile(partial.path))),left.slice(sampleRate/4,sampleRate*3/4));
    }
  }
});

test("Buffer implicit duration uses verified post-transform PCM and rejects out-of-content ranges at build", async t => {
  const root=await mkdtemp(resolve(tmpdir(),"audiocode-clip-metadata-")); t.after(()=>rm(root,{recursive:true,force:true}));
  const exported=await render(standalone(sine(hz(220)).gain(dB(-18)),{duration:sec(.5),executionContext:{projectRoot:root}}),"master");
  await registry(root).import(exported.path,{as:"tone"});
  const source=sample("tone").slice(sec(.1,.4));
  const authored=make(root,audioClip(source).rate(ratio(2)));
  const snapshot=async()=>{
    const directory=resolve(root,".audio/cache");
    const paths=(await readdir(directory,{recursive:true,withFileTypes:true})).filter(entry=>entry.isFile()).map(entry=>resolve(entry.parentPath,entry.name)).sort();
    return Promise.all(paths.map(async path=>[path,createHash("sha256").update(await readFile(path)).digest("hex")]));
  };
  const before=await snapshot();
  assert.equal((await build(authored)).ok,true);
  await estimate(authored,"master");
  assert.deepEqual(await snapshot(),before,"geometry resolution and cold estimation must not publish or repair cache objects");
  const wav=inspectWav(await readFile((await render(authored,"master")).path));
  assert.equal(wav.frames,7200);
  await assert.rejects(build(make(root,audioClip(source).source(sec(0,.4)))),errorCode("INVALID_TIME_RANGE"));
});

test("section truncation preserves the original full clip stretch target", async t => {
  const root=await mkdtemp(resolve(tmpdir(),"audiocode-clip-cut-")); t.after(()=>rm(root,{recursive:true,force:true}));
  const clip=audioClip(sine(hz(277)).gain(dB(-18)).freeze({duration:ms(400)}),{duration:beats(2)}).stretch().transpose(semitones(-5));
  const full=channel(inspectWav(await readFile((await render(make(root,clip),"master")).path)));
  const cut=channel(inspectWav(await readFile((await render(make(root,section("short",{length:beats(1),layers:[clip]})),"master")).path)));
  assert.equal(cut.length,24000); assert.deepEqual(cut,full.slice(0,24000));
});


test("prepared clip cache binds adaptation, survives gain edits, and repairs corrupted PCM", async t => {
  const root=await mkdtemp(resolve(tmpdir(),"audiocode-clip-cache-")); t.after(()=>rm(root,{recursive:true,force:true}));
  const clip=audioClip(sine(hz(220)).gain(dB(-18)).freeze({duration:ms(300)}),{duration:beats(1)}).stretch();
  const first=await render(make(root,clip),"master");
  const original=channel(inspectWav(await readFile(first.path)));
  const gainEdit=await render(make(root,clip.gain(dB(-6))),"master");
  assert.ok(gainEdit.cache.hits.some(key=>key.startsWith("clip-preparation:")));
  const altered=await render(make(root,clip.transpose(semitones(7))),"master");
  assert.notEqual(altered.nativePcmHash,first.nativePcmHash);
  assert.ok(altered.cache.misses.some(key=>key.startsWith("clip-preparation:")));
  const files=await readdir(resolve(root,".audio"),{recursive:true});
  const objects=files.filter(path=>path.includes("clip-preparations/") && path.endsWith("/native.pcm"));
  assert.equal(objects.length,2);
  for(const object of objects) await writeFile(resolve(root,".audio",object),new Uint8Array([1,2,3]));
  const repaired=await render(make(root,clip.gain(dB(-3))),"master");
  assert.ok(repaired.diagnostics.some(entry=>entry.code === "CACHE_CORRUPT" && String(entry.details?.cacheKey).startsWith("clip-preparation:")));
  const repairedPcm=channel(inspectWav(await readFile(repaired.path)));
  const gain=Math.fround(10**(-3/20));
  for(let frame=0;frame<original.length;frame++) assert.equal(repairedPcm[frame],Math.fround(original[frame]!*gain));
});


test("adapted clip retained streams and restored seeks equal offline stereo PCM", async t => {
  const root=await mkdtemp(resolve(tmpdir(),"audiocode-clip-state-")); t.after(()=>rm(root,{recursive:true,force:true}));
  const signal=sine(hz(331)).gain(dB(-18));
  const exported=await render(standalone(signal,{duration:sec(3),executionContext:{projectRoot:root}}),"master");
  await registry(root).import(exported.path,{as:"state-tone"});
  for(const source of [signal.freeze({duration:ms(3000)}),sample("state-tone")]) for(const sampleRate of [44100,48000,96000] as const) {
    const clip=audioClip(source).stretch({sourceTempo:bpm(120)}).transpose(semitones(-5)).fade({in:ms(5),out:ms(15)});
    const song=arrange(section("part",{length:beats(8),layers:[clip.at(beats(1))]}));
    const authored=project({arrangement:song,master:master({input:bus({id:"main",input:song})}),
      tempoMap:tempoMap([{at:beats(0),bpm:bpm(120)},{at:beats(3),bpm:bpm(90)}]),executionContext:{projectRoot:root}});
    const reference=await render(authored,"master",{sampleRate,quality:"preview",intent:"preview",tail:"truncate"});
    const expected=(await readFile(reference.path)).subarray(44);
    const prepared=(await prepareProject(authored)).prepared;
    for(const mode of ["fast","exact"] as const) {
      const session=await NativeDevSession.open(prepared,sampleRate,mode);
      try {
        assert.equal(session.opened.durationFrames,expected.length/8);
        let cursor=0,count=0;
        while(cursor<session.opened.durationFrames) {
          const end=Math.min(cursor+[1,127,511,512,513,4093,8191][count++%7]!,session.opened.durationFrames);
          assert.deepEqual((await session.advanceFrames(cursor,end)).bytes.subarray(44),expected.subarray(cursor*8,end*8)); cursor=end;
        }
        let restored=false;
        for(const target of [2*sampleRate,Math.round(.53*sampleRate),Math.round(3.1*sampleRate)]) {
          const seek=await session.seekFrames(target); restored ||= (seek.restoredFrame ?? 0)>0;
          assert.ok(seek.checkpointStateBytes<=16*1024*1024);
          for(let cursor=seek.cursorFrame;cursor<target+997;) {
            const end=Math.min(cursor+8191,target+997);
            assert.deepEqual((await session.advanceFrames(cursor,end)).bytes.subarray(44),expected.subarray(cursor*8,end*8));cursor=end;
          }
        }
        if(mode==='fast') assert.ok(restored,"restore actual non-origin prepared clip state");
      } finally {await session.close();}
      const restarted=await NativeDevSession.open(prepared,sampleRate,mode);
      try {
        const target=2*sampleRate,seek=await restarted.seekFrames(target);
        if(mode==='fast') assert.ok((seek.restoredFrame??0)>0,"restart uses persisted adapted clip state");
        for(let cursor=seek.cursorFrame;cursor<target+997;) {
          const end=Math.min(cursor+8191,target+997);
          assert.deepEqual((await restarted.advanceFrames(cursor,end)).bytes.subarray(44),expected.subarray(cursor*8,end*8));cursor=end;
        }
      } finally {await restarted.close();}
    }
  }
});


test("native admission rejects forged clip geometry and adaptation without trusting the SDK", async t => {
  const root=await mkdtemp(resolve(tmpdir(),"audiocode-clip-native-trust-")); t.after(()=>rm(root,{recursive:true,force:true}));
  const authored=make(root,audioClip(sine(hz(220)).freeze({duration:ms(200)}),{duration:beats(1)}).stretch().id("clip"));
  const original=compileProjectIr(authored).ir;
  for(const [name,edit] of [
    ["rate",{rate:0}], ["quality",{quality:"fast"}], ["range",{sourceRangeMs:[0,201]}],
    ["fade",{fadeOutMs:501}], ["unknown",{warpMarkers:[]}],
  ] as const) {
    const forged=structuredClone(original) as unknown as {clips:Record<string,{adaptation:Record<string,unknown>}>};
    Object.assign(forged.clips.clip!.adaptation,edit);
    const file=resolve(root,`${name}.json`);await writeFile(file,JSON.stringify(forged));
    await assert.rejects(promisify(execFile)(nativeEnginePath(),["build","--ir",file]),(error: unknown)=>{
      const failed=error as {stdout?:string};
      assert.ok(failed.stdout); const response=JSON.parse(failed.stdout);
      assert.ok(response.error?.code); assert.ok(!/panic|TypeError/.test(failed.stdout)); return true;
    });
  }
});


test("full-window fades remain valid when musical endpoints round to fewer frames", async t => {
  const root=await mkdtemp(resolve(tmpdir(),"audiocode-clip-fade-rounding-")); t.after(()=>rm(root,{recursive:true,force:true}));
  const clip=audioClip(sine(hz(220)).gain(dB(-18)).freeze({duration:ms(600)}),{duration:beats(1)})
    .fade({in:ms(60000/126),out:ms(60000/126)});
  const song=arrange(clip);
  const authored=project({arrangement:song,master:master({input:bus({id:"main",input:song})}),tempo:bpm(126),executionContext:{projectRoot:root}});
  for(const sampleRate of [44100,48000,96000] as const) {
    const result=await render(authored,"master",{sampleRate});
    const wav=inspectWav(await readFile(result.path));
    assert.equal(wav.frames,Math.round(sampleRate*60/126));
    const values=channel(wav);assert.equal(values[0],0);assert.equal(values.at(-1),0);
    assert.ok(values.some(value=>Math.abs(value)>.01));
  }
});


test("clip resource admission precedes source rendering and oversized rate/pitch allocation", async t => {
  const root=await mkdtemp(resolve(tmpdir(),"audiocode-clip-admission-")); t.after(()=>rm(root,{recursive:true,force:true}));
  const source=sine(hz(220)).freeze({duration:ms(10)});
  for(const clip of [audioClip(source,{duration:beats(.2)}).rate(ratio(.00001)),
    audioClip(source,{duration:beats(.2)}).transpose(semitones(1000)),
    audioClip(source,{duration:beats(5000)}).stretch()]) {
    await assert.rejects(render(make(root,clip),"master"),errorCode("RESOURCE_LIMIT"));
  }
  const files=await readdir(resolve(root,".audio"),{recursive:true});
  assert.ok(!files.some(path=>path.includes('materializations/') && path.endsWith('native.pcm')),
    "reject oversized preparation before executing the frozen source");
});


test("same-PCM source-rate edits invalidate frozen clip audio while preserving aliases", async t => {
  const root=await mkdtemp(resolve(tmpdir(),"audiocode-clip-asset-identity-")); t.after(()=>rm(root,{recursive:true,force:true}));
  const exported=await render(standalone(sine(hz(440)).gain(dB(-18)),{duration:sec(1),executionContext:{projectRoot:root}}),"master");
  const original=await readFile(exported.path), files=[exported.path,resolve(root,"at-44100.wav")];
  const changed=Buffer.from(original);changed.writeUInt32LE(44100,24);changed.writeUInt32LE(44100*8,28);await writeFile(files[1]!,changed);
  const source=player(sample("geometry")).freeze({duration:ms(1000)});
  const authored=make(root,audioClip(source,{duration:beats(2)}).stretch());
  const hashes:string[]=[], sourceHashes:string[]=[];
  for(let i=0;i<files.length;i++) {
    const imported=await registry(root).import(files[i]!,{as:"geometry"});sourceHashes.push(imported.pcmHash);
    const result=await render(authored,"master");hashes.push(result.nativePcmHash);
    const pcm=channel(inspectWav(await readFile(result.path)));
    const expected=440*(i===0?48000:44100)/48000;
    assert.ok(Math.abs(1200*Math.log2(sustainedFrequency(pcm,48000)/expected))<1);
    assert.ok(result.cache.misses.some(key=>key.startsWith("materialization:")));
    assert.ok(result.cache.misses.some(key=>key.startsWith("clip-preparation:")));
    assert.ok(!result.diagnostics.some(value=>value.code==="CACHE_CORRUPT"));
    const warm=await render(authored,"master");assert.equal(warm.cached,true);assert.equal(warm.nativePcmHash,result.nativePcmHash);
  }
  assert.equal(sourceHashes[0],sourceHashes[1]);assert.notEqual(hashes[0],hashes[1]);
});


test("cold frozen-source estimates count both same-PCM asset interpretations", async t => {
  const root=await mkdtemp(resolve(tmpdir(),"audiocode-clip-estimate-shape-"));t.after(()=>rm(root,{recursive:true,force:true}));
  const executionContext={projectRoot:root};
  const exported=await render(standalone(sine(hz(440)).gain(dB(-18)),{duration:sec(.1),executionContext}),"master");
  const bytes=Buffer.from(await readFile(exported.path));bytes.writeUInt32LE(44100,24);bytes.writeUInt32LE(44100*8,28);
  const changed=resolve(root,"changed.wav");await writeFile(changed,bytes);
  const a=await registry(root).import(exported.path,{as:"a"}),b=await registry(root).import(changed,{as:"b"});
  assert.equal(a.pcmHash,b.pcmHash);
  const source=player(bank(sample("a"),sample("b"))).freeze({duration:ms(100)});
  const cold=await estimate(standalone(source,{executionContext}),"master");
  assert.equal(cold.cacheHits,0);
  assert.equal(cold.cacheMisses,4,"two decoded assets, one materialization and one target render");
  const files=await readdir(resolve(root,".audio"),{recursive:true});
  assert.ok(!files.some(path=>path.includes("materializations/") && path.endsWith("native.pcm")));
});
