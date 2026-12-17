// All positive inputs go through the public SDK and real Rust compiler.
import assert from "node:assert/strict";
import {execFileSync,spawnSync} from "node:child_process";
import {mkdir,mkdtemp,readFile,rm,writeFile} from "node:fs/promises";
import {join,resolve} from "node:path";
import {tmpdir} from "node:os";
import {pathToFileURL} from "node:url";
import * as A from "../dist/index.js";
import {nativeEnginePath,prepareProject} from "../dist/runtime.js";
import {NativeDevSession} from "../dist/dev/native-session.js";
import {EvaluationSession} from "../dist/dev/evaluate.js";
import {compileProjectIr} from "../dist/ir.js";
import {validSpec} from "../dist/canvas.js";
import {decodeWav} from "./production-quality-oracles.mjs";
import {auditionCanvas,glass} from "../examples/glasshouse/song.ts";
import twoDecks,{auditionCanvas as decks} from "../examples/double-take/song.ts";
import {resolveCanvas} from "../dist/dev/canvas.js";

const root=await mkdtemp(join(tmpdir(),"audiocode-project-dsp-"));
const context={projectRoot:root};
const score=(chain=[])=>A.project({duration:A.ms(1300),executionContext:context,
  master:A.master({input:A.bus({id:"keys",input:A.sine(A.hz(311)).mul(.125),chain})})});
async function render(project,opts={}) {
  const result=await A.render(project,"master",opts);
  return {...decodeWav(await readFile(result.path)),result};
}
async function compile(name,body) {
  const file=join(root,name+".rs");
  await writeFile(file,"type State = [f32;2]; const INITIAL: State = [0.;2];\n"+
    "fn process(input:[f32;2],_rate:f32,_frame:u64,p:Params,s:&mut State)->[f32;2]{"+body+"}\n");
  const args=["dist/cli.js","dsp",file,"--params","amount","--pages","1","--json"];
  const run=()=>JSON.parse(execFileSync(process.execPath,args,{encoding:"utf8"}));
  const first=run();
  assert.equal(first.hash,run().hash);
  return (await import(pathToFileURL(first.output))).default;
}
async function verifyGuide() {
  const guide=await readFile("dist/agent-docs/topics/dsp.md","utf8");
  const code=language=>guide.split("```"+language+"\n")[1].split("\n```")[0];
  const directory=resolve(".audio/verification/project-dsp");
  await mkdir(directory,{recursive:true});
  const dir=await mkdtemp(join(directory,"guide-"));
  try {
    await writeFile(join(dir,"warmth.rs"),code("rust"));
    await writeFile(join(dir,"song.ts"),code("ts"));
    await writeFile(join(dir,"tsconfig.json"),JSON.stringify({
      compilerOptions:{target:"ES2022",module:"NodeNext",strict:true,allowImportingTsExtensions:true,types:["node"]},
      include:["song.ts"],
    }));
    const cli=(...args)=>JSON.parse(execFileSync(process.execPath,[resolve("dist/cli.js"),...args],{cwd:dir,encoding:"utf8"}));
    const build=guide.match(/^npx --no-install audiocode (dsp .+)$/m);
    assert.deepEqual(cli(...build[1].split(" ")).keys,["drive"]);
    assert(cli("check","--json").ok);
    const file=join(dir,"song.ts");
    const {default:project,auditionCanvas:canvas}=await import(pathToFileURL(file));
    assert(validSpec(canvas));
    assert.equal(compileProjectIr(canvas.preview(canvas.initial)).projectHash,compileProjectIr(project).projectHash);
    const original=cli("render","master","song.ts","--intent","export","--summary","--json");
    assert.equal(original.measurements.clipping.samples,0);
    const change=async heat=>(await A.render(canvas.preview({heat}),"master",{range:A.sec(0,.5)})).nativePcmHash;
    const clean=await change(0),hot=await change(.75);
    assert(clean && hot && clean!==hot);
    console.log("Published walkthrough compiles, typechecks and renders distinct clean and hot PCM");
  } finally { await rm(dir,{recursive:true,force:true}); }
}

