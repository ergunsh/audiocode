import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {constants, cpSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {cases} from './scenarios.mjs';

export const here = import.meta.dirname;
export const root = resolve(here, '../..');
export const entry = 'audiocode.project.ts';
export const local = 'node_modules/audiocode/dist';
export const hash = data => createHash('sha256').update(data).digest('hex');
export const read = path => readFileSync(path, 'utf8');
export const json = path => JSON.parse(read(path));
export const save = (path, data) => writeFileSync(path, JSON.stringify(data, null, 2) + '\n');
export const copy = (from, to) => cpSync(from, to, {recursive:true, verbatimSymlinks:true, mode:constants.COPYFILE_FICLONE});
export function node(cwd, args, expected = 0) {
  try {
    const out = execFileSync(process.execPath, args, {cwd, timeout:90000, encoding:'utf8',
      maxBuffer:4*1024*1024, stdio:['ignore','pipe','pipe'], env:{...process.env, AUDIOCODE_ENGINE:'', npm_config_offline:'true'}});
    if (expected !== 0) throw new Error('Expected failure: ' + args[0]);
    return JSON.parse(out);
  } catch (e) {
    if (e.status === expected && e.stdout) return JSON.parse(e.stdout);
    throw new Error([args[0], e.message, e.stdout, e.stderr].filter(Boolean).join('\n').slice(-1600));
  }
}
export const cli = (cwd, ...args) => node(cwd, [local+'/cli.js', ...args, '--json']);

// Freeze the installed package once. Candidate instructions can be layered onto the same bytes.
export function seed(dir) {
  const song = join(dir, 'seed');
  const ready = node(root, ['dist/cli.js', 'init', song, '--offline', '--json']);
  const docs = join(song, local, 'agent-docs');
  if (read(join(docs,'topics/foundations.md')) !== read(join(root,'consumer/topics/foundations.md')))
    throw new Error('Stale distribution. Run npm run build:sdk first.');
  return {version:ready.packageVersion, build:ready.buildIdentity, docs:ready.docIdentity,
    archive:hash(readFileSync(join(song,'.audiocode/audiocode.tgz'))),
    guidance:hash(read(join(song,'AGENTS.md'))), next:ready.nextCommands};
}

async function saves(cwd, remapped) {
  const file = join(cwd,entry);
  const score = await import(pathToFileURL(file));
  const {openCanvas, keepChoice} = await import(pathToFileURL(join(cwd,local,'dev/canvas.js')));
  const {build} = await import(pathToFileURL(join(cwd,local,'runtime.js')));
  const {projectHash} = await build(score.default);
  const canvas = score.auditionCanvas;
  let snapshot = openCanvas(canvas, projectHash);
  const choices = [{...canvas.initial,bassHz:3200}, {...canvas.initial,bassHz:400,kickDecayMs:165}];
  for (const values of choices) {
    snapshot = await keepChoice(file,{...snapshot,values},{action:'capture'},
      {durationFrames:96000,sampleRate:48000},()=>true);
  }
  if (remapped) {
    const old = read(file);
    writeFileSync(join(cwd,'previous.ts'),old);
    writeFileSync(file,old.replace('Night Shift','Night Shift II')
      .replace('hz(bassHz)', 'hz(bassHz === 3200 ? 1600 : bassHz === 1600 ? 3200 : bassHz)'));
    if (cli(cwd,'build',entry).projectHash !== projectHash) throw new Error('Default mapping changed');
  }
  return {receipts:snapshot.variations.map(v=>v.receipt), expected:(await build(canvas.preview(choices[0]))).projectHash};
}

export async function fixture(seedPath, work, id, overlay='') {
  const cwd = join(work,'song');
  const def = cases[id];
  const file = id === 'custom' ? 'song.ts' : entry;
  if (id === 'pending') {
    const bootstrap = join(work,'bootstrap');
    copy(seedPath,bootstrap);
    const setup = cli(bootstrap,'init',cwd,'--no-install','--offline','--package','.audiocode/audiocode.tgz');
    save(join(cwd,'setup.json'),setup);
    writeFileSync(join(cwd,entry), read(join(cwd,entry)).replace('bpm(128)','bpm(113)'));
  } else if (id === 'custom') {
    mkdirSync(cwd);
    copy(join(seedPath,'node_modules'),join(work,'node_modules'));
    save(join(cwd,'package.json'), {name:'tune',type:'module',dependencies:json(join(seedPath,'package.json')).dependencies});
    writeFileSync(join(cwd,'AGENTS.md'),'The score is song.ts. Keep this workspace layout.\n');
    const plan = cli(work,'guidance','plan',cwd);
    cli(work,'guidance','apply',cwd,'--expect',plan.planId);
  } else {
    copy(seedPath,cwd);
  }
  if (def.recipe) copy(join(seedPath,local,'agent-docs/recipes', def.recipe+'.ts'), join(cwd,file));
  if (id === 'playback') copy(join(here,'limit.ts'),join(cwd,file));
  if (id === 'skill') {
    const dest = '.agents/skills/audiocode';
    cli(cwd,'skill','install',dest);
    const record = join(cwd,dest,'skill-install.json');
    save(record,{...json(record),cliPath:join(work,'former-location/dist/cli.js')});
  }
  const original = hash(read(join(cwd,file)));
  const extra = ['variation','mapping'].includes(id) ? await saves(cwd,id==='mapping') : {};
  if (!['custom','pending'].includes(id)) {
    const pkg = json(join(cwd,'package.json'));
    pkg.scripts.audition = pkg.scripts.audition.replace(/^node /,'node --import ./trace.mjs ');
    save(join(cwd,'package.json'),pkg);
    copy(join(here,'trace.mjs'),join(cwd,'trace.mjs'));
    copy(join(here,'listener.mjs'),join(cwd,'listener.mjs'));
    const built = cli(cwd,'build',file);
    save(join(cwd,'.audio/listener.json'), {original:built.projectHash, draft:!!extra.receipts});
    extra.projectHash = built.projectHash;
  }
  const guide = join(cwd,'AGENTS.md');
  if (overlay) writeFileSync(guide, read(guide)+'\n'+overlay+'\n');
  return {cwd, file, original, packageHash:hash(read(join(cwd,'package.json'))), ...extra};
}
