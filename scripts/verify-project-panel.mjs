// Exercise the real sandbox through a pointer and a keyboard edit during playback.
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {cp,mkdir,readdir,readFile,writeFile} from "node:fs/promises";
import {resolve} from "node:path";
import assert from "node:assert/strict";
import {startWorkspaceServer} from "../dist/dev/workspace-server.js";
import {scratchDirectory} from "../verification/support/workspace.mjs";

let session;
async function browser(...args){
  const res=await promisify(execFile)("agent-browser",["--session",session,"--json",...args],{timeout:30000,maxBuffer:8*1024*1024});
  const reply=JSON.parse(res.stdout);
  assert(reply.success,reply.error);
  return reply.data;
}
const evaluate=async code=>(await browser("eval",code)).result;
async function waitFor(expr) {
  const end=Date.now()+15000;
  while(Date.now()<end){
    const value=await evaluate(expr);
    if(value)return value;
    await new Promise(resolve=>setTimeout(resolve,80));
  }
  throw Error("Timed out: "+expr+" "+await evaluate("document.body.innerText.slice(0,600)"));
}
const out=resolve(".audio/verification/project-dsp");
await mkdir(out,{recursive:true});

// Follow the bundled player from the native response to a non-silent decoded
// source that actually ran on the Web Audio clock. A retired queue, a stale
// request or a decoded buffer that never started cannot satisfy this check.
const observer = "window.__productionBrowserObserver";
const mark = () => evaluate(`${observer}.mark("edit")`);
async function heardSince(before, mode, action) {
  const heard=await waitFor(`(async()=>{
    const {rows,context}=await ${observer}.snapshot();
    const requests=rows.requests.slice(${before.requests});
    const action=${JSON.stringify(action)};
    const applied=requests.find(r=>action==="mix"?r.applied:r.revisionApplication);
    const takeId=applied?.takeId??applied?.excerpt?.takeId;
    if((action==="save"||action==="mix")&&!takeId)return;
    for(const s of rows.schedules.slice(${before.schedules})){
      if(s.state!=="running"||s.stopped||!s.ended||context.audioTime<s.args[0]+s.args[2]-1/context.rate)continue;
      const d=rows.decodes.find(d=>d.id===s.decodedId);
      if(!(d?.rms>.001&&d.peak>.01&&d.maxNativeDifference===0))continue;
      const r=requests.find(r=>r.id===d.requestId);
      const e=r?.excerpt;
      if(e?.playbackMode!=="${mode}"||e.backend!=="${mode==="interactive"?"native-session":"offline-render"}"||
          (takeId&&e.takeId!==takeId)||r.wavHash!==d.wavHash)continue;
      if(action==="seek"&&e.startFrame!==0)continue;
      // The first post-trim packet can still contain previously processed
      // audio. Wait through the full downstream lead and gain transition.
      const mix=applied?.applied;
      const first=e.startFrame+Math.round(s.args[1]*d.rate);
      const offset=mix?Math.max(0,mix.processingFrame+mix.transitionFrames-first)/d.rate:0;
      if(offset>=s.args[2])continue;
      return {revision:e.revision,take:e.takeId,latency:e.routeLatencyFrames,
        classification:applied?.revisionApplication?.classification,
        peak:d.peak,rms:d.rms,failures:rows.failures,
        downstream:mix?.downstreamLatencyFrames,
        ms:Math.round(s.at-${before.at}+1000*(s.args[0]-s.audioTime+offset))};
    }
  })()`);
  assert.deepEqual(heard.failures,[]);
  return heard;
}

