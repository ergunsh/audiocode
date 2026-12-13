// Exercise the shipped static files, through browser score evaluation and a
// real Web Audio context. Native is an independent reference, never a server.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, readdir, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { preview } from 'vite';
import { localSkill } from './launch/skill.mjs';
import { render } from '../dist/index.js';
import { compileProjectIr } from '../dist/ir.js';
import { resolveProject } from '../dist/project-loader.js';

const output = resolve('.audio/verification/web');
await mkdir(output, {recursive:true});
const run = promisify(execFile);
const session = 'audiocode-web-' + process.pid;
async function browser(...args) {
  const { stdout } = await run('agent-browser', ['--session', session, '--json', ...args], {maxBuffer: 16 << 20, timeout: 60000});
  const response = JSON.parse(stdout);
  assert(response.success, response.error);
  return response.data;
}
const evaluate = async code => (await browser('eval', code)).result;
async function wait(code) {
  const end = Date.now() + 55000;
  while (Date.now() < end) {
    if (await evaluate(code)) return;
    await new Promise(resolve => setTimeout(resolve, 125));
  }
  throw Error('Timed out waiting for ' + code + '\n' + await evaluate('document.body.innerText.slice(0,800)'));
}
const ready = "document.querySelector('.render-line')?.textContent.includes('Ready')";
const source = "document.querySelector('textarea')";
async function edit(text) {
  await evaluate(`(() => {
    const field = ${source};
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(field, ${JSON.stringify(text)});
    field.dispatchEvent(new Event('input',{bubbles:true}));
  })()`);
  await browser('click', '.score-panel .export');
}
const comparisons = [];
async function compare(name) {
  const { project } = await resolveProject('examples/' + name + '.ts');
  const compiled = compileProjectIr(project);
  assert.equal(await evaluate('document.querySelector("main").dataset.projectHash'), compiled.projectHash);
  const local = await render({...project, executionContext:{projectRoot:process.cwd(),artifactRoot:output}},
    'master', {intent:'export', encoding:'wav-pcm24', sampleRate:48000});
  const native = await readFile(local.path);
  // Capture the real link Blob instead of populating the user's Downloads.
  const base64 = await evaluate(`(async () => {
    window.download = null;
    document.querySelector('.studio-actions .export').click();
    const response = await fetch(window.download.href);
    const bytes = new Uint8Array(await response.arrayBuffer());
    let binary = '';
    for (let i=0;i<bytes.length;i+=16384) binary += String.fromCharCode(...bytes.subarray(i,i+16384));
    return btoa(binary);
  })()`);
  const web = Buffer.from(base64, 'base64');
  assert.equal(web.length, native.length);
  assert.deepEqual(web.subarray(0,44), native.subarray(0,44));
  assert.equal(web.readUInt16LE(34), 24);
  let peak = 0, max = 0, squared = 0;
  for (let i=44; i<web.length; i+=3) {
    const sample = web.readIntLE(i, 3);
    const delta = Math.abs(sample - native.readIntLE(i, 3));
    peak = Math.max(peak, Math.abs(sample));
    max = Math.max(max, delta);
    squared += delta * delta;
  }
  const rms = Math.sqrt(squared * 3 / (web.length - 44));
  const result = { name, frames:(web.length - 44)/6, peak, max, rms };
  console.log(result);
  assert(peak > 0 && max <= 1 && rms <= 0.125, '24-bit sample difference exceeds tolerance');
  comparisons.push(result);
}

