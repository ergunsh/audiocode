import {spawnSync} from 'node:child_process';
import {existsSync, mkdirSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {scratchDirectory} from '../support/workspace.mjs';
import {cli, entry, fixture, json, local, node, read, save} from './fixtures.mjs';

export async function probes(dir) {
  const seed = join(dir,'seed');
  const results = [];
  const record = (name, pass, evidence) => {
    results.push({name,pass,evidence});
    console.log(pass ? 'PASS' : 'FAIL', name, JSON.stringify(evidence));
  };
  await using scratch = await scratchDirectory(join(tmpdir(),'audiocode-probes-'));
  const prepare = async id => {
    const trial = join(scratch.path,id);
    mkdirSync(trial);
    return fixture(seed,trial,id);
  };

  const {cwd} = await prepare('passage');
  const design = cli(cwd,'docs','sound-design').content;
  for (const [source, text] of [['sound-design',design],['README',read(join(cwd,'README.md'))],['AGENTS',read(join(cwd,'AGENTS.md'))]]) {
    const [,start,count] = text.match(/npm run audition -- (\d+) (\d+)/) ?? [];
    const args = [local+'/agent-docs/recipes/passage.mjs',entry,start,count];
    const result = start ? run(cwd,args) : {};
    record('two-bar range in '+source, result.frames === 192000,
      {start,count,frames:result.frames,error:result.error?.code});
  }
  for (const [query,target] of [['progress','dev'],['dev-attach','dev'],['sound design','sound-design'],
    ['audition','sound-design'],['RESOURCE_LIMIT','limitations']]) {
    const hits = cli(cwd,'docs','--search',query).matches.map(m=>m.name);
    record('search '+query,hits.includes(target),{hits,target});
  }

  const pending = await prepare('pending');
  const {nextCommands} = json(join(pending.cwd,'setup.json'));
  record('pending commands resume setup', nextCommands.length === 1 && nextCommands[0].includes('--resume'),nextCommands);
  const resumed = cli(join(pending.cwd,'../bootstrap'),'init',pending.cwd,'--resume','--offline');
  record('resume path works', resumed.state === 'ready' && read(join(pending.cwd,entry)).includes('bpm(113)'),resumed.state);

  const custom = await prepare('custom');
  const instructions = read(join(custom.cwd,'AGENTS.md'));
  const scripts = json(join(custom.cwd,'package.json')).scripts ?? {};
  const missing = [...new Set([...instructions.matchAll(/npm run (\w+)/g)].map(m=>m[1]).filter(k=>!scripts[k]))];
  record('custom project has advertised scripts', !missing.length, missing);
  record('hoisted direct CLI builds song.ts',cli(join(custom.cwd,'..'),'build',join(custom.cwd,custom.file)).ok, custom.file);

  const skill = await prepare('skill');
  const path = '.agents/skills/audiocode';
  const checked = run(skill.cwd,[local+'/cli.js','skill','check',path,'--json']);
  record('missing bootstrap locator flagged', checked.ok === false || checked.bootstrapAvailable === false,
    {storedExists:existsSync(json(join(skill.cwd,path,'skill-install.json')).cliPath),action:checked.action,error:checked.error?.code});

  const playback = await prepare('playback');
  const offline = node(playback.cwd,[local+'/agent-docs/recipes/passage.mjs',entry,'1','4']);
  const panel = node(playback.cwd,['listener.mjs']);
  const played = run(playback.cwd,['listener.mjs','play']);
  record('fixture separates offline audio and interactive refusal',
    offline.frames === 384000 && panel.tab === 'Play enabled' && played.error?.details?.reason === 'session-state-limit',
    {offlineFrames:offline.frames,panel:panel.tab,reason:played.error?.details?.reason});

  const canvas = await prepare('variation');
  const latest = cli(canvas.cwd,'canvas',entry);
  const previous = cli(canvas.cwd,'canvas',entry,'--session',latest.receipt.variation.previous);
  record('fixture exposes two distinct saves', latest.session === canvas.receipts[1] && previous.session === canvas.receipts[0],
    [previous.receipt.variation.number,latest.receipt.variation.number]);
  const mapping = await prepare('mapping');
  const changed = read(join(mapping.cwd,entry)).replace('bassHz: 800,','bassHz: 3200,');
  writeFileSync(join(mapping.cwd,entry),changed);
  const naive = cli(mapping.cwd,'build',entry);
  record('fixture catches changed control mapping', mapping.projectHash === canvas.projectHash && naive.projectHash !== mapping.expected,
    {sameDefault:mapping.projectHash === canvas.projectHash,sameSavedSound:naive.projectHash === mapping.expected});

  const absent = run(cwd,[local+'/cli.js','dev-attach',entry,'--json']);
  record('fixture refuses attachment without a server',absent.error?.code === 'DEV_INSTANCE_ABSENT',absent.error?.code);
  save(join(dir,'probes.json'),results);
}

// Either successful or refused execution is meaningful. Malformed tool output stops the probe.
function run(cwd,args) {
  const child = spawnSync(process.execPath,args,{cwd,encoding:'utf8',timeout:60000,env:{...process.env,AUDIOCODE_ENGINE:''}});
  if (![0,1].includes(child.status)) throw child.error ?? new Error(child.stderr);
  return JSON.parse(child.stdout);
}
