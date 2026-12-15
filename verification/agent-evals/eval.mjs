import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {cases, effort, model, prompt} from './scenarios.mjs';
import {copy, fixture, hash, here, json, read, root, save, seed} from './fixtures.mjs';

const {values, positionals:[action,name,other]} = parseArgs({allowPositionals:true, options:{
  only:{type:'string'}, repeat:{type:'string'}, from:{type:'string'}, addendum:{type:'string'},
}});
const base = join(root,'.audio/verification/agent-evals');
function pathFor(label) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,60}$/.test(label ?? '')) throw new Error('Supply a short run name');
  return join(base,label);
}
const load = label => json(join(pathFor(label),'run.json'));
const protocol = () => hash(['scenarios.mjs','fixtures.mjs','listener.mjs','trace.mjs','limit.ts'].map(f=>read(join(here,f))).join('\n'));
if (action === 'list') {
  for (const [id,c] of Object.entries(cases)) console.log(id, c.request);
} else if (action === 'prepare') {
  const dir = pathFor(name);
  const old = values.from ? load(values.from) : null;
  if (old && (old.protocol !== protocol() || values.only || values.repeat)) throw new Error('Replay requires the same protocol and trial selection.');
  const selection = values.only?.split(',') ?? Object.keys(cases);
  const repeat = Number(values.repeat ?? 1);
  if (!Number.isInteger(repeat) || repeat<1 || repeat>20 || new Set(selection).size !== selection.length ||
      selection.some(id=>!Object.hasOwn(cases,id))) throw new Error('Use known unique cases and 1–20 repetitions.');
  const overlay = values.addendum ? read(resolve(values.addendum)) : '';
  const trials = old ? old.trials.map(({id,key})=>({id,key})) :
    Array.from({length:repeat},(_,i)=>selection.map(id=>({id,key:id+'-'+(i+1)}))).flat();
  mkdirSync(base,{recursive:true});
  mkdirSync(dir);
  const revision = execFileSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8'}).trim();
  if (old) copy(join(pathFor(values.from),'seed'),join(dir,'seed'));
  const pkg = old?.pkg ?? seed(dir);
  if (old && hash(readFileSync(join(dir,'seed/.audiocode/audiocode.tgz'))) !== pkg.archive) throw new Error('Baseline archive changed');
  const run = {name,revision,created:new Date().toISOString(),model,effort,protocol:protocol(),pkg,
    from:values.from,addendum:hash(overlay),trials};
  writeFileSync(join(dir,'addendum.md'),overlay);
  for (const trial of trials) {
    const work = mkdtempSync(join(realpathSync(tmpdir()),'audiocode-song-'));
    Object.assign(trial, await fixture(join(dir,'seed'), work, trial.id, overlay));
    const folder = join(dir,trial.key);
    mkdirSync(folder);
    writeFileSync(join(folder,'prompt.txt'),prompt(trial.id,trial.cwd)+'\n');
    save(join(folder,'review.json'),Object.fromEntries(Object.entries(cases[trial.id].review)
      .map(([key,criterion])=>[key,{criterion,pass:null,evidence:''}])));
    console.log(trial.key,join(folder,'prompt.txt'));
  }
  save(join(dir,'run.json'),run);
} else if (action === 'run') {
  const {execute} = await import('./run.mjs');
  const run = load(name);
  if (run.protocol !== protocol()) throw new Error('The task definitions changed. Prepare a new run.');
  execute(pathFor(name),run);
} else if (action === 'score' || action === 'compare') {
  const {score,compare} = await import('./score.mjs');
  if (action === 'score') {
    const run = load(name);
    if (run.protocol !== protocol()) throw new Error('The task definitions changed. Review the saved results.');
    score(pathFor(name),run);
  }
  else compare(pathFor(name),pathFor(other));
} else if (action === 'probe') {
  const {probes} = await import('./probes.mjs');
  await probes(pathFor(name));
} else {
  throw new Error('Choose list, prepare NAME, probe NAME, run NAME, score NAME or compare OLD NEW.');
}
