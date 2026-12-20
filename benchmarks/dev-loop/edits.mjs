// Run from the repo root after npm run build. Requires Chrome and playwright-core.
// PLAYWRIGHT_CORE may point at an existing absolute index.mjs outside this repo.
import assert from 'node:assert/strict';
import {cp,readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {scratchDirectory} from '../../verification/support/workspace.mjs';
import {startWorkspaceServer} from '../../dist/dev/workspace-server.js';

const {chromium} = await import(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const rounds = Number(process.argv[2] ?? 10);
assert(Number.isInteger(rounds) && rounds >= 1 && rounds <= 30);
await using scratch = await scratchDirectory(resolve('.audio/edit-bench-'));
const path = resolve(scratch.path,'song.ts');
await cp(process.argv[3] ?? 'benchmarks/dev-loop/afterhours/song.ts',path);
const server = await startWorkspaceServer({path,open:false});
let browser;
try {
  browser = await chromium.launch({channel:'chrome',headless:true});
  const page = await browser.newPage({viewport:{width:1370,height:940}});
  const failures = [];
  page.on('pageerror',error => failures.push(error.message));
  page.on('response',async response => {
    if (response.status() >= 400) failures.push([response.status(),new URL(response.url()).pathname,(await response.text().catch(()=>"")).slice(0,480)]);
  });
  await page.addInitScript({content:'window.__productionObserverRowCap=16384;'+
    await readFile('scripts/production-browser-observer.js','utf8')});
  await page.goto(server.browserUrl);
  const knobs = ['Bass','Arp','Echo','Hook'];
  const slider = name => page.getByRole('slider',{name,exact:true});
  await slider('Bass').waitFor();
  await page.locator('#play').click();
  await page.waitForFunction(()=>window.__productionAudioContext?.currentTime>.25);
  await page.evaluate(()=>{
    window.marks=[];
    const mark = event => window.marks.push({at:event.timeStamp});
    new MutationObserver(()=>{
      const latest=window.marks.at(-1);
      if(!latest || latest.done) return;
      if(document.querySelector('.audio-pending')) latest.pending=true;
      else if(latest.pending) latest.done=performance.now();
    }).observe(document.body,{childList:true,subtree:true});
    window.addEventListener('keydown',mark,true);
    window.addEventListener('click',mark,true);
  });
  const edits=[];
  // Every round includes changing an instrument, an effect, notes, and rhythm.
  // Wait for each real revision so coalescing cannot make a slow edit disappear.
  for(let i=0;i<rounds;i++){
    const actions=knobs.map(name=>[name,()=>slider(name).press((i+10)%40<20?'ArrowRight':'ArrowLeft')]);
    actions.push(['Choice',()=>page.locator('.choice button').nth(i%2?1:2).click()],
      ['Steps',()=>page.locator('.steps .cell').nth(i%16).click()]);
    if(i===rounds-1){
      for(const label of ['Overdrive','Undo','Redo','Half light','Original']){
        const button=page.getByRole('button',{name:label,exact:true});
        actions.push([label,()=>(label==='Original'?button.and(page.locator('.patch')):button).click()]);
      }
    }
    for(const [name,act] of actions){
      const revision='revision-'+(edits.length+2);
      await act();
      edits.push({name,revision});
      try {
        await page.waitForFunction(rev=>document.querySelector('#playing-revision')?.textContent===rev,
          revision,{timeout:8000});
      } catch(error) {
        console.error(name,revision,failures,await page.locator('.canvas-message').textContent());
        throw error;
      }
      await page.waitForTimeout(140);
    }
  }
  const {marks,rows}=await page.evaluate(async()=>({marks:window.marks,...await window.__productionBrowserObserver.snapshot()}));
  assert.deepEqual(rows.failures,[]);
  assert.equal(marks.length,edits.length);
  assert(rows.decodes.every(d=>d.maxNativeDifference===0));
  const results=edits.map(({name,revision},i)=>{
    const {at,done}=marks[i];
    const prepare=rows.requests.find(r=>r.path==='/api/candidate' && r.request.revision===revision);
    const apply=rows.requests.find(r=>r.revisionApplication && r.excerpt?.revision===revision);
    assert(prepare && apply,'Missing native revision '+revision);
    const ids=new Set(rows.requests.filter(r=>r.excerpt?.revision===revision).map(r=>r.id));
    const decoded=new Set(rows.decodes.filter(d=>ids.has(d.requestId)).map(d=>d.id));
    const first=rows.schedules.find(s=>decoded.has(s.decodedId) && s.state==='running' &&
      (!s.stopped || (s.stopped.args[0]??s.stopped.audioTime)>s.args[0]));
    assert(first,'No native audio scheduled for '+revision);
    const start=first.at+(first.args[0]-first.audioTime)*1000;
    const app=apply.revisionApplication;
    const reserve=rows.requests.filter(r=>r.path==='/api/excerpts' && r.submittedAt>=prepare.submittedAt && r.submittedAt<apply.submittedAt);
    return {name,ui:done && done-at,reserve:reserve.length,history:app.initialization?.warmupFrames,
      applicationMs:Math.round(apply.respondedAt-apply.submittedAt),evaluate:prepare.submittedAt-at,prepare:apply.submittedAt-prepare.submittedAt,
      render:first.at-apply.submittedAt,queued:start-first.at,total:start-at};
  });
  if (process.env.EDIT_DETAILS) console.log(JSON.stringify(results));
  function percentile(values,p){
    return Math.round(values.sort((a,b)=>a-b)[Math.ceil(values.length*p)-1]);
  }
  console.table(['All',...new Set(results.map(r=>r.name))].map(name=>{
    const rows=name==='All'?results:results.filter(r=>r.name===name);
    const p95=key=>percentile(rows.map(r=>r[key]),.95);
    return {name,edits:rows.length,uiP95:rows.every(r=>r.ui!==undefined)?p95("ui"):null,under100:rows.filter(r=>r.total<100).length,evaluateP95:p95('evaluate'),prepareP95:p95('prepare'),
      renderP95:p95('render'),queuedP95:p95('queued'),median:percentile(rows.map(r=>r.total),.5),p95:p95('total')};
  }));
  assert.deepEqual(failures,[]);
} finally {
  await browser?.close();
  await server.close();
}
