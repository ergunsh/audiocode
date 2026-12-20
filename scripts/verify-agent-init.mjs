import { packagedEnginePath } from "../dist/native-engine.js";
import { tmpdir } from "node:os";
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { realpath, cp, mkdir, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { scratchDirectory } from '../verification/support/workspace.mjs';
import { join, resolve } from 'node:path';
import { decodeWav as decodeFloatWav, verifyBasicMeasurements } from './production-quality-oracles.mjs';
const exec=promisify(execFile), repository=resolve('.');
await using sandbox=await scratchDirectory(join(tmpdir(),'audiocode-init-acceptance-'));
const root=sandbox.path;
const reportRoot=resolve('.audio/verification/agent-experience'); await mkdir(reportRoot,{recursive:true});
const report={suite:'agent-init',root,pass:false,cases:[]};
const env={...process.env,npm_config_cache:join(root,'cache')}; delete env.AUDIOCODE_ENGINE;
async function run(cmd,args,cwd=root,expected=0,extra={}) {
 let result;
 try { result=await exec(cmd,args,{cwd,env:{...env,...extra},timeout:180000,maxBuffer:16*1024*1024}); assert.equal(expected,0,`expected refusal: ${args}`); }
 catch(error) { if(expected===0||error.code!==expected) throw error; result=error; }
 return result.stdout;
}
function decodeWav(bytes) {
 assert.equal(bytes.toString('ascii',0,4),'RIFF'); assert.equal(bytes.readUInt32LE(4)+8,bytes.length); assert.equal(bytes.toString('ascii',8,12),'WAVE');
 let format,data;
 for(let offset=12;offset+8<=bytes.length;) {
  const size=bytes.readUInt32LE(offset+4); assert(offset+8+size<=bytes.length);
  const name=bytes.toString('ascii',offset,offset+4),chunk=bytes.subarray(offset+8,offset+8+size);
  if(name==='fmt ') format=chunk; if(name==='data'){assert.equal(data,undefined);data=chunk;}
  offset+=8+size+(size&1);
 }
 assert(format&&data);assert.equal(format.readUInt16LE(0),1);assert.equal(format.readUInt16LE(14),24);
 const channels=format.readUInt16LE(2),rate=format.readUInt32LE(4);assert.equal(channels,2);assert.equal(format.readUInt16LE(12),6);assert.equal(data.length%6,0);
 const frames=data.length/6,pcm=Array.from({length:channels},(_,c)=>Float64Array.from({length:frames},(_,f)=>data.readIntLE((f*channels+c)*3,3)/8388608));
 assert(pcm.every(c=>c.every(Number.isFinite)));return {rate,frames,pcm,data};
}
const mark=name=>report.cases.push(name);
try {
 const archivePath = process.argv[2] ?? join(root, JSON.parse(await run('npm',['pack','--json','--ignore-scripts','--pack-destination',root],repository))[0].filename);
 const bootstrap=join(root,'bootstrap'); await mkdir(bootstrap); await writeFile(join(bootstrap,'package.json'),'{"private":true,"type":"module"}\n');
 await run('npm',['install','--offline','--ignore-scripts','--no-audit','--no-fund',archivePath],bootstrap);
 // The shipped toolchain must initialize from the archive with an empty cache.
 const installed=join(bootstrap,'node_modules/audiocode'),cli=join(bootstrap,'node_modules/.bin/audiocode');
 const call=async(args,expected=0,extra={})=>JSON.parse(await run(process.execPath,[cli,...args],root,expected,extra));
 const target=join(root,'My müzik');
 const init=await call(['init',target,'--package',archivePath,'--no-install','--json']);
 assert.equal(init.firstPreview,undefined);
 assert.equal(init.state,'pending-install'); assert.equal(init.createdPaths.length,8); assert.equal(init.commandDirectory,target);
 const instructions=await readFile(join(target,'AGENTS.md'),'utf8');
 const composing=(await readFile(join(repository,'consumer/composing.md'),'utf8')).trim();
 assert(instructions.length<=6000, `AGENTS.md exceeds the character budget: ${instructions.length}`);
 assert.match(composing,/composer, performer, sound designer and producer[\s\S]*Listen critically/);
 assert(instructions.includes('## Installed AudioCode guidance\n\n'+composing+'\n\n'));
 assert.match(instructions,/no-install audiocode docs/);
 assert.match(instructions,/audiocode docs sound-design --json/); assert.match(await readFile(join(target,'audiocode.project.ts'),'utf8'),/stock placeholders/);
 assert.match(instructions,/--reference[\s\S]*--inspect/);
 assert.match(instructions,/docs foundations --json[\s\S]*auditionCanvas[\s\S]*Save variation[\s\S]*canvas <file> --json/);
 assert.match(instructions.replace(/\s+/g,' '),/one musical question.*two or three.*combine them.*knobs.*waveform.*envelope.*Retire unrelated controls/);
 assert.equal(await stat(join(target,'.git')).catch(()=>null),null);
 assert.equal(await stat(join(target,'node_modules')).catch(()=>null),null);
 mark('new-unicode-space-path-no-install-json-no-stdin-no-git');
 const original=await readFile(join(target,'audiocode.project.ts'),'utf8');
 await writeFile(join(target,'audiocode.project.ts'),original+'\n// Preserve this authored comment during recovery.\n');
 const ready=await call(['init',target,'--resume','--offline','--yes','--json']); assert.equal(ready.state,'ready');
 assert.match(await readFile(join(target,'audiocode.project.ts'),'utf8'),/Preserve this authored comment/);
 const {recipe,steps}=ready.firstPreview;
 assert.equal(ready.templateVersion,13);
 const config=JSON.parse(await readFile(join(target,'tsconfig.json'),'utf8'));
 assert.equal(config.compilerOptions.skipLibCheck,true);
 assert.equal(config.compilerOptions.strict,true);
 assert.equal(recipe,'node_modules/audiocode/dist/agent-docs/recipes/sketch.ts');
 assert.match(await readFile(join(ready.commandDirectory,recipe),'utf8'),/export const songTitle/);
 assert.equal(steps.length,5);
 assert.match(steps[0],/original 2–4 bar sketch.*songTitle.*Preserve existing music/);
 assert.match(steps[1],/visible preview.*--check.*type check and native build/);
 assert.match(steps[2],/audiocode dev audiocode\.project\.ts --check --reuse --json --no-open.*visible: true.*npm run dev -- --check.*system browser/);
 assert.match(steps[3],/enabled Play.*loop/);
 assert.match(steps[4],/same tab.*without waiting.*audition.*arrange/);
 const managed=await readFile(join(target,'AGENTS.md'),'utf8');
 assert(managed.includes(steps.map((step,i)=>`${i+1}. ${step}`).join('\n')));
 assert.match(steps[4],/audiocode progress before you audition/);
 assert.match(steps[4],/For a new track, design .*loop before .*arrangement/);
 assert.match(managed.replace(/\s+/g,' '),/docs sound-design --json.*synthesis.*sampled layers.*same bars.*samples stock/);
 assert.match(managed,/audiocode progress "[^"]+"[\s\S]*export const takeNote[\s\S]*audiocode progress --done/);
 assert(managed.indexOf(steps[4])<managed.indexOf('npm run audition'));
 assert.equal(await stat(join(target,'.audio/dev-instance')).catch(()=>null),null);
 mark('ready-first-preview-ordered-before-audition-preserves-source-no-server');
 const projectCli=join(target,'node_modules/audiocode/dist/cli.js');
 const readme=await readFile(join(target,'README.md'),'utf8');
 assert.doesNotMatch(readme,/\bRust\b|wasm32|\bDSP\b|defineEffect/i);
 assert.doesNotMatch(managed,/\bRust\b|wasm32|defineEffect|Glasshouse|Double Take/i);
 assert.match(managed.replace(/\s+/g,' '),/built-in effects.*custom DSP.*audiocode docs dsp --json/);
 assert.match(managed.replace(/\s+/g,' '),/custom gesture.*audiocode docs panels --json/);
 assert(managed.indexOf(steps[4])<managed.indexOf('docs dsp --json'));
 const dsp=JSON.parse(await run(process.execPath,[projectCli,'docs','dsp','--json'],target));
 assert.equal(dsp.experimental,true);
 assert.match(dsp.content,/wasm32-unknown-unknown/);
 const panels=JSON.parse(await run(process.execPath,[projectCli,'docs','panels','--json'],target));
 assert.equal(panels.experimental,true);
 assert.match(panels.content,/audiocode\.watch/);
 mark('starter-links-advanced-guides-after-first-preview-without-toolchain-setup');
 report.project=target; report.identities={build:ready.buildIdentity,docs:ready.docIdentity};
 for(const script of ['check','build','docs']) await run('npm',['run',script],target);
 const audio=JSON.parse(await run('npm',['run','--silent','export'],target));
 const render=async(extra={})=>JSON.parse(await run(process.execPath,[projectCli,'render','master','audiocode.project.ts','--intent','export','--encoding','wav-pcm24','--json'],target,0,extra));
 const decoded=decodeWav(await readFile(audio.path));
 assert.equal(decoded.frames,362400); verifyBasicMeasurements(decoded,audio.measurements); assert.equal(audio.measurements.clipping.samples,0);
 assert(decoded.pcm.some(c=>c.some(x=>Math.abs(x)>1e-5)));
 const warm=await render();
 assert.equal(warm.cached,true);
 for(const field of ['renderHash','nativePcmHash','encodedFileHash','manifestPath']) assert.equal(warm[field],audio[field]);
 mark('generated-export-matches-derived-final-quality');
 // Compare the same two bars across a source edit. A pure gain change should
 // disappear in the listening copy, while the actual project stays quieter.
 const audition = async (args, expected = 0) => JSON.parse(await run('npm',
  ['run', '--silent', 'audition', '--', ...args], target, expected));
 const take = await audition(['2', '2']);
 assert.equal(take.frames, 180000);
 assert.equal(take.compare, 'npm run audition -- 2 2 ' + take.renderHash);
 const missing = await audition(['2', '2', 'sha256:' + '0'.repeat(64)], 1);
 assert.match(missing.error.message, /previous take/i);
 assert.equal((await audition(['0', '2'], 1)).error.code, 'INVALID_AUDITION');
 assert.equal((await audition(['1', '2', take.renderHash], 1)).error.code, 'INVALID_AUDITION');
 assert.equal((await audition(['2', '2', take.renderHash], 1)).error.code, 'INVALID_AUDITION');
 await writeFile(join(target,'audiocode.project.ts'),original.replace('gain: dB(-6)','gain: dB(-15)'));
 const revision = await audition(['2', '2', take.renderHash]);
 assert.deepEqual(await audition(['2', '2', take.renderHash]), revision);
 assert(Math.abs(revision.lufs - take.lufs + 9) < .001);
 const originalPair = await readFile(revision.comparison.wav);
 // A valid but different WAV at the saved location must fail even when
 // its length, channel layout and sample rate still match.
 const originalTake = await readFile(take.wav);
 const editedTake = await readFile(revision.wav);
 await writeFile(take.wav, editedTake);
 try {
  const mismatch = await audition(['2', '2', take.renderHash], 1);
  assert.equal(mismatch.error.code, 'INVALID_AUDITION');
  assert.match(mismatch.error.message, /does not match/);
 } finally { await writeFile(take.wav, originalTake); }
 // Restore a damaged public artifact from the verified native cache.
 await writeFile(revision.wav, originalTake);
 assert.deepEqual(await audition(['2', '2', take.renderHash]), revision);
 assert.deepEqual(await readFile(revision.wav), editedTake);
 const pair = decodeWav(originalPair);
 assert.equal(pair.frames, 2 * take.frames + 12000);
 assert.equal(revision.comparison.secondAt, 4);
 for (const channel of pair.pcm) {
  const second = take.frames + 12000;
  assert(channel.slice(0, take.frames).some(x => Math.abs(x) > .01));
  assert(channel.slice(take.frames, second).every(x => x === 0));
  assert(channel.slice(0, take.frames).every((x, i) => Math.abs(x - channel[second + i]) <= 2 / 8388608));
 }
 // The first cue must really be the requested section, not another two bars.
 const dry = decodeFloatWav(await readFile(take.wav));
 assert.equal(dry.frames, take.frames);
 for (const [c, samples] of dry.pcm.entries()) {
  assert(samples.every((x, i) => Math.abs(x - decoded.pcm[c][90000 + i]) < 2e-7));
 }
 assert.equal(await stat(join(target, '.audio/manifest.lock')).catch(() => null), null);
 // A different file at the destination must survive even a valid repeat.
 await writeFile(revision.comparison.wav, 'preserve');
 assert.equal((await audition(['2', '2', take.renderHash], 1)).error.code, 'EEXIST');
 assert.equal(await readFile(revision.comparison.wav, 'utf8'), 'preserve');
 await writeFile(revision.comparison.wav, originalPair);
 mark('bar-audition-native-level-matched-pair-across-source-edit');
 // The second bar of the full 24-bit export starts at 1.875 seconds. The
 // current score is still 9 dB quieter. Only the listening copies should match.
 const reference = ['--reference', audio.path, '--at', '1.875'];
 const sourceBytes = await readFile(audio.path);
 const inspected = await audition(['2', '2', ...reference, '--bus', 'main', '--band', '20-120']);
 const { inspection, comparison } = inspected;
 assert.deepEqual(comparison.first, { reference: audio.path, atSeconds: 1.875 });
 assert(Math.abs(comparison.firstLufs - take.lufs) < .001);
 assert.deepEqual(inspected.balance, revision.balance);
 assert((await readFile(inspected.wav)).equals(await readFile(revision.wav)));
 assert((await readFile(audio.path)).equals(sourceBytes));
 assert.equal(await stat(join(target, '.audio/manifest.lock')).catch(() => null), null);
 assert.equal(take.inspection, undefined);
 assert.equal(take.balance.stereoCorrelation, 1);
 assert.equal(take.balance.sideToMidDb, null);
 assert.equal(Object.keys(comparison.matchedDeltaDb).length, 10);
 for (const delta of [revision.comparison.matchedDeltaDb, comparison.matchedDeltaDb,
                      comparison.matchedLowPass120HzDeltaDb]) {
  assert(Object.values(delta).every(x => Number.isFinite(x) && Math.abs(x) < .01));
 }
 const heard = decodeWav(await readFile(comparison.wav));
 assert.equal(heard.frames, pair.frames);
 for (const [c, samples] of heard.pcm.entries()) {
  assert(samples.every((x, i) => Math.abs(x - pair.pcm[c][i]) < 2e-6));
 }
 assert(inspection.buses.includes('main'));
 assert(inspection.lowPass120Hz.loudDbFS > inspection.lowPass120Hz.quietDbFS);
 const { contributions } = inspection;
 assert.equal(contributions.status, 'ok');
 assert.deepEqual(contributions.bandHz, [20, 120]);
 assert.deepEqual(contributions.value.map(x => x.node).sort(), ['drums', 'low', 'tops']);
 assert(contributions.value.find(x => x.node === 'drums').energyShare.value > .9);
 const detail = JSON.parse(await readFile(inspection.report, 'utf8'));
 assert.equal(detail.renderHash, inspected.renderHash);
 const bass = detail.taps.find(t => t.address.id === 'bass-part');
 assert.deepEqual(bass.address, { kind: 'playable-input', id: 'bass-part', inputIndex: 0, summingPoint: 'low' });
 for (const rms of [detail.lowPass120HzRms, bass.rms]) {
  assert.deepEqual([rms.start.value, rms.window.value, rms.hop.value, rms.values.length], [0, 50, 10, 371]);
  assert(rms.values.some(x => x > 0));
 }
 const other = await audition(['2', '2', '--reference', audio.path]);
 const difference = other.balance.bandsDbFS['500-1000'] - other.comparison.firstBalance.bandsDbFS['500-1000'];
 assert(difference < 0 && other.comparison.matchedDeltaDb['500-1000'] > 1);
 assert(Math.abs(other.comparison.matchedDeltaDb['500-1000'] - (difference + other.comparison.firstLufs - other.lufs)) < .001);
 const referenceTake = await audition(['2', '2', '--reference', take.wav]);
 assert.deepEqual(await readFile(referenceTake.comparison.wav), originalPair);
 assert.deepEqual(referenceTake.comparison.firstBalance, take.balance);
 assert.equal(referenceTake.comparison.firstLufs, take.lufs);
 for (const args of [['--at', '5'], [take.renderHash, ...reference], [...reference, '--at', '0'],
                    ['--reference', audio.path, '--at', '5'], ['--bus', 'absent'],
                    ['--band', '20-120'], ['--bus', 'main', '--band', '120-20']]) {
  assert.equal((await audition(['2', '2', ...args], 1)).error.code, 'INVALID_AUDITION');
 }
 mark('reference-offset-matched-band-deltas-and-native-bus-inspection');
 await writeFile(join(target,'audiocode.project.ts'),original.replace('gain: dB(-3)','gain: dB(-12)'));
 assert.notEqual((await render()).nativePcmHash,audio.nativePcmHash);
 await writeFile(join(target,'audiocode.project.ts'),original);
 report.audio={path:audio.path,frames:decoded.frames,renderHash:audio.renderHash,nativePcmHash:audio.nativePcmHash,encodedFileHash:audio.encodedFileHash};
 mark('offline-resume-preserves-source-typecheck-build-export-docs-native-wav-repeat-edit');
 const cache=async(args=[],expected=0)=>JSON.parse(await run(process.execPath,[projectCli,'cache',...args,'--json'],target,expected));
 const before=await cache();
 assert(before.renderBytes>0);
 assert.equal((await cache(['--dry-run'],1)).error.code,'INVALID_COMMAND');
 const plan=await cache(['clean','--dry-run']);
 assert.equal(plan.removedBytes,0);
 assert.equal(plan.selectedBytes,before.bytesBefore);
 assert.deepEqual(await cache(),before);
 const cleaned=await cache(['clean']);
 assert.equal(cleaned.removedBytes,plan.selectedBytes);
 assert.equal((await cache()).bytesBefore,0);
 assert.deepEqual(await readFile(audio.path),sourceBytes);
 assert.deepEqual(await readFile(revision.comparison.wav),originalPair);
 assert.equal(await readFile(join(target,'audiocode.project.ts'),'utf8'),original);
 const uncached=await render({AUDIOCODE_RENDER_CACHE_MIB:'0'});
 assert.equal((await cache()).renderBytes,0);
 const cold=await render(),restored=await render();
 assert(!uncached.cached&&!cold.cached&&restored.cached);
 for(const result of [uncached,cold,restored]) for(const key of ['nativePcmHash','encodedFileHash','renderHash']) assert.equal(result[key],audio[key]);
 mark('cache-inspect-dry-run-clean-keeps-exports-and-sources-disabled-cold-warm-parity');
 assert.equal((await call(['init',target],1)).error.code,'INIT_COLLISION');
 const agents=await readFile(join(target,'AGENTS.md'),'utf8'); await writeFile(join(target,'AGENTS.md'),agents+'\nUser instructions.\n');
 assert.equal((await call(['init',target],1)).error.code,'INIT_COLLISION'); assert.match(await readFile(join(target,'AGENTS.md'),'utf8'),/User instructions/);
 const existing=join(root,'existing'); await mkdir(existing); await writeFile(join(existing,'AGENTS.md'),'Keep me.');
 assert.equal((await call(['init',existing],1)).error.code,'INIT_COLLISION'); assert.equal(await readFile(join(existing,'AGENTS.md'),'utf8'),'Keep me.');
 const empty=join(root,'empty'); await mkdir(empty);
 const fresh=await call(['init',empty,'--offline','--package',archivePath]);
 assert.equal(fresh.state,'ready');
 assert.deepEqual(fresh.firstPreview,ready.firstPreview);
 const sharedCache=join(root,'shared-cache-project');assert.equal((await call(['init',sharedCache,'--offline','--package',archivePath])).state,'ready');assert((await stat(join(sharedCache,'.audio/npm-cache'))).isDirectory());
 mark('repeated-init-authored-and-agents-collisions-preserved-empty-folder-isolated-offline-cache');
 const link=join(root,'linked'); await symlink(target,link); assert.equal((await call(['init',join(link,'nested'),'--no-install'],1)).error.code,'INIT_PATH');
 const dangling=join(root,'dangling'); await symlink(join(root,'absent'),dangling); assert.equal((await call(['init',dangling,'--no-install'],1)).error.code,'INIT_PATH');
 await symlink(join(root,'outside'),join(empty,'.audio-link'));
 await rename(join(empty,'package-lock.json'),join(empty,'lock.saved')); await symlink(join(empty,'lock.saved'),join(empty,'package-lock.json'));
 assert.equal((await call(['init',empty,'--resume'],1)).error.code,'INIT_CONFLICT');
 await rm(join(empty,'package-lock.json')); await rename(join(empty,'lock.saved'),join(empty,'package-lock.json'));
 mark('ancestor-and-dangling-symlinks-and-resume-lockfile-containment');
 const native=packagedEnginePath(installed); await rename(native,native+'.saved');
 try { assert.equal((await call(['init',join(root,'missing-native'),'--no-install'],1)).error.code,'INIT_PREREQUISITE'); }
 finally { await rename(native+'.saved',native); }
 mark('missing-native-prerequisite-before-writing');
 assert.equal((await call(['init',join(root,'missing-npm'),'--no-install'],1,{PATH:join(root,'absent-bin')})).error.code,'INIT_PREREQUISITE');
 assert.equal(await stat(join(root,'missing-npm')).catch(()=>null),null);
 const statePath=join(empty,'.audiocode/init.json'),stateBytes=await readFile(statePath);
 await writeFile(statePath,'null');assert.equal((await call(['init',empty,'--resume'],1)).error.code,'INIT_CONFLICT');await writeFile(statePath,stateBytes);
 const pkgPath=join(empty,'package.json'),pkgBytes=await readFile(pkgPath);
 await writeFile(pkgPath,'null');assert.equal((await call(['init',empty,'--resume'],1)).error.code,'INIT_CONFLICT');await writeFile(pkgPath,pkgBytes);
 const badArchive=join(empty,'.audiocode/audiocode.tgz'),archiveBytes=await readFile(badArchive);
 await writeFile(badArchive,'changed');assert.equal((await call(['init',empty,'--resume'],1)).error.code,'INIT_CONFLICT');await writeFile(badArchive,archiveBytes);
 mark('missing-npm-and-corrupt-metadata-package-archive-refusals');
 const pending=join(root,'failed-check');
 await call(['init',pending,'--no-install','--package',archivePath]);
 const pendingSource=join(pending,'audiocode.project.ts'),validSource=await readFile(pendingSource,'utf8');
 await writeFile(pendingSource,validSource+'\nconst broken: number = "wrong";\n');
 const failure=await call(['init',pending,'--resume','--offline'],1);assert.equal(failure.error.code,'INIT_SETUP_FAILED');
 assert.equal(failure.error.details.recovery.action,'resume');
 assert.equal(JSON.parse(await readFile(join(pending,'.audiocode/init.json'),'utf8')).state,'pending-install');
 await writeFile(pendingSource,validSource);
 assert.equal((await call(['init',pending,'--resume','--offline'])).state,'ready');mark('source-failure-preserved-pending-state-and-retry');
 // Delay only the install subprocess. SIGTERM tests real CLI cancellation/cleanup, not a mocked result.
 const fakeBin=join(root,'delayed-bin'); await mkdir(fakeBin);
 const actualNpm=(await run('which',['npm'])).trim();
 await writeFile(join(fakeBin,'npm'),`#!/usr/bin/env node\nconst {spawnSync}=require('node:child_process');\nif(['install','ci'].includes(process.argv[2])) { require('node:fs').writeFileSync(${JSON.stringify(join(root,'install-started'))},'yes'); setInterval(()=>{},1000); } else {const p=spawnSync(${JSON.stringify(actualNpm)},process.argv.slice(2),{stdio:'inherit'});process.exit(p.status??1);}\n`,{mode:0o755});
 const cancelled=join(root,'cancelled'); await call(['init',cancelled,'--package',archivePath,'--no-install']);
 const child=spawn(process.execPath,[cli,'init',cancelled,'--resume','--offline','--json'],{cwd:root,env:{...env,PATH:`${fakeBin}:${env.PATH}`},stdio:['ignore','pipe','pipe']});
 let output='';child.stdout.on('data',x=>output+=x); let stderr='';child.stderr.on('data',x=>stderr+=x);
 const exit=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',code=>resolve(code));});
 const deadline=Date.now()+15000; while(!await stat(join(root,'install-started')).catch(()=>null)){assert(Date.now()<deadline,'cancel fixture did not enter install');await new Promise(r=>setTimeout(r,50));}
 child.kill('SIGTERM'); assert.equal(await exit,1,stderr); assert.equal(JSON.parse(output).error.code,'INIT_CANCELLED');
 assert.equal(await stat(join(cancelled,'.audiocode/init.lock')).catch(()=>null),null);
 assert.equal((await call(['init',cancelled,'--resume','--offline'])).state,'ready'); mark('sigterm-cancellation-lock-cleanup-and-explicit-resume');
 await writeFile(join(cancelled,'.audiocode/init.lock'),String(process.pid));
 assert.equal((await call(['init',cancelled,'--resume'],1)).error.code,'INIT_BUSY'); await rm(join(cancelled,'.audiocode/init.lock'));
 await writeFile(join(cancelled,'.audiocode/init.lock'),'2147483647');
 assert.equal((await call(['init',cancelled,'--resume','--offline'])).state,'ready'); mark('live-setup-lock-refusal-and-dead-owner-recovery');
 assert.equal((await call(['init',join(root,'flags'),'--unknown','x'],1)).error.code,'INVALID_COMMAND');
 // Run against this invocation's actual project before publishing the receipt.
 if (process.argv[3] === '--skills') {
   const result = await run(process.execPath, ['scripts/verify-agent-skills.mjs',target], repository);
   process.stdout.write(result);
 }
 // Publish just the starter used by the browser job. Neither the
 // collision fixtures nor the npm install cache belongs in the receipt.
 await using stage=await scratchDirectory(join(reportRoot,'stage-'));
 const starter=join(reportRoot,'starter'), marker='AudioCode agent-init fixture v1\n';
 const next=join(stage.path,'next');
 await mkdir(next);
 await writeFile(join(next,'.generated'),marker);
 await cp(target,join(next,'My müzik'),{recursive:true,verbatimSymlinks:true,
   filter:path=>!['cache','npm-cache'].some(name=>path===join(target,'.audio',name))});
 if(await stat(starter).catch(error=>{if(error.code!=='ENOENT')throw error;})){
   assert.equal(await realpath(starter),starter);
   assert.equal(await readFile(join(starter,'.generated'),'utf8'),marker);
   await rename(starter,join(stage.path,'previous'));
 }
 await rename(next,starter);
 report.root=starter;
 report.project=join(starter,'My müzik');
 report.audio.path=audio.path.replace(target,report.project);
 report.pass=true;
} catch(error){report.error={message:error.message,stack:error.stack,stdout:error.stdout,stderr:error.stderr};process.exitCode=1;}
await writeFile(join(reportRoot,`init-${Date.now()}.json`),JSON.stringify(report,null,2)+'\n');
await writeFile(join(reportRoot,'init.json'),JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report));
