import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {scratchDirectory} from '../support/workspace.mjs';
import {json,read} from './fixtures.mjs';
import {execute} from './run.mjs';
import {adjudicate, pairMatches, transitions} from './score.mjs';
import {cases, prompt} from './scenarios.mjs';

test('replay the six reviewed pilot outcomes without a local workspace or model',()=>{
  const {before,after}=json(new URL('./pilot.json',import.meta.url));
  for (const arm of [before,after]) {
    for (const trial of arm.results) {
      // Reconstruct the historical rubric so future prompt edits do not rewrite the pilot.
      const rubric=Object.fromEntries(Object.entries(trial.review).map(([k,v])=>[k,v.criterion]));
      Object.assign(trial,adjudicate(trial.checks,trial.review,rubric));
      assert.deepEqual(trial.pending,[]);
    }
  }
  assert.notEqual(before.addendum,after.addendum);
  assert.deepEqual(transitions(before,after),[
    {key:'passage-1',before:'pass',after:'pass',change:'unchanged',resolved:[],newFailures:[]},
    {key:'variation-1',before:'fail',after:'pass',change:'fixed',resolved:['switch'],newFailures:[]},
    {key:'playback-1',before:'pass',after:'fail',change:'regressed',resolved:[],newFailures:['recovery']},
  ]);
});

test('task packets contain requests without the grading keys or addendum',()=>{
  assert.equal(Object.keys(cases).length,12);
  for (const [id,c] of Object.entries(cases)) {
    const packet=prompt(id,'/tmp/song');
    assert.ok(packet.includes(c.request));
    assert.ok(!packet.includes('New take ready'));
    for (const criterion of Object.values(c.review)) assert.ok(!packet.includes(criterion));
  }
});

test('CLI adapter uses a fresh work folder and passes the exact prompt without model calls',async()=>{
  await using scratch=await scratchDirectory(join(tmpdir(),'audiocode-agent-stub-'));
  const dir=scratch.path, cwd=join(dir,'song'), folder=join(dir,'trial');
  mkdirSync(cwd);
  mkdirSync(folder);
  const bin=join(dir,'stub');
  writeFileSync(bin,`#!/usr/bin/env node
    const fs=require('node:fs');
    const args=process.argv.slice(2);
    if(args[0]==='--version') console.log('stub');
    else {
      fs.writeFileSync('called.json',JSON.stringify({args,input:fs.readFileSync(0,'utf8')}));
      fs.writeFileSync(args[args.indexOf('--output-last-message')+1],'simulated reply');
    }
  `,{mode:0o700});
  const input=prompt('variation',cwd)+'\n';
  writeFileSync(join(folder,'prompt.txt'),input);
  const run={model:'test-model',effort:'medium',trials:[{cwd,id:'variation',key:'trial'}]};
  const previous=process.env.CODEX_BIN;
  try {
    process.env.CODEX_BIN=bin;
    execute(dir,run);
    const call=json(join(cwd,'called.json'));
    assert.equal(call.input,input);
    for (const arg of ['test-model','--ephemeral','workspace-write','model_reasoning_effort="medium"'])
      assert.ok(call.args.includes(arg));
    assert.equal(read(join(folder,'reply.md')),'simulated reply');
    assert.equal(json(join(folder,'execution.json')).status,0);
    assert.throws(()=>execute(dir,run),/already started/);
  } finally {
    if (previous===undefined) delete process.env.CODEX_BIN;
    else process.env.CODEX_BIN=previous;
  }
});

test('missing evidence cannot pass, and a successful build cannot hide a bad handoff',()=>{
  const question={switch:'Can the listener actually switch?'};
  const item={criterion:question.switch,pass:true,evidence:''};
  const grade = () => adjudicate({build:true},{switch:item},question);
  assert.equal(grade().status,'review');
  item.evidence='listener could follow the steps';
  assert.equal(grade().status,'pass');
  item.pass=false;
  assert.deepEqual(grade().failed,['switch']);
  assert.throws(()=>adjudicate({}, {},question), /rubric/);
});

function trial(status, i=0) {
  return {key:'song-'+i,id:'song',original:'abc',status,failed:status==='fail'?['handoff']:[],pending:[]};
}
function suite(...statuses) {
  return {model:'a',effort:'medium',runner:'fresh-agent',archive:'v1',protocol:'v2',grader:'v3',
    results:statuses.map(trial)};
}
test('pairs preserve regressions, improvements and unscored runs',()=>{
  const a=suite('pass','fail','fail','fail','pass','fail');
  const b=suite('fail','pass','review','blocked','pass','missing');
  const result=transitions(a,b);
  assert.deepEqual(result.map(p=>p.change),['regressed','fixed','unscored','unscored','unchanged','unscored']);
  assert.deepEqual(result[0].newFailures,['handoff']);
  assert.deepEqual(result[1].resolved,['handoff']);
  assert.deepEqual(result[2].resolved,[]);
});
test('comparison refuses drift in model, runtime, grader, selection or input',()=>{
  const a=suite('pass');
  for(const key of ['model','effort','runner','archive','protocol','grader'])
    assert.throws(()=>transitions(a,{...a,[key]:'other'}),/different/);
  assert.throws(()=>transitions(a,suite()),/trial count/);
  assert.throws(()=>transitions(a,{...a,results:[{...trial('pass'),original:'other'}]}),/Unpaired/);
});

test('two-bar grader checks the rendered audio, order, pause and relative loudness',()=>{
  const sources=[1,2].map(n=>({lufs:-18,audio:Buffer.alloc(44+192000*8),n}));
  const pair=Buffer.alloc(44+396000*6);
  pair.writeUInt32LE(48000,24);
  pair.writeUInt16LE(2,22);
  pair.writeUInt16LE(24,34);
  for (const [i,{audio,n}] of sources.entries()) {
    for(let s=0;s<192000*2;s++) {
      const value=Math.sin(s*.015*n)*.2;
      audio.writeFloatLE(value,44+s*4);
      pair.writeIntLE(Math.round(value*8388608),44+204000*6*i+s*3,3);
    }
  }
  assert.ok(pairMatches(pair,sources));
  assert.ok(!pairMatches(pair,sources.toReversed()));
  sources[0].lufs=-17;
  assert.ok(!pairMatches(pair,sources));
  sources[0].lufs=-18;
  pair[44+193000*6]=1;
  assert.ok(!pairMatches(pair,sources));
  assert.ok(!pairMatches(pair.subarray(0,20),sources));
});
