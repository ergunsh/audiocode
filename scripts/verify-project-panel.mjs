// Exercise the real sandbox through a pointer and a keyboard edit during playback.
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {cp,mkdir,readFile,writeFile} from "node:fs/promises";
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

// Follow a real save through the workspace server, bundled UI and audio clock.
// The same tab must be able to hear all three revisions without exporting.
async function verifyRenderedListening() {
  await using copy=await scratchDirectory(resolve(out,"listening-"));
  const path=resolve(copy.path,"song.ts");
  const save=lookahead=>writeFile(path,`
    import {arrange,beats,bpm,bus,compressor,dbfs,kick808,master,ms,project,projectContext,ratio,s,section} from "audiocode";
    const arrangement=arrange(section("loop",{length:beats(4),layers:[s(kick808()).pattern("x*8").id("part")]}));
    const dynamics=compressor({threshold:dbfs(-18),ratio:ratio(2),attack:ms(3),release:ms(40),lookahead:ms(${lookahead})});
    export default project({tempo:bpm(120),arrangement,executionContext:projectContext(import.meta.url),
      master:master({input:bus({id:"main",input:arrangement}),chain:[dynamics]})});
  `);
  await save(2);
  session="listening-"+process.pid;
  const server=await startWorkspaceServer({path,open:false});
  const played=(mode,after)=>waitFor(`(async()=>{
    const {rows}=await window.__productionBrowserObserver.snapshot();
    const ids=new Map(rows.requests.filter(r=>r.excerpt?.playbackMode==="${mode}" &&
      r.excerpt.revision!=="${after}" && (r.excerpt.playbackMode!=="offline" || r.excerpt.backend==="offline-render"))
      .map(r=>[r.id,r.excerpt.revision]));
    for (const d of rows.decodes) if(ids.has(d.requestId) && d.peak>.001 &&
      rows.schedules.some(s=>s.decodedId===d.id && s.state==="running" && window.__productionAudioContext.currentTime>s.args[0]))
      return ids.get(d.requestId);
  })()`);
  try {
    await browser("open",server.browserUrl).catch(()=>{throw Error("Could not open private player");});
    await waitFor('document.querySelector("#play")?.disabled===false');
    await evaluate(await readFile("scripts/production-browser-observer.js","utf8"));
    await browser("click","#play");
    const first=await played("interactive","");
    await save(60);
    await waitFor('document.querySelector(".listening-notice button")?.textContent==="Listen to rendered audio"');
    await browser("click",".listening-notice button");
    const rendered=await played("offline",first);
    assert((await evaluate('document.querySelector(".listening-notice").innerText')).includes(rendered));
    await save(2);
    const live=await played("interactive",first);
    assert.notEqual(live,rendered);
    await waitFor('!document.querySelector(".listening-notice")');
    console.log("Compressor listening recovery passed",{first,rendered,live});
  } finally {
    await browser("close").catch(()=>{});
    await server.close();
  }
}
await verifyRenderedListening();

async function heardRevision(mark){
  const heard=await waitFor(`(async()=>{
    const {rows}=await window.__productionBrowserObserver.snapshot();
    const update=rows.requests.slice(${mark.requests}).find(r=>r.revisionApplication);
    if(!update?.excerpt?.takeId)return;
    const ids=new Set(rows.requests.slice(${mark.requests})
      .filter(r=>r.excerpt?.takeId===update.excerpt.takeId).map(r=>r.id));
    // An edit can land in a quiet gap between notes.
    for(const d of rows.decodes){
      if(!ids.has(d.requestId)||!(d.peak>.01&&d.rms>.001))continue;
      const played=rows.schedules.find(s=>s.decodedId===d.id&&s.state==="running"&&
        window.__productionAudioContext.currentTime>s.args[0]+d.length/d.rate);
      if(played)return {classification:update.revisionApplication.classification,
        peak:d.peak,rms:d.rms,failures:rows.failures};
    }
  })()`);
  assert.deepEqual(heard.failures,[]);
  assert(heard.peak>.01 && heard.rms>.001);
  return heard;
}

async function play(recipe,run){
  session=recipe+"-"+process.pid;
  const copy=resolve(out,recipe+"-project");
  const source=resolve("dist/agent-docs/recipes",recipe);
  if(recipe.endsWith(".ts")){
    await mkdir(copy,{recursive:true});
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