async function checkLaunch() {
  const site = await preview({configFile:false, root:'web/launch', preview:{host:'127.0.0.1', port:0, cors:false}});
  const hits = [];
  site.httpServer.on('request', req => hits.push(req.url));
  try {
    const origin = 'http://127.0.0.1:' + site.httpServer.address().port;
    await browser('open', origin + '/');
    for (const width of [320, 390, 768, 1024, 1440]) {
      await browser('set', 'viewport', String(width), '850');
      assert(await evaluate('document.body.scrollWidth <= innerWidth'));
    }
    assert(!hits.some(path => /(?:wav|mp3|flac)$|compiler\.js|engine\.wasm/.test(path)));
    const directory = origin + '/.well-known/agent-skills/';
    const {skills} = await (await fetch(directory + 'index.json')).json();
    assert.deepEqual(skills.map(s => [s.name, s.files]), [['audiocode', ['SKILL.md']]]);
    const skill = await (await fetch(directory + 'audiocode/SKILL.md')).text();
    assert.equal(skill, await readFile('skills/audiocode/SKILL.md', 'utf8'));
    assert.match(skill.replace(/\s+/g,' '), /same folder through revisions.*working title.*unused kebab-case.*init "\$slug" --json.*songTitle/);
    assert(!skill.includes('my-track'));
    const trial = localSkill(skill, '/tmp/AudioCode trial.tgz');
    assert.match(trial, /audiocode init "\$slug" --package '\/tmp\/AudioCode trial\.tgz' --offline --json/);
    assert.match(skill, /audiocode@latest init "\$slug" --json/);
    assert.match(skill, /AGENTS\.md[\s\S]*npx --no-install audiocode docs --json[\s\S]*Canvas/);
    // verify-agent-init checks the detailed Canvas workflow in the generated AGENTS.md.
    assert(!skill.includes('--package') && !skill.includes('skill-install.json'));
    // Capture the browser's clipboard call without changing the user's clipboard.
    await evaluate(`Object.defineProperty(navigator,'clipboard',{value:{
      async writeText(text){window.copied=text;}
    }}) && true`);
    await browser('click','#copy');
    const command = 'npx skills add ergunsh/audiocode';
    const prompt = await evaluate('window.copied');
    assert((await readFile('README.md', 'utf8')).includes('\n'+prompt+'\n'), 'README must contain the exact copied prompt');
    assert(prompt.includes(command) && prompt.includes('SKILL.md') && prompt.includes('house track') && prompt.includes('preview'));
    const terminal = 'npx skills use ergunsh/audiocode --agent ';
    await browser('click','#terminal');
    await browser('click','#copy');
    assert.equal(await evaluate('window.copied'),terminal+'codex');
    await browser('select','select','claude-code');
    await browser('click','#copy');
    assert.equal(await evaluate('window.copied'),terminal+'claude-code');
    await browser('click','#agent');
    await browser('click','#copy');
    assert.equal(await evaluate('window.copied'),prompt);
    await evaluate('navigator.clipboard.writeText=async()=>{throw Error("unavailable")}');
    await browser('click','#copy');
    await wait("getSelection().toString().includes('house track')");
    assert.equal(await evaluate("document.querySelectorAll('.songs button').length"),3);
    assert.equal(await evaluate("document.querySelectorAll('a[href*=blue-hour]').length"),0);
    // Inspect the browser's real scheduled audio and output gains. Preserve
    // the original Web Audio graph, including its native playback calls.
    await evaluate(`(() => {
      window.starts = [];
      const start = AudioBufferSourceNode.prototype.start;
      const connect = AudioBufferSourceNode.prototype.connect;
      AudioBufferSourceNode.prototype.connect = function(dest) {
        this.testOutput = dest;
        return connect.apply(this,arguments);
      };
      AudioBufferSourceNode.prototype.start = function(at,from) {
        window.starts.push({audio:this.buffer, loop:this.loop, from, at, node:this, gain:this.testOutput.gain});
        return start.apply(this,arguments);
      };
    })()`);
    const examples = [
      ['web/launch/night-ferry.ts','Night Ferry','Bells',7],
      ['consumer/recipes/tide.ts','Neap Tide','Strings',3],
      ['consumer/recipes/stock.ts','Side Street','Horns',2],
    ];
    const previews=()=>new Set(hits.filter(path=>path.endsWith('.mp3'))).size;
    const played="document.querySelector('#play').classList.contains('playing') && Number(document.querySelector('.wave input').value)>.2";
    // Positive-only and negative-only sums bound every mute/solo combination,
    // including intermediate gains during a crossfade. Use decoded samples.
    async function checkMix(masterIndex, partIndices) {
      assert.equal(new Set(partIndices).size,5);
      assert(await evaluate(`(() => {
        const master=starts[${masterIndex}].audio;
        const parts=${JSON.stringify(partIndices)}.map(i=>starts[i].audio);
        if(master.numberOfChannels!==2 || parts.some(b=>b.length!==master.length || b.numberOfChannels!==2))return false;
        for(let channel=0;channel<2;channel++){
          const lanes=parts.map(b=>b.getChannelData(channel)), original=master.getChannelData(channel);
          for(let i=0;i<original.length;i++){
            let high=0, low=0;
            for(const lane of lanes)if(lane[i]>0)high+=lane[i];else low+=lane[i];
            if(Math.max(high,-low,Math.abs(original[i]))>.95)return false;
          }
        }
        return true;
      })()`),'every selectable listening mix needs headroom');
    }
    for (const [index,[file,title,last,count]] of examples.entries()) {
      await browser('click', '.songs button:nth-child('+(index+1)+')');
      const code=await readFile(file,'utf8');
      assert.equal(await evaluate("document.querySelector('#download').download"),title+'.wav');
      assert.equal(await evaluate("document.querySelectorAll('.ruler button').length"),count);
      assert.equal(await evaluate("document.querySelectorAll('.plots svg').length"),5);
      assert.equal(await evaluate("document.querySelector('.channels div:last-child span').textContent"),last);
      assert(await evaluate("document.querySelector('#reset').disabled && document.querySelector('#loop').getAttribute('aria-pressed')==='false'"));
      assert(await evaluate("document.querySelector('#music').hidden && !document.querySelector('#music').textContent"));
      await browser('click','.code-head button');
      assert(await evaluate("!!document.querySelector('#music').offsetHeight"));
      assert.equal(await evaluate("document.querySelector('#music').textContent"),code);
      await browser('click','.code-head button');
      assert(await evaluate("document.querySelector('#music').hidden"));
      assert.equal(previews(),index*6);
      await evaluate("starts.length=0");
      await browser('click','#play');
      await wait(played);
      assert.equal(previews(),index*6+1);
      await browser('click','#play');
      await browser('click','.wave input');
      assert(await evaluate("Number(document.querySelector('.wave input').value)>4"));
      await browser('click','.ruler button:nth-child(2)');
      const start=await evaluate("Number(document.querySelector('.parts input').value)");
      assert(start>7);
      await browser('click','#loop');
      await browser('click','#play');
      await wait(played+" && starts.length===2 && starts[1].loop");
      await browser('click','[aria-label="Mute Drums"]');
      await wait("starts.length===7 && starts[1].gain.value<.01 && starts[2].gain.value===0");
      assert(await evaluate("starts.slice(-5).every(s=>s.loop && s.at===starts[2].at && Math.abs(s.from-s.node.loopStart)<3 && s.audio.getChannelData(0).some(x=>Math.abs(x)>.002))"));
      await checkMix(1,[2,3,4,5,6]);
      assert.equal(previews(),index*6+6);
      await browser('click','[aria-label="Solo Bass"]');
      await wait("starts.slice(-5).filter(s=>s.gain.value>.01).length===1 && starts[1].gain.value<.01");
      await browser('click','#reset');
      await wait("starts[1].gain.value>.99 && starts.slice(-5).every(s=>s.gain.value<.01)");
      assert.equal(await evaluate("starts.length"),7,'mixing must keep the original playback clock');
      await browser('click','#play');
      // Match the exact downloadable master to its native output.
      const link=await evaluate("document.querySelector('#download').getAttribute('href')");
      const wav=await readFile(resolve('web/launch/dist',link));
      const {default:score}=await import('../'+file);
      const master=await render({...score,executionContext:{projectRoot:resolve('.audio/verification/launch/showcase')}},
        'master',{intent:'export',encoding:'wav-pcm24',sampleRate:48000});
      assert(wav.equals(await readFile(master.path)));
    }
    // Choose a phrase in each score. Its actual AuditionCanvas is also the
    // native reference for the web demo, including the selected download.
    for (const [index,[file,title]] of examples.entries()) {
      await browser('click','.songs button:nth-child('+(index+1)+')');
      const {auditionCanvas:canvas}=await import('../'+file);
      const {options,label}=canvas.controls[0];
      assert.deepEqual(await evaluate("[...document.querySelectorAll('.choices button')].map(b=>b.textContent)"),options);
      assert.equal(await evaluate("document.querySelector('.channels .affected span').textContent"),label);
      assert(await evaluate(`(() => {
        const bounds=s=>document.querySelector(s).getBoundingClientRect();
        const lane=bounds('.plots .target'), marker=bounds('.focus'), ruler=bounds('.ruler .affected');
        return Math.abs(lane.top-marker.top)<2 && Math.abs(ruler.left-marker.left)<2 && marker.width>8;
      })()`));
      const before=await evaluate("[...document.querySelectorAll('.plots path')].map(p=>p.getAttribute('d'))");
      await evaluate("starts.length=0");
      for (const variation of [1,2]) {
        await browser('click','.choices button:nth-child('+(variation+1)+')');
        await wait(played+" && starts.length==="+variation+" && starts.at(-1).gain.value>.99");
        const take=canvas.preview({variation});
        const [from,to]=canvas.loopBars;
        const rate=240/take.tempo.value;
        const [a,b]=await evaluate("[starts[0].node.loopStart,starts[0].node.loopEnd]");
        assert(Math.abs(a-(from-1)*rate)<.001 && Math.abs(b-to*rate)<.001);
        assert(await evaluate("starts.every(s=>s.loop) && starts[0].node.context.state==='running'"));
        if(variation===2)assert(await evaluate("starts[0].gain.value<.01 && starts[1].from>starts[0].node.loopStart"));
        const after=await evaluate("[...document.querySelectorAll('.plots path')].map(p=>p.getAttribute('d'))");
        assert.equal(after.filter((path,i)=>path!==before[i]).length,1);
        const wav=await evaluate("document.querySelector('#download').getAttribute('href')");
        const master=await render({...take,executionContext:{projectRoot:resolve('.audio/verification/launch/showcase')}},
          'master',{intent:'export',encoding:'wav-pcm24',sampleRate:48000});
        assert((await readFile(resolve('web/launch/dist',wav))).equals(await readFile(master.path)));
      }
      await browser('click','.save');
      await browser('click','.code-head button');
      assert.equal(await evaluate("document.querySelector('#music').textContent"),
        (await readFile(file,'utf8')).replace('const initial = { variation: 0 };','const initial = { variation: 2 };'));
      await browser('click','.code-head button');
      await browser('click','[aria-label="Solo '+label+'"]');
      await wait("starts.length===7 && starts.filter(s=>s.gain.value>.99).length===1 && starts[1].gain.value<.01");
      const solo=await evaluate("starts.findIndex(s=>s.gain.value>.99)");
      const parts=[2,3,4,5,6];
      assert(parts.includes(solo));
      await checkMix(1,parts);
      await browser('click','.choices button:nth-child(2)');
      await wait("starts.length===8 && starts.at(-1).gain.value>.99 && starts["+solo+"].gain.value<.01");
      await checkMix(0,parts.map(i=>i===solo?7:i));
      await browser('click','#play');
      await browser('click','.songs button:nth-child('+((index+1)%3+1)+')');
      await browser('click','.songs button:nth-child('+(index+1)+')');
      assert(await evaluate("document.querySelector('.choices button:last-child').getAttribute('aria-pressed')==='true' && document.querySelector('.save').getAttribute('aria-pressed')==='true'"));
      assert.equal(await evaluate("document.querySelector('#download').download"),title+' - '+options[2]+'.wav');
      await browser('click','.save');
    }
    const assets=await readdir('web/launch/dist');
    assert.equal(assets.filter(path=>path.endsWith('.wav')).length,9);
    assert(!assets.some(path=>path.endsWith('.flac')));
    assert(await evaluate("Array.from(document.querySelectorAll('nav a')).every(a=>!a.hash||document.getElementById(a.hash.slice(1)))"));
    assert(!hits.some(path=>path.includes('/api/')||path.endsWith('engine.wasm')));
    // Keep independent Wasm and native parity coverage for the standalone
    // demo URL even though it is no longer the landing page's player.
    await browser('open',origin+'/play/?score=blue-hour');
    await wait(ready);
    const {project} = await resolveProject('web/launch/blue-hour.ts');
    assert.equal(await evaluate("document.querySelector('main').dataset.projectHash"),compileProjectIr(project).projectHash);
    assert.equal(await evaluate("document.querySelector('h1').textContent"),'Blue Hour');
    assert.equal(await evaluate("document.querySelectorAll('textarea,input[type=file],.score-choice select').length"),0);
    await browser('click','.studio-actions button[aria-pressed]');
    assert.equal(await evaluate("document.querySelector('.score-source').textContent"),await readFile('web/launch/blue-hour.ts','utf8'));
    assert.equal(await evaluate("document.querySelectorAll('textarea').length"),0);
    await browser('click','[aria-label="Close score"]');
    await browser('click','#play');
    await wait("document.querySelector('#elapsed').textContent!=='00:00.00'");
    await browser('click','#play');
    await browser('click','[aria-label="Mute melody"]');
    await wait(`document.querySelector('[aria-label="Mute melody"]')?.getAttribute('aria-pressed')==='true'`);
    await browser('click','.reset');
    assert(await evaluate("!!document.querySelector('[aria-label=\"Export WAV\"]:enabled')"));
    assert(hits.includes('/play/engine.wasm') && hits.every(path=>!path.includes('/api/')));
    await browser('click','.back');
    await wait("document.querySelector('#agent')?.getAttribute('aria-selected')==='true'");
    await browser('open', origin + '/?local=1');
    assert(await evaluate("document.querySelector('#prompt').textContent.includes('npx skills use '+location.origin)"));
  } finally {
    await site.close();
  }
}