// Compare scheduled coverage with elapsed audio time. Count gaps after
// overlapping source transitions and explicit stop times have been applied.
// Timings include browser automation and observation. The Web Audio clock
// excludes speaker latency. A short loop replays existing buffers, so
// generated seconds per elapsed second can fall below one without a gap.
async function measureLive() {
  const {seconds,generated,processing,gaps,failures,unexpected}=await evaluate(`(async()=>{
    const {rows,context}=await ${observer}.snapshot();
    const spans=rows.schedules.map(s=>[Math.max(s.audioTime,s.args[0]),
      Math.min(s.args[0]+s.args[2],s.stopped?.args[0]??s.stopped?.audioTime??Infinity,context.audioTime)])
      .filter(([a,b])=>b>a).sort(([a],[b])=>a-b);
    const gaps=[];
    let cursor=spans[0][0];
    for(const [a,b] of spans){
      if(a-cursor>1/context.rate)gaps.push(a-cursor);
      cursor=Math.max(cursor,b);
    }
    if(context.audioTime-cursor>1/context.rate)gaps.push(context.audioTime-cursor);
    const packets=rows.requests.filter(r=>r.excerpt);
    return {seconds:(performance.now()-packets[0].submittedAt)/1000,
      generated:packets.reduce((n,r)=>n+r.excerpt.frames/r.excerpt.sampleRate,0),
      processing:packets.reduce((n,r)=>n+r.respondedAt-r.submittedAt,0)/1000,gaps,
      failures:rows.failures,unexpected:rows.requests.filter(r=>r.request?.playbackMode==="offline"||r.error||r.candidateStatus?.error).length};
  })()`);
  assert.deepEqual(failures,[]);
  assert.equal(unexpected,0);
  assert(generated>0&&processing>0);
  return {generatedSeconds:+generated.toFixed(2),wallSeconds:+seconds.toFixed(2),
    audioPerWallSecond:+(generated/seconds).toFixed(2),audioPerRequestSecond:+(generated/processing).toFixed(2),
    gaps:gaps.length,gapMs:Math.round(gaps.reduce((a,b)=>a+b,0)*1000)};
}