const definition={name:"Memory",parameters:{amount:{min:0,max:1,default:A.norm(.5)}},maxTail:A.ms(10)};
try {
  await verifyGuide();
  assert(validSpec(auditionCanvas));
  assert(!validSpec({...auditionCanvas,panel:{...auditionCanvas.panel,height:9999}}));
  assert.throws(()=>glass({light:A.hz(400)}),{code:"INVALID_EFFECT"});
  assert.throws(()=>glass({ring:A.norm(.999)}),{code:"INVALID_EFFECT"});
  assert.throws(()=>glass({extra:1}),{code:"INVALID_EFFECT"});
  assert.throws(()=>glass({ring:A.control.constant(A.norm(.8)).scope("voice")}),{code:"UNBOUND_VOICE_CONTROL"});
  assert(validSpec(decks));
  assert.equal(compileProjectIr(decks.preview(decks.initial)).projectHash,compileProjectIr(twoDecks).projectHash);
  const source={project:twoDecks,auditionCanvas:decks,path:resolve("examples/double-take/song.ts")};
  const badDeck={...decks,controls:[{...decks.controls[0],bind:{wear:"missing"}},...decks.controls.slice(1)]};
  assert.throws(()=>resolveCanvas({...source,auditionCanvas:badDeck}),{code:"INVALID_CANVAS"});
  assert.throws(()=>resolveCanvas(source,{...decks.initial,wear:.5}),{code:"INVALID_CANVAS"});
  const busPcm=async (target,patch={})=>{
    const {project}=resolveCanvas(source,{...decks.initial,...patch});
    const result=await A.render({...project,executionContext:context},target,{range:A.sec(0,1.5)});
    return decodeWav(await readFile(result.path)).data;
  };
  const keys=await busPcm("piano"), drums=await busPcm("drums");
  const pianoChange={pianoWear:.65,pianoDrift:.7}, drumChange={drumWear:.2,drumDrift:.45};
  assert(!(await busPcm("piano",pianoChange)).equals(keys));
  assert((await busPcm("drums",pianoChange)).equals(drums));
  assert(!(await busPcm("drums",drumChange)).equals(drums));
  assert((await busPcm("piano",drumChange)).equals(keys));
  assert(!(await busPcm("master",{room:.7})).equals(await busPcm("master")));
  console.log("independent tape bus PCM, shared Room and bound-key validation passed");

  const bytes=await compile("memory","let old=*s; *s=input; [old[0]*p.amount,old[1]*p.amount]");
  const rust=join(root,"memory.rs");
  const artifact=join(root,"memory.dsp.ts");
  const generated=await readFile(artifact,"utf8");
  for(const source of [
    "fn incomplete(",
    'type State=(); const INITIAL:State=(); unsafe extern "C" { fn external() -> f32; } '+
    'fn process(_:[f32;2],_:f32,_:u64,_:Params,_:&mut State)->[f32;2]{ [unsafe { external() };2] }',
  ]){
    await writeFile(rust,source);
    const result=spawnSync(process.execPath,["dist/cli.js","dsp",rust,"--params","amount","--json"],{encoding:"utf8"});
    assert.notEqual(result.status,0);
    assert.equal(JSON.parse(result.stdout).error.code,"DSP_BUILD_FAILED");
    assert.equal(await readFile(artifact,"utf8"),generated);
  }
  const memory=A.defineEffect(bytes,definition);
  assert.throws(()=>A.defineEffect(bytes,{...definition,parameters:null}),{code:"INVALID_EFFECT"});
  assert.throws(()=>A.defineEffect({...bytes,keys:["amount","amount"]},definition),{code:"INVALID_EFFECT"});
  const fx=n=>memory({amount:A.norm(n)}).id("memory");
  const project=score([fx(.5)]);
  const auto=memory.canvas(effect=>score([effect]));
  assert(validSpec(auto));
  assert.equal(auto.controls[0].type,"Knob");
  assert.notEqual(compileProjectIr(project).projectHash,compileProjectIr(score([fx(.25)])).projectHash);
  const {prepared}=await prepareProject(project);

  const pageBytes=65536; // compile() requests a single fixed Wasm memory page.
  for(const sampleRate of [44100,48000,96000]){
    const dry=await render(score(),{sampleRate});
    const full=await render(project,{sampleRate,intent:"export"});
    assert.equal(full.frames,dry.frames+sampleRate/100);
    assert.equal(full.result.measurements.detail,"full");
    assert.equal(full.result.measurements.clipping.samples,0);
    for(let i=1;i<=dry.frames;i++)for(let ch=0;ch<2;ch++){
      assert.equal(full.pcm[ch][i],Math.fround(dry.pcm[ch][i-1]*.5));
    }
    const partial=await render(project,{sampleRate,range:A.sec(.7,1.1)});
    assert(partial.data.equals(full.data.subarray(8*Math.round(sampleRate*.7),8*Math.round(sampleRate*1.1))));
    assert.equal((await render(project,{sampleRate,intent:"export"})).result.nativePcmHash,full.result.nativePcmHash);
    // One definition reused at two positions must have distinct delay memory.
    const instance=fx(.5);
    const twice=await render(score([instance,instance]),{sampleRate});
    for(let i=2;i<dry.frames;i++)assert.equal(twice.pcm[0][i],Math.fround(dry.pcm[0][i-2]*.25));

    const live=await NativeDevSession.open(prepared,sampleRate,"interactive");
    try{
      const bound=live.opened.effectStateBytesBound;
      assert(bound>=pageBytes && bound<2*pageBytes,"live playback counts raw guest memory once");
      const reference=full;
      for(const [start,end] of [[0,1],[1,128],[128,512],[512,1765],[1765,2459]]){
        const block=await live.advanceFrames(start,end);
        assert(block.bytes.subarray(44).equals(reference.data.subarray(8*start,8*end)));
      }
      for(let at=2459;at<reference.frames;){
        const end=Math.min(at+live.opened.maxAdvanceFrames,reference.frames);
        const block=await live.advanceFrames(at,end);
        assert(block.bytes.subarray(44).equals(reference.data.subarray(8*at,8*end)));
        at=end;
      }
      // A seek resets oscillator history at the warmup anchor. Use a dry
      // session with that same anchor to isolate the processor's one-frame delay.
      const clean=await NativeDevSession.open((await prepareProject(score())).prepared,sampleRate);
      try {
        const [wetSeek,drySeek]=await Promise.all([live.seekFrames(sampleRate),clean.seekFrames(sampleRate)]);
        assert.equal(wetSeek.initialization.anchorFrame,sampleRate*3/4);
        assert.equal(drySeek.initialization.anchorFrame,wetSeek.initialization.anchorFrame);
        const wetBlock=decodeWav((await live.advanceFrames(sampleRate,sampleRate+375)).bytes);
        const dryBlock=decodeWav((await clean.advanceFrames(sampleRate,sampleRate+375)).bytes);
        for(let ch=0;ch<2;ch++){
          assert(dryBlock.pcm[ch].some(sample=>Math.abs(sample)>.01));
          for(let i=1;i<375;i++)assert.equal(wetBlock.pcm[ch][i],Math.fround(dryBlock.pcm[ch][i-1]*.5));
        }
      } finally {await clean.close();}
      await live.seekFrames(0);
      const replay=await live.advanceFrames(0,512);
      assert(replay.bytes.subarray(44).equals(reference.data.subarray(0,8*512)),"seek resets guest memory");
      const next=await prepareProject(score([fx(.25)]));
      await live.prepareRevision(next.prepared,1);
      let status;
      for(let i=0;i<200;i++){
        status=await live.candidateStatus(1);
        if(status.state!=="preparing")break;
        await new Promise(resolve=>setTimeout(resolve,5));
      }
      assert.equal(status.state,"ready");
      assert.equal((await live.applyRevision(1,512,true)).classification,"parameters");
      const after=decodeWav((await live.advanceFrames(512,1024)).bytes);
      assert.equal(after.pcm[0][0],dry.pcm[0][511]*.25,"first sample retains the live memory");
    } finally {await live.close();}
    console.log("offline range and tail, independent instances, live edits and seeks",sampleRate);
  }
  const motion=A.env.curve([{at:A.ms(0),value:A.norm(.5)},{at:A.ms(500),value:A.norm(.25)}],
    {scope:"project",interpolation:"step"});
  const automated=await render(score([memory({amount:motion})]));
  const dry=await render(score());
  for(const i of [1,23999,24000,24001,40000])assert.equal(automated.pcm[0][i],dry.pcm[0][i-1]*(i<24000?.5:.25));

  const child=new EvaluationSession();
  try{
    const path=resolve("examples/glasshouse/song.ts");
    await child.run(path,[]);
    const values={...auditionCanvas.initial,pitch:506,light:.22};
    const changed=await child.run(path,[],undefined,values);
    const ordinary=compileProjectIr(auditionCanvas.preview(values));
    assert.equal(changed.prepared.projectHash,ordinary.projectHash);
    assert.equal((await readFile(changed.prepared.irPath,"utf8")).trim(),ordinary.canonicalJson);
  } finally {child.close();}

  // Only negative cases mutate a genuine SDK artifact.
  for(const [mutate,code] of [
    [e=>{e.wasm="0061736d01000000";},"INVALID_EFFECT"],
    [e=>{e.parameters[0].value.value=2;},"INVALID_UNIT_VALUE"],
    [e=>{e.parameters[0].key="renamed";},"INVALID_EFFECT"],
    [e=>{e.parameters[0].value.value=.33;},"INVALID_IR"],
    [e=>{e.maxTail.value=60001;},"INVALID_EFFECT"],
  ]){
    const ir=JSON.parse(await readFile(prepared.irPath,"utf8"));
    mutate(ir.effects.memory);
    const file=join(root,"bad.json");
    await writeFile(file,JSON.stringify(ir));
    const reply=spawnSync(nativeEnginePath(),["build","--ir",file],{encoding:"utf8"});
    assert.notEqual(reply.status,0);
    assert.equal(JSON.parse(reply.stdout).error.code,code);
  }
  for(const [name,body,code] of [
    ["spin","loop { core::hint::spin_loop() }","RESOURCE_LIMIT"],
    ["bad","[f32::NAN,input[1]]","INVALID_EFFECT"],
    ["trap","panic!()","INVALID_EFFECT"],
  ]){
    const effect=A.defineEffect(await compile(name,body),definition);
    await assert.rejects(A.render(score([effect()]),"master"),{code});
  }
  console.log("automation, live memory, Canvas parity, native validation, traps and fuel passed");
} finally {
  await rm(root,{recursive:true,force:true});
}
