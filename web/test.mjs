// Exercise the shipped static files, through browser score evaluation and a
// real Web Audio context. Native is an independent reference, never a server.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { preview } from 'vite';
import { scratchDirectory } from '../verification/support/workspace.mjs';
import { addStock } from '../dist/stock.js';
import { localSkill } from './launch/skill.mjs';
import { docsPreview } from './launch/vite.config.mjs';
import { checkDance, checkPicker, checkTrackLinks } from './launch/dokuz.test.mjs';
import { checkSurge } from './launch/surge.test.mjs';
import { checkDocs } from './launch/docs/test.mjs';
import { render } from '../dist/index.js';
import { compileProjectIr } from '../dist/ir.js';
import { resolveProject } from '../dist/project-loader.js';

await using workspace=await scratchDirectory(resolve('.audio/verification/web/check-'));
const output=workspace.path;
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
  const alternate=process.argv.includes('--alternate');
  const outDir=resolve(alternate?'.audio/verification/launch/alternate-site':'web/launch/dist');
  const site = await preview({configFile:false, root:'web/launch', appType:'mpa', plugins:[docsPreview], build:{outDir}, preview:{host:'127.0.0.1', port:0, cors:false}});
  const hits = [];
  site.httpServer.on('request', req => hits.push(req.url));
  try {
    const origin = 'http://127.0.0.1:' + site.httpServer.address().port;
    await browser('open', origin + '/');
    const idea="document.querySelector('#brief').textContent";
    if (await evaluate("document.querySelector('#rotate-ideas').ariaLabel==='Pause ideas'"))
      await browser('click','#rotate-ideas');
    assert.match(await evaluate(idea),/^Make me a late-night house track/);
    assert.equal(await evaluate("document.querySelector('.songs [aria-pressed=true] b').textContent"),'Surge');
    await checkPicker(alternate,{browser,evaluate,wait});
    for (const count of [4,3]) {
      if(count===3)await browser('click','.songs button[data-song="Night Ferry"]');
      for (const width of [320, 390, 768, 1024, 1440]) {
        await browser('set', 'viewport', String(width), '850');
        assert(await evaluate('document.body.scrollWidth <= innerWidth'));
        assert(await evaluate(`(() => {
          const knobs=[...document.querySelectorAll('#editor [role=slider]')];
          const plot=document.querySelector('#scope .visual-plot').getBoundingClientRect();
          return knobs.length===${count} && plot.width>200 && knobs.every(el=>{
            const r=el.getBoundingClientRect();
            return r.width>65 && r.right<=innerWidth && (r.left>=plot.right || r.top>=plot.bottom);
          });
        })()`),'Canvas controls must fit at '+width);
      }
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
    assert.match(skill, /npx --yes --fetch-retries=0 --fetch-timeout=15000 audiocode@latest init "\$slug" --json/);
    assert.match(skill.replace(/\s+/g,' '), /AGENTS\.md.*Play.*npx --no-install audiocode docs sound-design --json.*Audition.*arrangement.*Canvas/);
    // verify-agent-init checks the detailed Canvas workflow in the generated AGENTS.md.
    assert(!skill.includes('--package') && !skill.includes('skill-install.json'));
    // A real drag catches user-select:all, which a scripted selection bypasses.
    async function selectWords(selector,words) {
      const {left,right,y}=await evaluate(`(() => {
        const el=document.querySelector(${JSON.stringify(selector)});
        el.scrollIntoView({block:'center',behavior:'instant'});
        const text=el.firstChild, words=${JSON.stringify(words)}, start=text.data.indexOf(words);
        const range=document.createRange();
        range.setStart(text,start);
        range.setEnd(text,start+words.length);
        const {left,right,top,height}=range.getBoundingClientRect();
        return {left,right,y:top+height/2};
      })()`);
      const move=x=>browser('mouse','move',String(Math.round(x)),String(Math.round(y)));
      await move(left);
      await browser('mouse','down');
      await move(right);
      await browser('mouse','up');
      assert.equal(await evaluate('getSelection().toString()'),words);
    }
    // Capture the browser's clipboard call without changing the user's clipboard.
    await evaluate(`Object.defineProperty(navigator,'clipboard',{value:{
      async writeText(text){window.copied=text;}
    }}) && true`);
    await selectWords('#brief','house track');
    await browser('click','#copy');
    const command = 'npx skills add ergunsh/audiocode';
    const prompt = await evaluate('window.copied');
    assert.match(prompt,/^Make me a late-night house track/);
    assert((await readFile('README.md', 'utf8')).includes('\n'+prompt+'\n'), 'README must contain the exact copied prompt');
    assert(prompt.includes(command) && prompt.includes('SKILL.md') && prompt.includes('house track'));
    assert.doesNotMatch(prompt, /open the preview/i);
    const first = await evaluate(idea);
    const seen = new Set([first]);
    const height = () => evaluate("document.querySelector('#prompt').offsetHeight");
    const initialHeight = await height();
    for (let i=0;i<4;i++) {
      await browser('click','#next-idea');
      const current = await evaluate(idea);
      seen.add(current);
      assert.equal(await height(),initialHeight);
      await browser('click','#copy');
      assert.equal(await evaluate('window.copied'),prompt.replace(first,current));
    }
    assert.equal(seen.size,5);
    await browser('click','#next-idea');
    assert.equal(await evaluate(idea),first);
    const terminal = 'npx skills use ergunsh/audiocode --agent ';
    await browser('click','#terminal');
    assert(await evaluate("document.querySelector('.examples').hidden"));
    await selectWords('#prompt code','skills use');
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
    assert.equal(await evaluate("document.querySelectorAll('a[href*=blue-hour]').length"),0);
    // Inspect the browser's real scheduled audio and output gains. Preserve
    // the original Web Audio graph, including its native playback calls.
    await evaluate(`(() => {
      window.starts = [];
      window.modulations = [];
      const start = AudioBufferSourceNode.prototype.start;
      const connect = AudioBufferSourceNode.prototype.connect;
      AudioBufferSourceNode.prototype.connect = function(dest) {
        this.testOutput = dest;
        return connect.apply(this,arguments);
      };
      AudioBufferSourceNode.prototype.start = function(at,from) {
        if(this.context instanceof AudioContext){
          if(this.testOutput instanceof BiquadFilterNode) window.modulations.push({node:this,from,at});
          else window.starts.push({audio:this.buffer, loop:this.loop, from, at, node:this, gain:this.testOutput.gain});
        }
        return start.apply(this,arguments);
      };
    })()`);
    const examples = [
      ['web/launch/night-ferry.ts','Night Ferry','Bells',7],
      ...alternate ? [
      ['web/launch/felt-room.ts','Felt Room','Bows',3],
      ['web/launch/cut-through.ts','Cut Through','Percussion',4],
      ] : [
      ['consumer/recipes/tide.ts','Neap Tide','Strings',3],
      ['consumer/recipes/stock.ts','Side Street','Horns',2],
      ],
    ];
    const pick=index=>browser('click','.songs button[data-song="'+examples[index][1]+'"]');
    const previews=()=>new Set(hits.filter(path=>path.endsWith('.mp3'))).size;
    const played="document.querySelector('#play').classList.contains('playing') && Number(document.querySelector('.demo > .deck input').value)>.2";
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
      await pick(index);
      const code=await readFile(file,'utf8');
      await addStock(output,code.match(/^\/\/ audiocode samples add (.+)$/m)[1].split(' '));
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
      await browser('click','.demo > .deck input');
      assert(await evaluate("Number(document.querySelector('.demo > .deck input').value)>4"));
      await browser('click','.ruler button:nth-child(2)');
      const start=await evaluate("Number(document.querySelector('.parts input').value)");
      if(title==='Felt Room')assert(Math.abs(start-480/76)<.01);
      else assert(start>7);
      await browser('click','#loop');
      await browser('click','#play');
      await wait(played+" && starts.length===2 && starts[1].loop");
      await browser('click',title==='Felt Room'?'[aria-label="Mute Left hand"]':'[aria-label="Mute Drums"]');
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
      const wav=await readFile(resolve(outDir,link));
      const {default:score}=await import('../'+file);
      const master=await render({...score,executionContext:{projectRoot:output}},
        'master',{intent:'export',encoding:'wav-pcm24',sampleRate:48000});
      assert(wav.equals(await readFile(master.path)));
    }
    // Choose a phrase in each score. Its actual AuditionCanvas is also the
    // native reference for the web demo, including the selected download.
    for (const [index,[file,title]] of examples.entries()) {
      await pick(index);
      const {auditionCanvas:canvas,patterns}=await import('../'+file);
      const {label}=canvas.controls[0];
      const options=patterns?.map(p=>p.label)??canvas.controls[0].options;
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
        const take=canvas.preview(patterns?.[variation].patch??{variation});
        const [from,to]=canvas.loopBars;
        const rate=240/take.tempo.value;
        const [a,b]=await evaluate("[starts[0].node.loopStart,starts[0].node.loopEnd]");
        assert(Math.abs(a-(from-1)*rate)<.001 && Math.abs(b-to*rate)<.001);
        assert(await evaluate("starts.every(s=>s.loop) && starts[0].node.context.state==='running'"));
        if(variation===2)assert(await evaluate("starts[0].gain.value<.01 && starts[1].from>starts[0].node.loopStart"));
        const after=await evaluate("[...document.querySelectorAll('.plots path')].map(p=>p.getAttribute('d'))");
        assert.equal(after.filter((path,i)=>path!==before[i]).length,1);
        const wav=await evaluate("document.querySelector('#download').getAttribute('href')");
        const master=await render({...take,executionContext:{projectRoot:output}},
          'master',{intent:'export',encoding:'wav-pcm24',sampleRate:48000});
        assert((await readFile(resolve(outDir,wav))).equals(await readFile(master.path)));
      }
      await browser('click','.save');
      await browser('click','.code-head button');
      assert.equal(await evaluate("document.querySelector('#music').textContent"),
        patterns?(await readFile(file,'utf8')).replace('patterns[0]!.patch','patterns[2]!.patch'):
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
      await pick((index+1)%examples.length);
      await pick(index);
      assert(await evaluate("document.querySelector('.choices button:last-child').getAttribute('aria-pressed')==='true' && document.querySelector('.save').getAttribute('aria-pressed')==='true'"));
      assert.equal(await evaluate("document.querySelector('#download').download"),title+' - '+options[2]+'.wav');
      await browser('click','.save');
    }
    // Audition controls operate on the selected stem. The original variation's
    // WAV remains native when a listener saves their own settings.
    for (const [index,[file]] of examples.entries()) {
      await pick(index);
      const {auditionCanvas:canvas}=await import('../'+file);
      const part=canvas.controls[0].label;
      const grid=alternate && index>0;
      assert.equal(await evaluate("document.querySelector('[data-editor]').dataset.editor"),grid?(index===1?'PianoRoll':'Steps'):['Knobs','Pad','Curve'][index]);
      const chart="document.querySelector('#scope .visual-plot path')?.getAttribute('d')";
      const measured="!!document.querySelector('#scope .visual[aria-busy=false] .visual-plot path')";
      const peak=()=>evaluate("parseFloat(document.querySelector('.visual-scale span:nth-child(2)').textContent)");
      if(grid){
        for(const width of [320,390,768,1440]){
          await browser('set','viewport',String(width),'850');
          assert(await evaluate(`(() => {
            const cells=[...document.querySelectorAll('#editor .cell,#editor .sequence-column')];
            return cells.length===${index===1?8:16} && document.body.scrollWidth<=innerWidth &&
              cells.every(el=>{
                const r=el.getBoundingClientRect();
                return r.left>=0 && r.right<=innerWidth && r.width>=15 && r.height>=40;
              });
          })()`),'editable grid fits at '+width);
        }
        await browser('click','.choices button:first-child');
        await wait(played);
        await browser('click','#play');
      }
      const original=await evaluate(chart);
      const originalPeak=await peak();
      const wav=await evaluate("document.querySelector('#download').href");
      await evaluate("starts.length=0");
      await browser('click','.listen-solo');
      await wait(played+" && starts.length===5 && starts.filter(s=>s.gain.value>.99).length===1");
      assert(await evaluate(`document.querySelector('[aria-label="Solo ${part}"]').getAttribute('aria-pressed')==='true'`));
      const gesture=async (name,key)=>{
        await browser('focus','#editor [aria-label="'+name+'"]');
        await browser('press',key);
        await wait(measured);
      };
      if(index===0){
        await gesture('Level','ArrowDown');
        assert(Math.abs(originalPeak-await peak()-1)<.15,'first step must use the same headroom as the preview');
        await gesture('Level','End');
        await gesture('Echo','End');
        assert.notEqual(await evaluate(chart),original);
        await browser('click','#scope figcaption div button:nth-child(2)');
        const spectrum=await evaluate(chart);
        assert(await evaluate("!!document.querySelector('#scope .signal-spectrum')"));
        await gesture('Brightness','Home');
        assert.notEqual(await evaluate(chart),spectrum);
        await browser('click','#scope figcaption div button:first-child');
        const level=await peak();
        await gesture('Level','Home');
        assert(Math.abs(level-await peak()-24)<.15,'the processed stereo plot should follow the level in dB');
        assert.deepEqual(await evaluate("[...document.querySelectorAll('.dial-cap span')].map(e=>e.textContent)"),['0%','60%','-24 dB']);
      }else if(grid){
        const {patterns}=await import('../'+file);
        await wait(measured);
        const running="starts.filter(s=>s.loop && s.gain.value>.99).at(-1)";
        if(index===1){
          assert.equal(await evaluate('Number(document.querySelector(".sequence input").value)'),patterns[0].patch.n1);
          await gesture('Piano 1','End');
        }else{
          assert.equal(await evaluate("[...document.querySelectorAll('.cell')].map(b=>b.dataset.hit).join('')"),patterns[0].patch.hats);
          await browser('click','.cell[aria-label="Step 1, off"]');
          await wait("document.querySelector('.cell').dataset.hit==='1'");
          await browser('click','.cell[aria-label="Step 1, closed"]');
          await wait("document.querySelector('.cell').dataset.hit==='2'");
        }
        await wait(measured+" && starts.some(s=>!s.loop&&s.audio.duration<4) && "+running+"?.at>starts[0].at");
        assert(await evaluate(`(() => {
          const s=${running}, ref=starts[0], span=s.node.loopEnd-s.node.loopStart;
          const expected=s.node.loopStart+(ref.from-ref.node.loopStart+s.at-ref.at)%span;
          return Math.abs(s.from-expected)<.002 && s.audio.getChannelData(0).some(x=>Math.abs(x)>.01);
        })()`),'edited notes must play on the original clock');
      }else if(index===1){
        assert(await evaluate("!!document.querySelector('.signal-envelope')"));
        await browser('focus','.pad .grab');
        await browser('press','ArrowLeft');
        await wait(measured);
        assert(Math.abs(originalPeak-await peak()-1)<.15);
        await browser('press','ArrowUp');
        await wait(measured);
        assert.match(await evaluate("document.querySelector('.grab').getAttribute('aria-valuetext')"),/-1 dB.*5 %/);
      }else{
        await browser('click','.accents button:nth-child(2)');
        await wait(measured);
        await gesture('Accent 1','End');
        assert.equal(await evaluate("document.querySelector('.sequence input').value"),'5');
        assert(await evaluate(`(() => {
          const {node,at,from}=modulations.at(-1),audio=starts.find(s=>s.gain.value>.99);
          const length=node.loopEnd-node.loopStart;
          const offset=(audio.from-audio.node.loopStart+at-audio.at)%length;
          return node.loop && Math.abs(node.loopStart+offset-from)<.002 &&
            node.buffer.getChannelData(0).some(sample=>sample<.5);
        })()`));
      }
      assert.notEqual(await evaluate(chart),original);
      const edited=await evaluate(chart);
      if(!grid)assert.equal(await evaluate('starts.length'),5,'the sound controls must not restart the music');
      else assert(await evaluate('starts.slice(0,5).every(s=>s.at===starts[0].at) && starts.slice(5).filter(s=>s.loop).length<=2'));
      assert.equal(await evaluate("document.querySelector('#download').href"),wav);
      await browser('click','.save');
      await pick((index+1)%examples.length);
      await pick(index);
      await wait(measured);
      assert.equal(await evaluate(chart),edited,'restore the processed plot with the saved controls');
      await browser('click','.save');
      await browser('click','#reset-sound');
      assert.equal(await evaluate(chart),original);
      await evaluate("starts.length=0");
      if(!grid && index===1)await browser('click','#scope figcaption div button:nth-child(2)');
      await browser('focus','.wave-selector');
      await browser('press','Shift+ArrowRight');
      await browser('press','Enter');
      await wait(played+" && starts.length===1 && starts[0].loop");
      const span=await evaluate("starts[0].node.loopEnd-starts[0].node.loopStart");
      await browser('click','.wave-loop');
      await wait("starts.length===2 && starts[1].loop");
      assert(await evaluate("Math.abs(starts[1].node.loopEnd-starts[1].node.loopStart-"+(span*64)+")<.002"));
      await browser('click','.wave-loop');
      await wait("starts.length===3 && !starts[2].loop");
      if(grid){
        const selector=index===1?'.sequence-column:nth-child(2)':'.beat:first-child .cell:first-child';
        const value=index===1?'Number(document.querySelector(\'input[aria-label="Piano 2"]\').value)':
          'Number(document.querySelector(".cell").dataset.hit)';
        await browser('click',selector);
        await wait(measured+' && '+value+'>0');
        await browser('click',selector);
        if(index===2)await browser('click',selector);
        await wait(measured+' && '+value+'===0 && document.querySelector("#reset-sound").disabled');
        assert.equal(await evaluate(chart),original,'a second piano click or complete hat cycle erases the hit');
      }
      if(!grid && index===2){
        await browser('focus','.wave-selector');
        await browser('press','Shift+ArrowRight');
        await browser('press','Enter');
        await wait("starts.length===4 && starts[3].loop");
        await browser('click','.accents button:first-child');
        await wait("starts.length===9 && starts.at(-1).gain.value>.99");
        assert(await evaluate(`(() => {
          const {node,at,from}=modulations.at(-1),audio=starts.at(-1);
          return node.loop && node.loopStart===audio.node.loopStart && node.loopEnd===audio.node.loopEnd &&
            Math.abs(node.loopEnd-node.loopStart-${span})<.001 && at===audio.at && from===audio.from;
        })()`),'short slices must share the same horn and accent clock');
      }
      await browser('click','#play');
    }
    await checkDance(outDir,{browser,evaluate,wait});
    await checkSurge(outDir,{browser,evaluate,wait});
    const assets=await readdir(outDir);
    assert.equal(assets.filter(path=>path.endsWith('.wav')).length,alternate?18:15);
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
    assert.doesNotMatch(await evaluate("document.querySelector('#prompt').textContent"), /open the preview/i);
    await checkTrackLinks({browser,evaluate,wait});
    await checkDocs(origin, prompt, { browser, evaluate, wait });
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
  await wait("document.querySelector('.part-detail h3').textContent==='kick-part' && !!document.querySelector('.piano-roll:not([hidden])')");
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