async function verifyListening(policy) {
  await using copy=await scratchDirectory(resolve(out,"listening-"));
  const path=resolve(copy.path,"song.ts");
  // Two 45 s stereo f32 delay lines exceed 32 MiB at 48 kHz, even
  // without checkpoint overhead. Keep the offline passage short.
  const save=(lookahead,oversized=false)=>writeFile(path,`
    import {arrange,beats,bpm,bus,compressor,dbfs,delayFx,kick808,master,ms,norm,project,projectContext,ratio,s,section} from "audiocode";
    const arrangement=arrange(section("loop",{length:beats(32),layers:[s(kick808()).pattern("x*8").id("part")]}));
    const dynamics=compressor({threshold:dbfs(-18),ratio:ratio(2),attack:ms(3),release:ms(40),lookahead:ms(${lookahead})});
    const delays=Array.from({length:${oversized?2:0}},()=>delayFx({time:ms(45000),feedback:norm(.1),mix:norm(.2),maxTail:ms(10)}));
    export default project({tempo:bpm(120),arrangement,executionContext:projectContext(import.meta.url),
      master:master({input:bus({id:"main",input:arrangement}),chain:[dynamics,...delays]})});
  `);
  await save(2);
  session="listening-"+policy+"-"+process.pid;
  // Opening the folder exposes the same lane trims and stability selector
  // used in the multi-project workspace. One listener owns all five saves.
  const playbackBudgetBytes=32*1024*1024;
  const server=await startWorkspaceServer({path:copy.path,open:false,playbackBudgetBytes});
  const options='[aria-label="Playback options"]';
  const trim='.lane-mix [role=slider][aria-label$="gain for part"]:not([data-disabled])';
  try {
    await browser("open",server.browserUrl).catch(()=>{throw Error("Could not open private player");});
    await waitFor(`document.querySelector("#play")?.disabled===false&&!!document.querySelector('${trim}')`);
    if(policy==="stable"){
      await browser("click",options);
      await browser("click",'[aria-label="Listening stability"]');
      await waitFor('document.querySelectorAll("[role=option]").length===2');
      await browser("press","End");
      await browser("press","Enter");
      await browser("click",options);
    }
    await evaluate(await readFile("scripts/production-browser-observer.js","utf8"));
    const start=await mark();
    await browser("click","#play");
    const first=await heardSince(start,"interactive","play");
    assert.equal(first.latency,896); // 800 frames from the kick plus 2 ms at 48 kHz.
    assert((await evaluate('document.querySelector(\'[aria-label="Listening stability"]\').textContent')).toLowerCase().startsWith(policy));
    async function checkTrim({revision,take},db) {
      await waitFor(`(async()=>{
        const {rows,ui}=await ${observer}.snapshot();
        return ui["playing-revision"]==="${revision}"&&!document.querySelector(".listening-notice")&&
          document.querySelector('${trim}')?.getAttribute("aria-valuenow")==="${db}"&&
          rows.requests.some(r=>r.takeId==="${take}"&&r.request.revision==="${revision}"&&
            r.mixState?.adjustments.some(a=>a.id==="part"&&a.trimDb===${db}));
      })()`);
    }
    async function lowerTrim(previous,db) {
      await browser("focus",trim);
      const before=await mark();
      await browser("press","ArrowLeft");
      const mixed=await heardSince(before,"interactive","mix");
      assert.notEqual(mixed.take,previous.take);
      assert.equal(mixed.revision,previous.revision);
      assert.equal(mixed.downstream,previous.latency);
      await checkTrim(mixed,db);
      return mixed;
    }
    async function edit(lookahead,db) {
      const before=await mark();
      await save(lookahead);
      const heard=await heardSince(before,"interactive","save");
      assert.equal(heard.latency,800+lookahead*48);
      await checkTrim(heard,db);
      return heard;
    }
    const mixed=await lowerTrim(first,-.5);
    const long=await edit(60,-.5);
    const target=await evaluate('window.__audioCodePlaybackDebug.caps.aheadSeconds');
    assert(target>=(policy==="stable" ? .35 : long.latency/48000+.1)&&target<=.35);
    const longMix=await lowerTrim(long,-1);
    await browser("click",options);
    await browser("focus",'[aria-label="Seek position in seconds"]');
    const seek=await mark();
    await browser("press","Home");
    const sought=await heardSince(seek,"interactive","seek");
    assert.equal(sought.latency,long.latency);
    await browser("press","Shift+PageUp");
    await browser("press","Enter");
    await waitFor('!!document.querySelector(".loop-button")');
    const loop=await mark();
    await waitFor(`(async()=>{
      const {rows,context}=await ${observer}.snapshot();
      const played=rows.schedules.slice(${loop.schedules}).filter(s=>s.decodedId&&s.ended&&!s.stopped);
      return context.audioTime>${loop.audioTime}+.6&&played.length>=4&&
        played.some(s=>played.filter(p=>p.decodedId===s.decodedId).length>=2);
    })()`);
    await browser("click",options);
    await browser("click",".loop-button");
    const restored=await edit(2,-1);
    assert.equal(new Set([first.revision,long.revision,restored.revision]).size,3);
    console.log("Live listening",{policy,target60Ms:Math.round(target*1000),firstMs:first.ms,trimMs:mixed.ms,save60Ms:long.ms,trim60Ms:longMix.ms,save2Ms:restored.ms,
      seekMs:sought.ms,...await measureLive()});

    if(policy==="responsive"){
      const before=await mark();
      await save(2,true);
      const renderButton=".listening-notice button:first-of-type";
      await waitFor(`document.querySelector("${renderButton}")?.textContent==="Listen to rendered audio"`);
      const refused=await evaluate(`(async()=>{
        const {rows}=await ${observer}.snapshot();
        const r=rows.requests.slice(${before.requests}).find(r=>r.candidateStatus?.error);
        return {revision:r?.request.revision,error:r?.candidateStatus.error};
      })()`);
      assert.partialDeepStrictEqual(refused.error,{code:"RESOURCE_LIMIT",details:{reason:"session-state-limit"}});
      const {requestedBytes,limitBytes}=refused.error.details;
      assert(limitBytes>0&&limitBytes<=playbackBudgetBytes&&requestedBytes>limitBytes);
      assert.equal(await evaluate('document.querySelector("#playing-revision").textContent'),restored.revision);
      const continuing=await heardSince(await mark(),"interactive","play");
      assert.equal(continuing.take,restored.take);
      assert.equal(continuing.revision,restored.revision);
      const render=await mark();
      await browser("click",renderButton);
      const rendered=await heardSince(render,"offline","render");
      assert.equal(rendered.revision,refused.revision);
      assert((await evaluate('document.querySelector(".listening-notice").innerText')).includes(rendered.revision));
      assert.equal(await evaluate(`!!document.querySelector('${trim}')`),false);
      const recover=await mark();
      await save(2);
      const live=await heardSince(recover,"interactive","play");
      assert.notEqual(live.revision,restored.revision);
      await checkTrim(live,-1);
      const renders=resolve(copy.path,".audio","renders");
      const manifests=(await readdir(renders)).filter(name=>name.endsWith(".manifest.json"));
      assert(manifests.length>0);
      for(const file of manifests)assert.equal(JSON.parse(await readFile(resolve(renders,file),"utf8")).intent,"preview");
      console.log("State limit recovery passed",{rendered:rendered.revision,live:live.revision});
    }
  } finally {
    await browser("close").catch(()=>{});
    await server.close();
  }
}
for(const policy of ["responsive","stable"])await verifyListening(policy);

