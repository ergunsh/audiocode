import { packagedEnginePath } from "../dist/native-engine.js";
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { cp, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { scratchDirectory } from '../verification/support/workspace.mjs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { decodeWav, verifyBasicMeasurements } from './production-quality-oracles.mjs';
import { semanticHash } from '../dist/canonical.js';
const exec = promisify(execFile), repository = resolve('.');
const reportRoot = resolve('.audio/verification/agent-experience');
await mkdir(reportRoot,{recursive:true});
await using sandbox = await scratchDirectory(join(tmpdir(),'audiocode-capabilities-'));
const root = sandbox.path;
const report = { suite:'agent-capabilities', root, pass:false, cases:[], renders:[] };
const env = {...process.env,npm_config_cache:join(root,"npm-cache")}; delete env.AUDIOCODE_ENGINE;
async function run(command,args,cwd=root,expected=0,environment=env) {
 let output;
 try { output = await exec(command,args,{cwd,env:environment,maxBuffer:16*1024*1024,timeout:120000}); assert.equal(expected,0,`expected refusal: ${args.join(' ')}`); }
 catch(error) { if (expected===0 || error.code!==expected) throw error; output=error; }
 return output.stdout;
}
const mark = name => report.cases.push(name);
try {
 const archivePath = process.argv[2] ?? join(root, JSON.parse(await run('npm',['pack','--json','--pack-destination',root],repository))[0].filename);
 await writeFile(join(root,'package.json'),JSON.stringify({private:true,type:'module'})+'\n');
 const toolballs = [];
 for (const dependency of ['typescript','@types/node','undici-types']) {
  const tool = JSON.parse(await run('npm',['pack','--json','--ignore-scripts','--pack-destination',root],join(repository,'node_modules',dependency)))[0];
  toolballs.push(join(root,tool.filename));
 }
 await run('npm',['install','--offline','--ignore-scripts','--no-audit','--no-fund',archivePath,...toolballs]);
 const installed=join(root,'node_modules/audiocode'), cli=join(installed,'dist/cli.js'), docs=join(installed,'dist/agent-docs');
 report.installed=installed;
 const call = async(args,expected=0,cwd=root)=>JSON.parse(await run(process.execPath,[cli,...args],cwd,expected));
 await writeFile(join(root,'audiocode.project.ts'),'throw new Error("DOCS_MUST_NOT_EVALUATE_PROJECT");\n');
 const beforeHelp=(await readdir(root)).sort();
 const dspHelp=await call(['dsp','--help']);
 assert.equal(dspHelp.experimental,true);
 assert.match(dspHelp.guidance,/audiocode docs dsp --json/);
 assert.doesNotMatch(JSON.stringify(await call(['--help'])),/\bRust\b|wasm32|\.rs\b/i);
 for(const args of [[],['--help'],['-h'],['help','init'],['init','unused-folder','--help'],['render','--help'],['dev','--help'],['progress','--help']]) {
  const h=await call(args); assert.equal(h.ok,true); assert.match(h.usage,/audiocode/);
 }
 assert.equal((await call(['help','nonexistent'],1)).error.code,'INVALID_COMMAND');
 assert.deepEqual((await readdir(root)).sort(),beforeHelp,'help must not create project or runtime state');
 mark('cli-help-no-project-evaluation-or-side-effects');
 for (const [args,code] of [
   [['--stem','bass'],'INVALID_COMMAND'],
   [['--intent','preview','--intent','export'],'INVALID_COMMAND'],
   [['--sample-rate','0'],'INVALID_RENDER_OPTIONS'],
 ]) {
   const result=await call(['render','master',...args,'--json'],1);
   assert.equal(result.error.code,code);
 }
 assert.deepEqual((await readdir(root)).sort(),beforeHelp,'invalid renders must leave no artifacts');
 mark('render-rejects-invalid-options-before-evaluating-project');

 const index=await call(['docs','--json']); assert.equal(index.ok,true); assert(JSON.stringify(index.index).length<=12000);
 report.identities={build:index.buildIdentity,docs:index.docIdentity};
 for(const family of index.index.families) {
  const topic=await call(['docs',family.id]); assert(topic.content.length>100);
  for(const example of topic.examples) await readFile(example);
  for(const match of topic.content.matchAll(/\[[^\]]*\]\(([^)#]+)(?:#[^)]*)?\)/g)) if(!/^[a-z]+:/.test(match[1])) await readFile(resolve(topic.path,'..',match[1]));
 }
 mark('offline-list-topics-recipe-links-budget-no-project-evaluation');
 const processorDetails=/\bRust\b|wasm32|WebAssembly|\.rs\b|\.dsp\.ts|Glasshouse|Double[ -]Take/i;
 assert.doesNotMatch(JSON.stringify(index.index),processorDetails);
 assert.doesNotMatch(await readFile(index.entry,'utf8'),processorDetails);
 const mixing=await call(['docs','mixing']);
 assert.doesNotMatch(JSON.stringify(mixing),processorDetails);
 assert.match(mixing.content,/docs dsp --json/);
 const guide=await call(['docs','dsp']);
 assert.equal(guide.experimental,true);
 assert.match(guide.content,/\*\*Experimental\.\*\*/);
 assert.equal(guide.content,await readFile(join(installed,'consumer/topics/dsp.md'),'utf8'));
 assert.equal(guide.examples.length,8);
 assert.match(guide.content,/wasm32-unknown-unknown/);
 assert.match(guide.content,/dsp glass\.rs --params pitch,ring,light,mix/);
 const panels=await call(['docs','panels']);
 assert.equal(panels.experimental,true);
 assert.equal(panels.content,await readFile(join(installed,'consumer/topics/panels.md'),'utf8'));
 assert.doesNotMatch(JSON.stringify(panels),processorDetails);
 assert.deepEqual(panels.examples,[join(docs,'recipes/echo-panel.ts')]);
 assert.match((await call(['docs','foundations'])).content,/docs panels --json/);
 for (const [query,expected] of [
   ['distortion','mixing'], ['tape saturation','mixing'],
   ['dsp','dsp'], ['custom effect','dsp'], ['custom DSP','dsp'], ['Rust','dsp'], ['WebAssembly','dsp'],
   ['panel','panels'], ['custom panel','panels'], ['custom Canvas panel','panels'],
 ]) {
   const topics=(await call(['docs','--search',query])).matches.filter(m=>m.kind==='topic');
   assert.equal(topics[0]?.name,expected,query);
   if(expected!=='mixing') assert.equal(topics[0].experimental,true,query);
   if(expected==='panels') assert(!topics.some(m=>m.name==='dsp'),query);
 }
 const definition=await call(['docs','defineEffect']);
 assert.equal(definition.experimental,true);
 assert.equal(definition.guidance,guide.path);
 assert.match(definition.signature,/defineEffect/);
 const canvas=await call(['docs','AuditionCanvas']);
 assert.equal(canvas.experimental,undefined);
 assert.match(canvas.signature,/@experimental[^\n]*\n\s*readonly panel\?/);
 mark('experimental-dsp-and-panel-discovery');
 const sdk = await import(pathToFileURL(join(installed,'dist/index.js')));
 const symbols=JSON.parse(await readFile(join(docs,'symbols.json'),'utf8'));
 for(const name of Object.keys(sdk)) assert(symbols.some(s=>s.name===name),`missing export ${name}`);
 const options=await call(['docs','RenderOptions']); assert.match(options.signature,/sampleRate/); assert.doesNotMatch(options.signature,/stems\?/);
 for(const name of ['measure','catalog','ladder24','fm','sweep']) { assert.equal(sdk[name],undefined); assert.equal((await call(['docs',name],1)).error.code,'DOCS_NOT_FOUND'); }
 const focus=await call(['docs','foundations']);
 const example=focus.examples.find(path=>path.endsWith('/groove-and-echo.ts'));
 assert(example);
 const sketch=await readFile(example,'utf8');
 for(const control of ['Choice','Knobs','Waveform','Envelope']) assert(sketch.includes('"'+control+'"'));
 assert.match(focus.content,/one musical question[\s\S]*Keep open decisions adjustable[\s\S]*History/);
 const limits=(await call(['docs','limitations'])).content;
 assert.match(limits,/characterize/);
 assert.match((await call(['docs','SampleRegistry'])).signature,/@deprecated[^\n]*measurements[\s\S]*characterize\?/);
 assert.match(limits,/audiocode dev-attach/);
 assert.doesNotMatch(limits,/fresh attachment is not implemented/);
 assert((await call(['docs','--search','bass'])).matches.some(x=>x.name==='subBass'));
 assert.equal((await call(['docs','--search','nonexistent-capability-xyz'])).total,0);
 assert.equal((await call(['docs','--search',''])).matches.length,20);
 assert.equal((await call(['docs','--search','a'.repeat(201)],1)).error.code,'INVALID_COMMAND');
 assert.equal((await call(['docs','../package.json'],1)).error.code,'DOCS_NOT_FOUND');
 assert.equal((await call(['docs','--unknown','x'],1)).error.code,'INVALID_COMMAND');
 mark('runtime-exports-signatures-unavailable-features-search-unknown-bounds');
 const nested=join(root,'nested','song'); await mkdir(nested,{recursive:true});
 assert.equal((await call(['docs'],0,nested)).root,index.root); mark('hoisted-package-resolution');
 const native=packagedEnginePath(installed);
 await rename(native,native+'.held');
 try { assert.equal((await call(['samples','stock','bright','piano'])).sounds[0].name, 'keys/bright'); assert.equal((await call(['docs','execution'])).ok,true); assert.equal((await call(['init','--help'])).ok,true); } finally { await rename(native+'.held',native); }
 mark('lookup-without-native-executable');
 const stock = await call(['samples','stock']);
 assert.equal(stock.sounds.length, 64);
 assert.equal(stock.groups.length, 9);
 assert.equal(new Set(stock.sounds.map(s => s.name)).size, stock.sounds.length);
 assert.equal((await call(['samples','stock','unheard-of'])).sounds.length, 0);
 const browser = await readFile(stock.browser, 'utf8');
 for (const {name} of stock.sounds) assert(browser.includes('"' + name + '"'));
 const studies = new Map([['hammer.ts', [155,4]], ['rivet.ts', [180,6]], ['percussion.ts', [132,4]]]);
 const scores = ['stock.ts','tide.ts', ...studies.keys()];
 assert.deepEqual(stock.recipes.map(r => r.path).sort(), scores.map(file => join(index.root,'recipes',file)).sort());
 for (const {path} of stock.recipes) {
  const source = await readFile(path, 'utf8');
  assert(browser.includes('data:text/plain;charset=utf-8,' + encodeURIComponent(source)), path);
 }
 for (const [query, name, file] of [
  ['Hard Techno Kick', 'ingredients/pulse', 'hammer.ts'],
  ['hard-techno kick', 'ingredients/skin', 'hammer.ts'],
  ['gabber kick', 'ingredients/rasp', 'rivet.ts'],
  ['metallic hat', 'ingredients/steel', 'percussion.ts'],
 ]) {
  const found = await call(['samples','stock',...query.split(' ')]);
  assert(found.sounds.some(sound => sound.name === name), query);
  assert.deepEqual(found.recipes.map(r => r.path), [join(index.root,'recipes',file)]);
  assert(browser.includes('"' + file + '"'));
 }
 const layers = await call(['samples','stock','ingredients']);
 assert.equal(layers.sounds.length,12);
 assert.deepEqual(layers.sounds.filter(s => s.rootNote).map(s => [s.name, s.rootNote]), [
  ['ingredients/dive','A1'], ['ingredients/rasp','A1'], ['ingredients/pulse','F1'], ['ingredients/sub','A1'],
 ]);
 for (const query of ['gabber','hard techno','Hammer','Rivet']) {
  const {matches}=await call(['docs','--search',query]);
  assert.equal(matches.filter(m=>m.name==='sound-design').length,1,query);
 }
 assert.doesNotMatch(JSON.stringify(index.index.families),/hard[- ]techno|gabber/i);
 assert.equal((await call(['samples','add','club','../stock'],1)).error.code, 'MISSING_SAMPLE');
 assert.equal((await call(['samples','add'],1)).error.code,'INVALID_COMMAND');
 assert.equal((await call(['samples','stock','--unknown','foo'],1)).error.code,'INVALID_COMMAND');
 const kick = join(stock.directory,'club/kick.wav');
 const originalKick = await readFile(kick);
 try {
  await writeFile(kick, 'damaged');
  assert.equal((await call(['samples','add','keys/grand','club/kick'],1)).error.code,'STOCK_INVALID');
 } finally { await writeFile(kick, originalKick); }
 assert(!(await readdir(root)).includes('.audio'), 'lookup and failed preflight leave project untouched');
 await call(['samples','import',kick,'--as','keys/grand','--project',join(nested,'song.ts')]);
 const conflictLock = join(nested,'.audio/manifest.lock');
 const userLock = await readFile(conflictLock);
 assert.equal((await call(['samples','add','club','keys/grand','--project',join(nested,'song.ts')],1)).error.code,'SAMPLE_CONFLICT');
 assert.deepEqual(await readFile(conflictLock),userLock);
 mark('stock-offline-discovery-inventory-integrity-and-conflicts');

 async function mutate(file,content,code) {
  const original=await readFile(file); await writeFile(file,content);
  try { assert.equal((await call(['docs'],1)).error.code,code); }
  finally { await writeFile(file,original); }
 }
 await mutate(join(docs,'topics/foundations.md'),'corrupt','DOCS_INVALID');
 await mutate(join(docs,'manifest.json'),JSON.stringify({schemaVersion:2}),'DOCS_INVALID');
 const manifestFile=join(docs,'manifest.json'), originalManifest=await readFile(manifestFile);
 const originalIndex=await readFile(join(docs,'index.json'));
 try {
  const corrupt=JSON.stringify({schemaVersion:1, families:'bad'}); await writeFile(join(docs,'index.json'),corrupt);
  const manifest=JSON.parse(originalManifest); manifest.files['index.json']=semanticHash(corrupt); manifest.docIdentity=semanticHash(manifest.files);
  await writeFile(manifestFile,JSON.stringify(manifest)); assert.equal((await call(['docs'],1)).error.code,'DOCS_INVALID');
 } finally { await writeFile(manifestFile,originalManifest); await writeFile(join(docs,'index.json'),originalIndex); }
 await rename(manifestFile,manifestFile+'.held');
 try { assert.equal((await call(['docs'],1)).error.code,'DOCS_MISSING'); } finally { await rename(manifestFile+'.held',manifestFile); }
 const js=join(installed,'dist/index.js'); await mutate(js,(await readFile(js,'utf8'))+'\n// mismatched build\n','DOCS_MISMATCH');
 mark('missing-corrupt-invalid-schema-docs-sdk-mismatch');
 for(const name of ['sketch.ts','groove.ts','groove-and-echo.ts','sound.ts','samples.ts','progression.ts','palette.ts',...scores,'prepare-sample.mjs','analyze.mjs','audition.mjs','passage.mjs','listening.mjs','reference.mjs']) await cp(join(docs,'recipes',name),join(root,name));
 const patterns = (await call(['docs', 'patterns'])).content.match(/```ts\n([\s\S]*?)\n```/);
 assert(patterns, 'the pattern guide includes a runnable score');
 await writeFile(join(root, 'answer.ts'), patterns[1]);
 await cp(join(docs,'recipes/glasshouse'),join(root,'glasshouse'),{recursive:true});
 await writeFile(join(root,'glasshouse/usage.ts'),`
   import {glass} from './song.ts';
   import {hz,norm} from 'audiocode';
   glass({pitch:hz(440),mix:norm(.5)});
   // @ts-expect-error pitch takes a frequency
   glass({pitch:norm(.5)});
   // @ts-expect-error the effect has no feedback parameter
   glass({feedback:norm(.4)});
 `);
 // Without rustc on the search path, a real authoring attempt must fail cleanly.
 // Playback and export still use the packaged engine and original artifact.
 const withoutRust=async(args,expected=0)=>JSON.parse(
   await run(process.execPath,[cli,...args],root,expected,{...env,PATH:join(root,'absent-bin')})
 );
 await cp(panels.examples[0],join(root,'echo-panel.ts'));
 const echo=await withoutRust(['render','master','echo-panel.ts','--intent','export','--summary','--json']);
 assert.equal(echo.measurements.clipping.samples,0);
 assert.equal(echo.measurements.peak.sample.status,'ok');
 mark('standalone-panel-with-built-in-delay');
 const artifact=join(root,'glasshouse/glass.dsp.ts');
 const beforeBuild=await readFile(artifact,'utf8');
 const missing=await withoutRust(['dsp','glasshouse/glass.rs','--params','pitch,ring,light,mix','--pages','1','--json'],1);
 assert.equal(missing.error.code,'DSP_BUILD_FAILED');
 assert.match(missing.error.message,/rustc.*wasm32-unknown-unknown/);
 assert.equal(await readFile(artifact,'utf8'),beforeBuild);
 const glass = await withoutRust(['render','master','glasshouse/song.ts','--intent','export','--summary','--json']);
 assert.equal(glass.measurements.clipping.samples,0);
 assert.equal(glass.measurements.peak.sample.status,'ok');
 mark('installed-project-dsp-precompiled-and-measured');
 await cp(join(docs,'recipes/double-take'),join(root,'double-take'),{recursive:true});
 const decks = await withoutRust(['render','master','double-take/song.ts','--intent','export','--summary','--json']);
 assert.equal(decks.measurements.clipping.samples,0);
 assert.equal(decks.measurements.peak.sample.status,'ok');
 await writeFile(join(root,'double-take/usage.ts'),`
   import {auditionCanvas} from './song.ts';
   type Panel = Extract<typeof auditionCanvas.controls[number],{type:"Panel"}>;
   const a:Panel['bind']={wear:'pianoWear',drift:'drumDrift'};
   // @ts-expect-error a binding must target an existing score key
   const b:Panel['bind']={wear:'missing'};
 `);
 mark('installed-reusable-panel-keys-and-export');
 await writeFile(join(root,'tsconfig.json'), JSON.stringify({
  files:['echo-panel.ts','double-take/usage.ts','glasshouse/usage.ts'],
  compilerOptions: { target:'ES2022', module:'NodeNext', moduleResolution:'NodeNext', strict:true, allowImportingTsExtensions:true,
    noEmit:true, allowJs:true, checkJs:true, types:['node'] },
  include:[...scores,'answer.ts','sketch.ts','groove.ts','groove-and-echo.ts','sound.ts','samples.ts','progression.ts','palette.ts','audition.mjs','passage.mjs'],
 }));
 await run(process.execPath,[join(root,'node_modules/typescript/bin/tsc'),'--noEmit']); mark('installed-recipes-typecheck');
 await run(process.execPath,['prepare-sample.mjs']);
 const sourceRoot = sdk.projectContext(pathToFileURL(join(root, 'stock.ts')));
 const library = sdk.registry(root);
 const preserved = (await library.entries()).samples['example/tone'];
 // Give each score an empty registry so the previous score cannot hide a missing import.
 for (const file of scores) {
  const score = await readFile(join(root,file),'utf8');
  const selectors = score.match(/^\/\/ audiocode samples add (.+)$/m)[1].split(' ');
  const project = join(root, 'scores', file.slice(0,-3));
  await mkdir(project, { recursive:true });
  await writeFile(join(project,file), score);
  await call(['samples','add',...selectors],0,project);
  const detail = studies.has(file) ? ['--sample-rate','48000'] : ['--summary'];
  const result = await call(['render','master',file,'--intent','export','--quality','final',...detail],0,project);
  const wav = decodeWav(await readFile(result.path));
  verifyBasicMeasurements(wav, result.measurements);
  assert(result.measurements.loudness.integrated.value.value > -30);
  if (studies.has(file)) {
   assert.equal(result.latency.seconds.value, result.latency.frames / 48000, file + ' reports inconsistent latency');
   const [tempo,bars] = studies.get(file);
   const bar = 240 * 48000 / tempo;
   assert(wav.frames >= Math.floor(bar * bars),file);
   const first = wav.pcm[0].subarray(0, Math.floor(bar));
   const second = wav.pcm[0].subarray(Math.round(bar), Math.round(bar) + first.length);
   assert(first.some(x => Math.abs(x) > .05) && second.some(x => Math.abs(x) > .05),file);
   assert(first.some((x,i) => Math.abs(x - second[i]) > .1),file);
  } else assert(wav.frames > 15*48000);
  assert.equal(result.measurements.clipping.samples,0);
  report.renders.push({entry:file,frames:wav.frames,renderHash:result.renderHash,nativePcmHash:result.nativePcmHash});
 }
 const added = await call(['samples','add',...stock.groups,'club/kick']);
 assert.equal(added.added.length,stock.sounds.length);
 const entries = (await library.entries()).samples;
 assert.deepEqual(entries['example/tone'],preserved);
 await call(['samples','add','club/kick','keys/grand']);
 assert.deepEqual((await library.entries()).samples,entries);
 const hashes = new Set();
 for (const {name,rootNote} of stock.sounds) {
  const voice = sdk.player(sdk.sample(name),rootNote ? {rootNote:sdk.pitch(rootNote)} : {});
  const part = rootNote ? sdk.note(rootNote).sound(voice) : sdk.s(voice).pattern('x');
  const result = await sdk.render(sdk.standalone(part,{executionContext:sourceRoot}),'master');
  const audio = decodeWav(await readFile(result.path));
  assert(audio.pcm.some(c => c.some(x => Math.abs(x) > .005)),name);
  assert.equal(result.measurements.clipping.samples,0,name);
  hashes.add(result.nativePcmHash);
 }
 assert.equal(hashes.size,stock.sounds.length);
 mark('all-stock-voices-unique-audible-repeat-safe-and-five-native-scores');

 const authoring=await call(['docs','authoring']);
 assert(authoring.examples.includes(join(docs,'recipes/sketch.ts')));
 for(const entry of ['sound.ts','groove.ts','samples.ts','sketch.ts']) {
  assert.equal((await call(['build',entry,'--json'])).ok,true);
  const args=['render','master',entry,'--intent','export','--quality','final','--tail','truncate','--json'];
  const result=await call(args), bytes=await readFile(result.path), audio=decodeWav(bytes);
  assert(audio.frames>0); assert(audio.pcm.some(channel=>channel.some(x=>Math.abs(x)>1e-5)));
  verifyBasicMeasurements(audio,result.measurements); assert.equal(result.measurements.clipping.samples,0);
  const expected={
   'sound.ts':48000, 'samples.ts':96000,
   'groove.ts':360000+2400, // 4 bars at 128 BPM plus 50 ms release
   'sketch.ts':192000+2160, // 2 bars at 120 BPM plus 45 ms release
  }[entry];
  assert.equal(audio.frames,expected,`authored duration ${entry}`);
  const warm=await call(args); assert.equal(warm.cached,true);
  for(const field of ['renderHash','nativePcmHash','encodedFileHash']) assert.equal(warm[field],result[field]);
  report.renders.push({entry,frames:audio.frames,renderHash:result.renderHash,nativePcmHash:result.nativePcmHash,encodedFileHash:result.encodedFileHash});
 }
 mark('real-native-sound-groove-sample-clip-wav-measurement-duration-repeat');
 async function builtScore(file) {
  const built = await sdk.build((await import(pathToFileURL(join(root, file)))).default);
  assert.equal(built.ok, true);
  return JSON.parse(await readFile(join(root, '.audio', 'build', built.projectHash.slice(7) + '.ir.json'), 'utf8'));
 }
 const answer = await builtScore('answer.ts');
 assert.equal(answer.buses.left.pan, -.2);
 assert.deepEqual(Object.values(answer.patterns).flatMap(p => p.events.map(e => [e.pitch.midi, e.velocity])), [[38,.8],[50,.5]]);
 const passage = join(docs, 'recipes/passage.mjs');
 const reply = JSON.parse(await run(process.execPath, [passage, 'answer.ts', '2', '1']));
 assert.deepEqual(reply.compare, [process.execPath, passage, 'answer.ts', '2', '1', reply.renderHash]);
 const [left, right] = decodeWav(await readFile(reply.wav)).pcm;
 const energy = samples => samples.reduce((sum, x) => sum + x*x, 0);
 assert(energy(left) > energy(right) && energy(right) > 0);
 mark('installed-pattern-guide-velocity-pan-and-second-cycle-audio');
 const progressionIr = await builtScore('progression.ts');
 const rat=r=>Number(r.numerator)/Number(r.denominator);
 assert.equal(rat(progressionIr.standalone.arrangement.durationBeats),32);
 const events=progressionIr.patterns['pad-part'].events;
 assert.deepEqual([...new Set(events.map(e=>rat(e.onset)))],[0,8,16,24]);
 assert.equal(events.length,16);
 assert.deepEqual([0,8,16,24].map(onset=>events.filter(e=>rat(e.onset)===onset).map(e=>e.pitch.midi).sort((a,b)=>a-b)),[[50,53,57,60],[53,57,60,67],[50,53,57,60],[53,57,60,67]]);
 assert(events.every(e=>rat(e.duration)===7.5));
 const pArgs=['render','master','progression.ts','--intent','export','--quality','final','--encoding','wav-f32','--json'];
 const detailed=await call(pArgs), summary=await call([...pArgs,'--summary']);
 for(const field of ['path','manifestPath','renderHash','nativePcmHash','encodedFileHash']) assert.equal(summary[field],detailed[field]);
 for(const field of ['peak','clipping','crestFactor','stereo']) assert.deepEqual(summary.measurements[field],detailed.measurements[field]);
 assert.deepEqual(summary.measurements.loudness.integrated,detailed.measurements.loudness.integrated);
 assert.equal(summary.measurements.clipping.samples,0);
 assert.equal(summary.measurements.envelope,undefined);
 assert(JSON.stringify(summary).length<6000);
 const fullManifest=JSON.parse(await readFile(summary.manifestPath,'utf8'));
 assert.deepEqual(fullManifest.measurements,detailed.measurements);
 await writeFile(join(root,'silent.ts'),`import {dc,standalone,sec,projectContext} from 'audiocode'; export default standalone(dc(0),{duration:sec(0.01),executionContext:projectContext(import.meta.url)});\n`);
 await writeFile(join(root,'rest.ts'),`import {dc,standalone,sec} from 'audiocode'; export default standalone(dc(0),{duration:sec(4)});`);
 const rest = JSON.parse(await run(process.execPath, [passage, 'rest.ts', '1', '1'], root, 1));
 assert.equal(rest.error.code, 'INVALID_AUDITION');
 assert.match(rest.error.message, /audible/);
 const silent=await call(['render','master','silent.ts','--intent','export','--summary']);
 assert.equal(silent.measurements.peak.sample.value,null);assert.equal(silent.measurements.peak.sample.status,'unavailable');assert.equal(silent.measurements.loudness.integrated.value,null);
 const preview=await call(['render','master','sound.ts','--summary']);
 assert.equal(preview.measurements.detail,'basic');assert.equal(preview.measurements.loudness,undefined);
 const progressionAudio=decodeWav(await readFile(detailed.path));
 verifyBasicMeasurements(progressionAudio,detailed.measurements);
 assert(progressionAudio.pcm.some(channel=>channel.some(x=>Math.abs(x)>1e-5)));
 report.renders.push({entry:'progression.ts',frames:progressionAudio.frames,renderHash:detailed.renderHash,nativePcmHash:detailed.nativePcmHash,encodedFileHash:detailed.encodedFileHash});
 mark('two-bar-chords-eight-bar-form-native-export-summary-preserves-audio-and-full-manifest');

 const design=(await call(['docs','sound-design'])).content;
 for(const required of [/placeholders/,/freeze/,/rootNote/,/audition\.mjs/,/UNBOUNDED_CONTROL/,/--reference/,/--inspect/,/matchedDeltaDb/]) assert.match(design,required);
 assert.match(authoring.content,/sound-design\.md/);
 assert.match((await call(['docs','synthesis'])).content,/sound-design\.md/);
 assert(index.index.families.findIndex(f=>f.id==='sound-design')<index.index.families.findIndex(f=>f.id==='synthesis'),'palette guidance precedes the capability inventory');
 assert.equal((await call(['build','palette.ts','--json'])).ok,true);
 const paletteRender=await call(['render','master','palette.ts','--intent','export','--quality','final','--tail','truncate','--summary','--json']);
 assert.equal(paletteRender.measurements.clipping.samples,0);
 const paletteFrames=decodeWav(await readFile(paletteRender.path)).frames;
 assert(paletteFrames>=365714&&paletteFrames<365714+48000,'4 bars at 126 BPM plus the declared pad release');
 report.renders.push({entry:'palette.ts',renderHash:paletteRender.renderHash,nativePcmHash:paletteRender.nativePcmHash,encodedFileHash:paletteRender.encodedFileHash});
 const auditions=(await run(process.execPath,['audition.mjs','./palette.ts'])).trim().split('\n').map(line=>JSON.parse(line));
 assert.deepEqual(auditions.map(a=>a.name).sort(),['fmBass','kick','metalHat','pluck','pwmLead','vowelPad']);
 for(const a of auditions) { assert(Number.isFinite(a.peakDbfs)&&a.peakDbfs<0,`${a.name} stays below full scale alone`); assert(Number.isFinite(a.centroidHz)); await readFile(a.wav); }
 const heard=Object.fromEntries(auditions.map(a=>[a.name,a]));
 assert(heard.kick.centroidHz<200&&heard.fmBass.centroidHz<200&&heard.metalHat.centroidHz>5000,'audition facts separate low and high roles');
 assert(heard.fmBass.bands[120]>-40,'the FM layer adds harmonics above a plain sub');
 assert([heard.metalHat,heard.pluck,heard.vowelPad].every(a=>Number.isFinite(a.decayTo20dBMs)));
 assert(heard.metalHat.decayTo20dBMs<heard.pluck.decayTo20dBMs&&heard.pluck.decayTo20dBMs<heard.vowelPad.decayTo20dBMs,'audition reports distinct envelopes');
 assert.equal(heard.vowelPad.beats,4); assert.equal(heard.kick.beats,null); assert(heard.vowelPad.timeToPeakRmsMs>=100,'a held pad reaches its slow attack');
 assert.deepEqual((await run(process.execPath,['audition.mjs','./palette.ts','kick'])).trim().split('\n').map(line=>JSON.parse(line).name),['kick']);
 for (const args of [['groove.ts'], ['palette.ts', 'kik'], ['palette.ts', 'kick', 'kik']]) {
  const refusal = JSON.parse(await run(process.execPath, ['audition.mjs', ...args], root, 1));
  assert.equal(refusal.error.code, 'INVALID_AUDITION');
  assert.match(refusal.error.message, args.length === 1 ? /Instrument/ : /kik/);
 }
 mark('designed-palette-native-export-and-per-sound-audition-facts');
 const before=report.renders.find(r=>r.entry==='groove.ts');
 const groove=join(root,'groove.ts'); await writeFile(groove,(await readFile(groove,'utf8')).replace('gain: dB(-3)','gain: dB(-12)'));
 const edited=await call(['render','master','groove.ts','--intent','export','--tail','truncate']); assert.notEqual(edited.nativePcmHash,before.nativePcmHash);
 const analysis=JSON.parse(await run(process.execPath,['analyze.mjs'])); assert.equal(analysis.built.ok,true); assert.equal(analysis.facts.status,'ok');
 mark('localized-source-edit-changes-pcm-and-factual-analysis-recipe');
 report.pass=true;
} catch(error) { report.error={message:error.message,stack:error.stack,stderr:error.stderr,stdout:error.stdout}; process.exitCode=1; }
await writeFile(join(reportRoot,`capabilities-${Date.now()}.json`),JSON.stringify(report,null,2)+'\n');
await writeFile(join(reportRoot,'capabilities.json'),JSON.stringify(report,null,2)+'\n');
console.log(JSON.stringify(report));
