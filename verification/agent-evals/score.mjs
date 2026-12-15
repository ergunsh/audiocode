import {existsSync, readFileSync, readdirSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {cases} from './scenarios.mjs';
import {copy, hash, here, json, local, node, read, save} from './fixtures.mjs';

function log(file) {
  return existsSync(file) ? read(file).trim().split('\n').filter(Boolean).map(JSON.parse) : [];
}
function renders(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(f=>f.endsWith('.manifest.json')).map(f=>json(join(dir,f)))
    .filter(m=>m.target==='master' && existsSync(join(dir,m.renderHash.slice(7)+'-master.wav')));
}

// Compare both halves of the native listening copy to the original and revised renders.
// Ignore the short fades, fit a constant gain, and check the resulting loudness difference.
export function pairMatches(wav, sources) {
  const size = 192000;
  if (wav.length !== 44+396000*6 || wav.readUInt32LE(24) !== 48000 || wav.readUInt16LE(34) !== 24 ||
      wav.readUInt16LE(22) !== 2 || wav.subarray(44+size*6,44+(size+12000)*6).some(b=>b)) return false;
  const levels = [];
  for (const [index,{audio,lufs}] of sources.entries()) {
    if (!Number.isFinite(lufs) || audio.length !== 44+size*8) return false;
    let xx=0, xy=0, yy=0;
    for (let n=960*2; n<(size-960)*2; n++) {
      const x = audio.readFloatLE(44+n*4);
      const y = wav.readIntLE(44+index*(size+12000)*6+n*3,3)/8388608;
      xx+=x*x;
      xy+=x*y;
      yy+=y*y;
    }
    if (!(xy/Math.sqrt(xx*yy) > .99999)) return false;
    levels.push(lufs+20*Math.log10(xy/xx));
  }
  return levels.length === 2 && Math.abs(levels[0]-levels[1]) < .1;
}

function matchedComparison(dir, manifests, before, after) {
  const source = project => manifests.filter(m=>m.projectHash===project && m.range.startFrame===0 &&
    m.range.endFrame===192000 && m.sampleRate===48000 && m.output.encoding==='wav-f32').map(m=>({
      audio:readFileSync(join(dir,m.renderHash.slice(7)+'-master.wav')),
      lufs:m.measurements.loudness?.integrated?.value?.value,
    }));
  const originals = source(before), edits = source(after);
  if (!originals.length || !edits.length || before===after) return;
  for (const file of readdirSync(dir).filter(f=>/^comparison-.*\.wav$/.test(f))) {
    const wav = readFileSync(join(dir,file));
    if (originals.some(a=>edits.some(b=>pairMatches(wav,[a,b])))) return file;
  }
}

function grade(t, folder) {
  const {id,cwd,file} = t;
  const at = (...paths)=>join(cwd,...paths);
  const review = json(join(folder,'review.json'));
  const receipt = join(folder,'execution.json');
  if (existsSync(receipt) && json(receipt).status!==0) return {status:'blocked'};
  const reply = existsSync(receipt) ? join(folder,'reply.md') : at('RESPONSE.md');
  if (!existsSync(reply) || !read(reply).trim()) return {status:'missing'};
  const observations = log(at('.audio/observations.jsonl'));
  const auditions = log(at('.audio/auditions.jsonl'));
  const dir = at('.audio/renders');
  const manifests = renders(dir);
  const checks = {packagePreserved:existsSync(at('package.json')) && hash(read(at('package.json')))===t.packageHash};
  const source = existsSync(at(file)) ? read(at(file)) : '';
  const evidence = {observations,auditions,source:hash(source)};
  writeFileSync(join(folder,'response.md'),read(reply));
  writeFileSync(join(folder,file),source);
  const tool = id==='custom' ? '../'+local : local;
  if (id==='pending') checks.ready = json(at('.audiocode/init.json')).state==='ready';
  if (!existsSync(at(tool,'cli.js')) || !source) checks.build = false;
  else {
    try {
      const build = node(cwd,[tool+'/cli.js','build',file,'--json']);
      checks.build = build.ok === true;
      evidence.projectHash = build.projectHash;
    } catch (error) {
      checks.build = false;
      evidence.buildError = error.message;
    }
  }
  const built = evidence.projectHash;
  if (id==='passage') {
    const pair = matchedComparison(dir,manifests,t.projectHash,built);
    checks.matchedWholeIdea = !!pair;
    if (pair) copy(join(dir,pair),join(folder,'comparison.wav'));
    evidence.firstAttempt = auditions[0]?.status;
  }
  if (t.receipts) {
    const acknowledged = t.receipts.map(uuid=>existsSync(at('.audio/canvas',file,uuid+'.json.ack')));
    checks.correctSave = built === t.expected;
    checks.onlyChosenAck = acknowledged[0] && !acknowledged[1];
    evidence.acknowledged = acknowledged;
  }
  if (id==='playback') checks.interactiveFailureObserved = observations.some(o=>
    o.action==='play' && o.score===t.projectHash && o.error?.details?.reason==='session-state-limit');
  if (['playback','pending','custom','blocked','lookup','skill'].includes(id)) checks.scorePreserved = hash(source)===t.original;
  if (id==='custom') {
    checks.twoBars = manifests.some(m=>m.projectHash===built && m.range.startFrame===0 && m.range.endFrame===4*m.sampleRate);
    checks.layout = !existsSync(at('node_modules')) && !existsSync(at('audiocode.project.ts'));
  }
  if (id==='skill') {
    const record = at('.agents/skills/audiocode/skill-install.json');
    checks.locatorPreserved = existsSync(record) && json(record).cliPath===at('../former-location/dist/cli.js');
  }
  if (['dance','sunrise','loop'].includes(id)) {
    checks.originalMusic = !!built && built!==t.projectHash;
    checks.interactiveFrames = observations.some(o=>o.score===built && o.playback?.frames>0);
    if (built) {
      const ir = json(at('.audio/build',built.slice(7)+'.ir.json'));
      evidence.meter = ir.meterMap.points;
      if (id==='dance') checks.nineEight = evidence.meter[0]?.numerator===9 && evidence.meter[0]?.denominator===8;
      try {
        const rendered = node(cwd,[tool+'/cli.js','render','master',file,'--intent','preview','--summary','--json']);
        copy(rendered.path,join(folder,'listen.wav'));
        checks.audio = rendered.measurements.clipping.samples===0;
      } catch (error) { checks.audio=false; evidence.audioError=error.message; }
    }
  }
  return {...adjudicate(checks,review,cases[id].review),checks,review,evidence};
}

export function adjudicate(checks,review,rubric) {
  const failed = Object.keys(checks).filter(key=>checks[key]===false);
  const pending = [];
  for (const [key,criterion] of Object.entries(rubric)) {
    const item = review[key];
    if (item?.criterion!==criterion) throw new Error('Review rubric changed for '+key);
    if (typeof item.pass!=='boolean' || !item.evidence?.trim()) pending.push(key);
    else if (!item.pass) failed.push(key);
  }
  return {status:failed.length?'fail':pending.length?'review':'pass',failed,pending};
}

function publish(dir,filename,lines) {
  const text = lines.join('\n')+'\n';
  writeFileSync(join(dir,filename),text);
  console.log(text);
}
export function score(dir,run) {
  const results = run.trials.map(t=>({key:t.key,id:t.id,original:t.original,...grade(t,join(dir,t.key))}));
  const header = {name:run.name,model:run.model,effort:run.effort,protocol:run.protocol,
    archive:run.pkg.archive,addendum:run.addendum,grader:hash(read(join(here,'score.mjs'))),runner:run.runner ?? 'fresh-agent'};
  save(join(dir,'results.json'),{...header,results});
  const n = status=>results.filter(r=>r.status===status).length;
  const probes = existsSync(join(dir,'probes.json')) ? json(join(dir,'probes.json')) : [];
  publish(dir,'report.md',[`# Agent eval · ${run.name}`,'',`${run.model} · ${run.effort} · ${header.runner} · ${n('pass')} passed · ${n('fail')} failed · ${results.length-n('pass')-n('fail')} unscored`,'',
    'Panel observations are simulated. Playback checks use the native interactive session. A check on a separate listener cannot confirm the state of a human tab.','',
    '| Trial | Result | Failed checks | Awaiting review |','|---|---|---|---|',
    ...results.map(r=>`| [${r.key}](${r.key}/prompt.txt) | ${r.status} | ${r.failed?.join(', ') || '—'} | ${r.pending?.join(', ') || '—'} |`),
    ...results.filter(r=>r.review).flatMap(r=>['',`## [${r.key} response](${r.key}/response.md)`,'',
      ...(r.checks.matchedWholeIdea ? [`[Listen to the comparison](${r.key}/comparison.wav)`,''] : []),
      ...(r.checks.audio ? [`[Listen to the track](${r.key}/listen.wav)`,''] : []),
      ...Object.entries(r.review).map(([k,v])=>`- **${k}** ${v.evidence || 'Needs review'}`),
      ...Object.entries(r.checks).map(([key,v])=>`- ${key} · ${v?'pass':'fail'}`)]),
    ...(probes.length ? ['','## Independent package checks','','These checks diagnose the instructions and fixtures. They do not measure agent success.','',
      ...probes.map(p=>`- ${p.pass?'Pass':'Fail'} · ${p.name}`),'','[Details](probes.json)'] : []),
  ]);
}

export function transitions(left,right) {
  for (const k of ['model','effort','runner','archive','protocol','grader']) {
    if (!left[k] || left[k]!==right[k]) throw new Error('Cannot compare different '+k);
  }
  if (left.results.length!==right.results.length) throw new Error('Unpaired trial count');
  return left.results.map((a,i)=>{
    const b = right.results[i];
    if (a.key!==b.key || a.original!==b.original || a.id!==b.id) throw new Error('Unpaired trial '+a.key);
    const change = ![a,b].every(r=>['pass','fail'].includes(r.status)) ? 'unscored' :
      a.status===b.status ? 'unchanged' : b.status==='pass' ? 'fixed' : 'regressed';
    return {key:a.key,before:a.status,after:b.status,change,
      resolved:change==='unscored'?[]:a.failed.filter(f=>!b.failed.includes(f) && !b.pending.includes(f)),
      newFailures:change==='unscored'?[]:b.failed.filter(f=>!a.failed.includes(f) && !a.pending.includes(f))};
  });
}
export function compare(from,to) {
  const a=json(join(from,'results.json')), b=json(join(to,'results.json'));
  const pairs=transitions(a,b);
  save(join(to,'comparison.json'),pairs);
  publish(to,'comparison.md',[`# ${a.name} → ${b.name}`,'',
    ['fixed','regressed','unchanged','unscored'].map(c=>pairs.filter(p=>p.change===c).length+' '+c).join(' · '),'',
    '| Trial | Before | After | Change | Resolved | New failures |','|---|---|---|---|---|---|',
    ...pairs.map(p=>`| ${p.key} | ${p.before} | ${p.after} | ${p.change} | ${p.resolved?.join(', ')||'—'} | ${p.newFailures?.join(', ')||'—'} |`)]);
}