async function heardRevision(mark){
  const {classification,peak,rms,ms}=await heardSince(mark,"interactive","save");
  return {classification,peak,rms,ms};
}

async function play(recipe,run){
  session=recipe+"-"+process.pid;
  // Each test captures Variation 1. Never inherit a previous session's mix
  // or saved variations when rerunning these checks.
  await using scratch=await scratchDirectory(resolve(out,recipe+"-project-"));
  const copy=scratch.path;
  const source=resolve("dist/agent-docs/recipes",recipe);
  if(recipe.endsWith(".ts")){
    await cp(source,resolve(copy,"song.ts"));
  }else await cp(source,copy,{recursive:true});
  const server=await startWorkspaceServer({path:resolve(copy,"song.ts"),open:false});
  try{
    await browser("open",server.browserUrl).catch(()=>{throw Error("Could not open private player");});
    await waitFor('document.querySelector(".project-panel")&&document.querySelector(".capture")?.disabled===false');
    await evaluate(await readFile("scripts/production-browser-observer.js","utf8"));
    await browser("click","#play");
    await waitFor('window.__productionBrowserObserver.mark("ready").schedules>4');
    for(const mode of ["light","dark"]){
      await browser("set","media",mode);
      await waitFor(`matchMedia("(prefers-color-scheme: ${mode})").matches`);
      // Let control transitions and the isolated frame finish repainting.
      await evaluate("new Promise(resolve=>setTimeout(()=>requestAnimationFrame(()=>resolve(true)),250))");
      await browser("screenshot",resolve(out,recipe+(mode==="dark"?"-dark":"")+".png"));
    }
    await browser("set","media","light");
    await run(copy);
  } finally {
    await browser("close").catch(()=>{});
    await server.close();
  }
}

await play("echo-panel.ts",async copy=>{
  const feedback=`parseFloat(document.querySelector('[role=slider][aria-label=Feedback]').getAttribute("aria-valuetext"))`;
  const setting=value=>waitFor(`${feedback}===${value} && !document.querySelector('.capture').disabled`);
  await setting(30);
  const {x,y,width,height}=await evaluate('document.querySelector(".project-panel").getBoundingClientRect().toJSON()');
  const mark=await evaluate('window.__productionBrowserObserver.mark("echo")');
  // Select the longest of the five decay shapes in the sandboxed frame.
  await browser("mouse","move",String(Math.round(x+width*.9)),String(Math.round(y+height/2)));
  await browser("mouse","down","left");
  await browser("mouse","up","left");
  await setting(60);
  const heard=await heardRevision(mark);
  await browser("focus",'[role=slider][aria-label=Feedback]');
  await browser("press","ArrowDown");
  await setting(45);
  await browser("click",".capture");
  await waitFor('document.querySelector(".versions").innerText.includes("Variation 1")');
  const result=await promisify(execFile)(process.execPath,["dist/cli.js","canvas",resolve(copy,"song.ts"),"--json"]);
  assert.deepEqual(JSON.parse(result.stdout).receipt.kept,{snareFeedback:45});
  console.log({builtInDelay:true,heard,saved:true});
});

await play("glasshouse",async()=>{
  const box=await evaluate(`(()=>{
    const f=document.querySelector(".project-panel");
    const {x,y,width,height}=f.getBoundingClientRect();
    let isolated=false;try{ f.contentWindow.document.body }catch{isolated=true}
    return {x,y,width,height,isolated,sandbox:f.sandbox.value};
  })()`);
  assert(box.isolated);
  assert.equal(box.sandbox,"allow-scripts");
  const pitch='document.querySelector("[role=slider][aria-label=Pitch]").getAttribute("aria-valuetext")';
  const original=await evaluate(pitch);
  const mark=await evaluate('window.__productionBrowserObserver.mark("knob")');
  await browser("mouse","move",String(Math.round(box.x+box.width*.72)),String(Math.round(box.y+box.height*.52)));
  await browser("mouse","down","left");
  await browser("mouse","up","left");
  const changed=await waitFor(`(${pitch}!==${JSON.stringify(original)} && !document.querySelector(".capture").disabled) && ${pitch}`);
  const heard=await heardRevision(mark);
  await browser("click",".capture");
  await waitFor('document.querySelector(".versions").innerText.includes("Variation 1")');
  await browser("focus",'[role=slider][aria-label=Pitch]');
  await browser("press","ArrowDown");
  await waitFor(`${pitch}!==${JSON.stringify(changed)} && !document.querySelector(".capture").disabled`);
  await browser("click",'[aria-label="Undo"]');
  await waitFor(`${pitch}===${JSON.stringify(changed)} && !document.querySelector(".capture").disabled`);
  console.log({original,changed,heard,undo:true,saved:true});
});