const server = await preview({configFile:false, root:'web', preview:{host:'127.0.0.1', port:0, cors:false}});
const requests = [];
server.httpServer.on('request', req => requests.push([req.method, req.url]));
try {
  if (process.argv.includes('--launch')) await checkLaunch();
  await browser('open', 'http://127.0.0.1:' + server.httpServer.address().port + '/');
  await browser('set', 'viewport', '1376', '920');
  await wait(ready);
  await evaluate(`(() => {
    HTMLAnchorElement.prototype.click = function() { window.download = this; };
    const start = AudioBufferSourceNode.prototype.start;
    window.starts = [];
    AudioBufferSourceNode.prototype.start = function(...args) {
      window.starts.push({audio:this.buffer, loop:this.loop, ctx:this.context});
      return start.apply(this,args);
    };
  })()`);
  assert.equal(await evaluate("document.querySelectorAll('.lane-label').length"), 5);
  await browser('click', '#play');
  await wait("starts.length===6 && starts[0].ctx.currentTime>0.15 && document.querySelector('#elapsed').textContent!=='00:00.00'");
  assert(await evaluate('starts[0].audio.getChannelData(0).some(v=>Math.abs(v)>0.01)'));
  await browser('click', '#play');
  await browser('click', '[aria-label="Solo kick-part"]');
  assert(await evaluate("document.querySelector('[aria-label=\"Solo kick-part\"]').getAttribute('aria-pressed')==='true'"));
  await compare('v0.2-tune');
  await browser('click', '.reset');
  await browser('click', '[aria-label="Select kick-part"]');
  await wait("document.querySelector('.part-detail h3').textContent==='kick-part' && document.querySelector('.piano-roll:not([hidden])')");
  await evaluate(`(() => {
    const ruler=document.querySelector('.interactive-ruler');
    ruler.focus();
    for(const key of ['Home','ArrowRight']) ruler.dispatchEvent(new KeyboardEvent('keydown',{bubbles:true,key,shiftKey:key==='ArrowRight'}));
  })()`);
  await wait("!!document.querySelector('.loop-button')");
  await browser('click', '#play');
  await wait('starts.at(-1).loop');
  await browser('click', '#play');
  await browser('click', '.loop-button');
  for (const [label, name] of [['Two-Bar Beat','v0.2-beat'],['Parallel Drums','v0.3-routing'],['Pure Tone','v0-tone']]) {
    await browser('select', 'select[aria-label="Choose score"]', label);
    await wait(ready);
    await compare(name);
  }
  await wait("!!document.querySelector('.source-waveform')");
  const hash = await evaluate("document.querySelector('main').dataset.pcmHash");
  await browser('click', '.studio-actions [aria-pressed]');
  const original = await readFile('examples/v0-tone.ts','utf8');
  assert.equal(await evaluate(source + '.value'), original);
  await edit('while (true) {}');
  await wait("!!document.querySelector('iframe[sandbox]')");
  await browser('click', '[aria-label="Cancel rendering"]');
  await wait("!document.querySelector('iframe[sandbox]')");
  assert.equal(await evaluate("document.querySelector('main').dataset.pcmHash"), hash);
  for (const [bad, code] of [
    ['export default (', 'TYPESCRIPT_ERROR'],
    ['import {sample} from "audiocode"; export default sample("hat")', 'UNSUPPORTED_WEB_API'],
    ['import fs from "node:fs"; export default fs', 'UNSUPPORTED_WEB_IMPORT'],
    [original.replace('sec(1)', 'sec(61)'), 'RESOURCE_LIMIT'],
  ]) {
    await edit(bad);
    await wait(`document.querySelector('.diagnostic')?.textContent.includes('${code}')`);
    assert.equal(await evaluate("document.querySelector('main').dataset.pcmHash"), hash);
    assert(await evaluate("!document.querySelector('#play').disabled && document.querySelector('.studio-actions .export').disabled"));
  }
  const edited = original.replace('hz(440)', 'hz(330)');
  await evaluate(`(() => {
    const data = new DataTransfer();
    data.items.add(new File([${JSON.stringify(edited)}], 'third.ts', { type:'text/plain' }));
    const field = document.querySelector('input[type=file]');
    field.files = data.files;
    field.dispatchEvent(new Event('change', {bubbles:true}));
  })()`);
  await wait("document.querySelector('h1').textContent==='third.ts'");
  assert.equal(await evaluate(source + '.value'), edited);
  assert.equal(await evaluate("document.querySelector('main').dataset.pcmHash"), hash);
  await browser('click', '.score-panel .export');
  await wait(ready);
  assert.notEqual(await evaluate("document.querySelector('main').dataset.pcmHash"), hash);
  await browser('click', '.editor-head button[title]');
  assert.equal(await evaluate('fetch(window.download.href).then(r=>r.text())'), edited);
  await browser('set', 'viewport', '390', '844');
  await edit(original.replace('dB(-12)', 'dB(-1)').replace('  dB,', '  dB, dbtp,').replace('duration: sec(1)', 'duration: sec(1), ceiling: dbtp(-6)'));
  await wait("document.querySelector('.diagnostic')?.textContent.includes('ceiling')");
  assert(await evaluate("document.querySelector('.score-panel .diagnostic').getBoundingClientRect().bottom<=innerHeight"));
  assert(await evaluate("document.querySelector('.studio-actions .export').disabled"));
  assert(requests.every(([method, path]) => method === 'GET' && !path.includes('/api/')));
  assert(requests.some(([,path]) => path === '/engine.wasm'));
  console.log({pass:true, examples:comparisons.length, staticRequests:requests.length});
} finally {
  await browser('close').catch(() => {});
  await server.close();
}