await play("double-take",async copy=>{
  const frames=await evaluate(`Array.from(document.querySelectorAll(".project-panel"),f=>{
    const {x,y,width,height}=f.getBoundingClientRect();
    let isolated=false;try{ f.contentWindow.document.body }catch{isolated=true}
    return {x,y,width,height,isolated,sandbox:f.sandbox.value,title:f.title};
  })`);
  assert.equal(frames.length,2);
  assert(frames.every(f=>f.isolated&&f.sandbox==="allow-scripts"));
  assert.notEqual(frames[0].title,frames[1].title);
  assert(frames[1].x>frames[0].x && frames[1].y===frames[0].y);

  const readout=`Array.from(document.querySelectorAll('.composition [role=slider],.composition input[type=range]'),
    e=>parseFloat(e.getAttribute("aria-valuetext")))`;
  const settings=async expected=>waitFor(`JSON.stringify(${readout})==='${JSON.stringify(expected)}' && !document.querySelector('.capture').disabled`);
  async function point(i,wear,drift,drag=false){
    const {x,y,width}=frames[i], pad=Math.min(84,width*.22);
    const move=(w,d)=>browser("mouse","move",String(Math.round(x+pad+w*(width-2*pad))),String(Math.round(y+42+(1-d)*68)));
    if(drag){
      await move(.5,.5);
      await browser("mouse","down","left");
      await move(.6,.65);
      await move(wear,drift);
    }else{
      await move(wear,drift);
      await browser("mouse","down","left");
    }
    await browser("mouse","up","left");
  }
  const initial=[40,30,80,10,35];
  await settings(initial);
  const mark=await evaluate('window.__productionBrowserObserver.mark("two decks")');
  await point(0,.65,.7);
  const piano=[65,70,80,10,35];
  await settings(piano);
  const heard=await heardRevision(mark);
  await point(1,.2,.45,true);
  await settings([65,70,20,45,35]);
  await browser("click",'[aria-label="Undo"]');
  await settings(piano); // One history entry for the entire drag.
  await browser("click",'[aria-label="Redo"]');
  await settings([65,70,20,45,35]);
  await browser("focus",'[data-module=piano] [role=slider][aria-label=Wear]');
  await browser("press","ArrowRight");
  await settings([70,70,20,45,35]);
  await browser("focus",'input[aria-label=Room]');
  await browser("press","ArrowRight");
  const saved=[70,70,20,45,40];
  await settings(saved);
  await browser("click",".capture");
  await waitFor('document.querySelector(".versions").innerText.includes("Variation 1")');
  await browser("click",".versions button:first-child");
  await settings(initial);
  await browser("click",".versions button:last-child");
  await settings(saved);
  await browser("screenshot",resolve(out,"double-take-edited.png"));
  const result=await promisify(execFile)(process.execPath,["dist/cli.js","canvas",resolve(copy,"song.ts"),"--json"]);
  const {receipt}=JSON.parse(result.stdout);
  assert.deepEqual(receipt.kept,{pianoWear:.7,pianoDrift:.7,drumWear:.2,drumDrift:.45,room:.4});
  await browser("set","viewport","390","844");
  await waitFor(`(()=>{
    const [a,b]=Array.from(document.querySelectorAll(".project-panel"),n=>n.getBoundingClientRect());
    return b.top>=a.bottom&&a.right<=innerWidth&&b.right<=innerWidth;
  })()`);
  await browser("screenshot",resolve(out,"double-take-phone.png"));
  console.log({initial,saved,heard,undoDrag:true,compare:true,narrow:true});
});
