import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,readdir,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {arrange,audioClip,beats,bpm,bus,dB,hz,master,ms,project,registry,render,sample,sec,section,sine,standalone} from '../packages/sdk/src/index.js';
import {build,estimate,prepareProject} from '../packages/sdk/src/runtime.js';
import {NativeDevSession} from '../packages/sdk/src/dev/native-session.js';
import {queryMetadata} from '../packages/sdk/src/dev/metadata.js';
import {startDevServer} from '../packages/sdk/src/dev/server.js';
import {darwinHeadroom, PlaybackMemory, playbackMemory} from '../packages/sdk/src/dev/playback-memory.js';
import {AudioCodeError, delayFx, env, kick808, norm, reverb, s} from '../packages/sdk/src/index.js';

const MiB = 1024 * 1024;
const stats = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages inactive: 250510.
File-backed pages: 65536.`;

test('Darwin playback leases respect pressure, unknown counters and explicit caps', () => {
  const free = 120 * MiB;
  const pool = new PlaybackMemory(16384 * MiB, 0);
  const available = darwinHeadroom(free, '1\n', stats);
  assert.equal(pool.reserve(undefined, available).bytes, 128 * MiB);
  assert.equal(pool.reserve(60 * MiB, available).bytes, 60 * MiB);
  for (const pressure of ['2', '4', 'unknown']) assert.equal(darwinHeadroom(free, pressure, stats), free);
  assert.equal(darwinHeadroom(free, '1', ''), free);
  assert.equal(darwinHeadroom(free, '1', stats.replace('250510', '100')), free);
});

test('a replacement rechecks headroom without borrowing other listeners’ reservations or exceeding the cap', () => {
  const pool = new PlaybackMemory(2048 * MiB, 0);
  const listener = pool.reserve(80 * MiB, 60 * MiB);
  assert.equal(listener.bytes, 30 * MiB);
  const other = pool.reserve(64 * MiB, 512 * MiB);
  assert.equal(listener.refresh(40 * MiB), 30 * MiB);
  assert.equal(listener.refresh(100 * MiB), 50 * MiB);
  assert.equal(listener.refresh(512 * MiB), 64 * MiB);
  other.release();
  assert.equal(listener.refresh(512 * MiB), 80 * MiB);
  assert.equal(pool.reserve(undefined, 512 * MiB).bytes, Math.floor(176 * MiB / 3));
  listener.release();
  assert.equal(listener.refresh(512 * MiB), 0);
});

test('a nine-minute arrangement with automated reverb decay opens and plays', async t => {
  const root = await mkdtemp(join(tmpdir(), 'audiocode-long-room-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  const pulse = s(kick808()).pattern('x ~').cycle(beats(4)).id('pulse');
  const arrangement = arrange(section('piece', {length:beats(232 * 4), layers:[pulse]}));
  const room = reverb({
    size:norm(.8), damping:norm(.62), mix:norm(.25),
    decay:env.curve([
      {at:ms(0), value:ms(3150)}, {at:ms(517647), value:ms(8500)},
    ], {scope:'project'}),
  });
  const {prepared} = await prepareProject(project({tempo:bpm(102), arrangement,
    master:master({input:bus({id:'main', input:arrangement, chain:[room]})}),
    executionContext:{projectRoot:root}}));
  const live = await NativeDevSession.open(prepared, 48000);
  try {
    assert.ok(live.opened.durationFrames > 9 * 60 * 48000);
    const first = await live.advanceFrames(0, 3600);
    assert.ok(first.bytes.subarray(44).some(byte => byte !== 0));
  } finally { await live.close(); }
});

test('a live timeline above 64 MiB can open and migrate only when the listener budget fits', async t => {
  const root = await mkdtemp(join(tmpdir(), 'audiocode-large-live-plan-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  // Keep the reservation deterministic even on a busy test host. The score
  // expands a compact pattern into thousands of scheduled events in Rust.
  const pool = new PlaybackMemory(16384 * MiB, 0);
  t.mock.method(playbackMemory, 'reserve', (limit?:number) => pool.reserve(limit, 2048 * MiB));
  const prepare = async (pitch:number) => {
    const part = s(kick808({tune:hz(pitch)})).pattern('x*32').cycle(beats(4)).id('kick');
    const arrangement = arrange(section('loop', {length:beats(800), layers:[part]}));
    return prepareProject(project({tempo:bpm(120), arrangement,
      master:master({input:bus({id:'main', input:arrangement})}), executionContext:{projectRoot:root}}));
  };
  const {prepared:base, provenancePath} = await prepare(47), {prepared:edit} = await prepare(55);
  // The notes reader projects the same repetitions without copying DSP bindings.
  const page = await queryMetadata('notes', base, provenancePath, 48000,
    {sourceId:'kick', startFrame:0, endFrame:48000, offset:0, limit:64},
    new AbortController().signal) as {notes:unknown[]};
  assert.equal(page.notes.length, 16);
  const open = (mib:number) => NativeDevSession.open(base, 48000, 'interactive', undefined, mib * MiB);
  await assert.rejects(open(64), (error:unknown) => {
    assert.ok(error instanceof AudioCodeError);
    assert.equal(error.code, 'RESOURCE_LIMIT');
    assert.partialDeepStrictEqual(error.details, {reason:'session-state-limit', limitBytes:64*MiB});
    return true;
  });
  for (const mib of [128, 256]) {
    const live = await open(mib);
    try {
      assert.ok(live.opened.preparationBytesBound > 64 * MiB);
      assert.ok(live.opened.reservedResourceBytes <= mib * MiB);
      const first = await live.advanceFrames(0, 3600);
      assert.ok(first.bytes.subarray(44).some(byte => byte !== 0));
      await live.prepareRevision(edit, 1);
      const deadline = Date.now() + 5000;
      let status = await live.candidateStatus(1);
      while (status.state === 'preparing' && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 5));
        status = await live.candidateStatus(1);
      }
      if (mib === 128) {
        assert.partialDeepStrictEqual(status, {state:'failed', error:{code:'RESOURCE_LIMIT',
          details:{reason:'session-state-limit', activeBytes:live.opened.reservedResourceBytes, limitBytes:mib*MiB}}});
        assert.equal(live.opened.projectHash, base.projectHash);
      } else {
        assert.equal(status.state, 'ready', JSON.stringify(status));
        assert.ok(status.candidate.preparationBytesBound > 64 * MiB);
        assert.ok(status.candidate.reservedResourceBytes <= mib * MiB);
        assert.equal((await live.applyRevision(1)).applicationFrame, 3600);
        assert.equal(live.opened.projectHash, edit.projectHash);
      }
      assert.equal((await live.advanceFrames(3600, 8400)).cursorFrame, 8400);
    } finally { await live.close(); }
  }
});

test('live edits can prepare beside a playing revision larger than half the free-page lease', async () => {
  const root = await mkdtemp(join(tmpdir(), 'audiocode-live-edits-'));
  const pool = new PlaybackMemory(16384 * MiB, 0);
  const lease = pool.reserve(undefined, darwinHeadroom(120 * MiB, '1', stats));
  try {
    const prepare = async (pitch: number) => {
      const part = s(kick808({tune: hz(pitch)})).pattern('x*16').id('kick');
      const arrangement = arrange(section('loop', {length: beats(4), layers: [part]}));
      const chain = [0, 1].map(i => delayFx({time: ms(45000), feedback: norm(.2), mix: norm(.1), maxTail: ms(30000)}).id(`echo-${i}`));
      return (await prepareProject(project({tempo: bpm(120), arrangement,
        master: master({input: bus({id: 'main', input: arrangement, chain})}),
        executionContext: {projectRoot: root}}))).prepared;
    };
    const base = await prepare(45), middle = await prepare(50), latest = await prepare(55);
    const live = await NativeDevSession.open(base, 48000, 'interactive', undefined, lease.bytes);
    try {
      assert.ok(live.reservedResourceBytes > 30 * MiB);
      await live.advanceFrames(0, 3600);
      await live.prepareRevision(middle, 1);
      await live.prepareRevision(latest, 2);
      await assert.rejects(live.candidateStatus(1), {code: 'STALE_REVISION'});
      let cursor = 3600;
      for (const [generation, target] of [[2, latest], [3, base]] as const) {
        if (generation === 3) await live.prepareRevision(target, generation);
        const deadline = Date.now() + 5000;
        let status = await live.candidateStatus(generation);
        while (status.state === 'preparing' && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 5));
          status = await live.candidateStatus(generation);
        }
        assert.equal(status.state, 'ready', JSON.stringify(status));
        assert.equal((await live.applyRevision(generation)).applicationFrame, cursor);
        assert.equal(live.opened.projectHash, target.projectHash);
        const packet = await live.advanceFrames(cursor, cursor + 3600);
        assert.ok(packet.bytes.subarray(44).some(byte => byte !== 0));
        cursor += 3600;
      }
    } finally { await live.close(); }
  } finally { lease.release(); await rm(root, {recursive: true, force: true}); }
});

test('one live reservation can serially replace successive revisions and preserve mix, seek and PCM', async t => {
  const root = await mkdtemp(join(tmpdir(), 'audiocode-serial-edits-'));
  const projectPath = join(root, 'song.ts');
  const sdk = new URL('../packages/sdk/src/index.js', import.meta.url).href;
  const save = (pitch: number) => writeFile(projectPath, `
    import {arrange,beats,bpm,bus,delayFx,hz,kick808,master,ms,norm,project,s,section} from ${JSON.stringify(sdk)};
    const part = s(kick808({tune:hz(${pitch})})).pattern('x*16').id('part');
    const arrangement = arrange(section('loop', {length:beats(8),layers:[part]}));
    const chain = [delayFx({time:ms(45000),feedback:norm(.2),mix:norm(.1),maxTail:ms(30000)})];
    export default project({tempo:bpm(120),arrangement,master:master({input:bus({id:'main',input:arrangement,chain})})});
  `);
  await save(45);
  const budget = 32 * MiB;
  const reservations = t.mock.method(playbackMemory, 'reserve');
  const server = await startDevServer({projectPath, open:false, playbackBudgetBytes:budget});
  t.after(async () => { await server.close(); await rm(root,{recursive:true,force:true}); });
  const headers = {Origin:server.url, 'Content-Type':'application/json', Cookie:''};
  const auth = await fetch(server.url + '/api/bootstrap', {method:'POST', headers,
    body:JSON.stringify({capability:new URL(server.browserUrl).hash.slice(11)})});
  headers.Cookie = auth.headers.get('set-cookie')!.split(';')[0]!;
  const call = async (path:string, body?:object):Promise<any> => {
    const response = await fetch(server.url + path, {headers,
      ...(body && {method:'POST', body:JSON.stringify({clientId:'listener', ...body})})});
    return response.json();
  };
  const until = async (read:()=>Promise<any>, ready:(value:any)=>boolean) => {
    const deadline = Date.now() + 10000;
    for (;;) {
      const value = await read();
      if (ready(value)) return value;
      assert(Date.now() < deadline, JSON.stringify(value));
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  const state = async () => (await call('/api/state')).state;
  const audio = (revision:string, applyGeneration?:number) => call('/api/excerpts', {
    revision, startSeconds:.5, playbackMode:'interactive', playbackProfile:'interactive-audition-v3',
    ...(applyGeneration && {applyGeneration, applicationFrame:24000}),
  });
  const initial = await state();
  const adjustments = [{kind:'bus',id:'main',trimDb:-3,mute:false,solo:false}];
  const mix = await call('/api/mix', {action:'apply', revision:initial.revision, projectHash:initial.projectHash,
    expectedGeneration:0, adjustments});
  assert.equal(mix.ok,true,JSON.stringify(mix));
  const first = await audio(initial.revision);
  assert.equal(reservations.mock.callCount(),1);
  const releases = t.mock.method(reservations.mock.calls[0]!.result!, 'release');
  let prior = first;
  for (const pitch of [55, 60, 45]) {
    await save(pitch);
    const next = await until(state, s => s.buildStatus === 'ready' && s.revision !== prior.revision);
    const candidate = (action:string) => call('/api/candidate', {revision:next.revision, action});
    await candidate('prepare');
    const reply = await until(() => candidate('status'), r => r.status?.state !== 'preparing');
    assert.equal(reply.status.state,'reinitialize',JSON.stringify(reply));
    // Permission to retire is scoped to the exact candidate. A stale
    // request must leave the old owner usable.
    assert.equal((await audio(next.revision,reply.generation+1)).error.code,'STALE_REVISION');
    assert.equal((await audio(prior.revision)).excerpt.contentHash,prior.excerpt.contentHash);
    const applied = await audio(next.revision,reply.generation);
    assert.equal(applied.ok,true,JSON.stringify(applied));
    const receipt = applied.revisionApplication;
    assert.equal(receipt.session.projectHash,next.projectHash);
    assert.equal(receipt.applicationFrame,24000);
    assert.equal(receipt.session.takeId,applied.excerpt.takeId);
    assert.equal(receipt.initialization.warmupFrames,12000);
    assert.deepEqual(receipt.session.mixState.adjustments,adjustments);
    assert(receipt.session.reservedResourceBytes > budget/2 && receipt.session.reservedResourceBytes <= budget);
    assert.deepEqual((await candidate('status')).status.application,receipt);
    assert.notEqual(applied.excerpt.contentHash,prior.excerpt.contentHash);
    assert.equal(applied.excerpt.backend,'native-session');
    prior = applied;
  }
  assert.equal(prior.excerpt.contentHash,first.excerpt.contentHash);
  assert.equal(reservations.mock.callCount(),1);
  assert.equal(releases.mock.callCount(),0);
  assert.equal((await call('/api/release',{})).ok,true);
  await until(async()=>releases.mock.callCount(), count=>count>0);
  assert.equal(releases.mock.callCount(),1);
});

test('native preparation verifies independent assets with unchanged geometry, cache accounting and PCM',async()=>{
 const root=await mkdtemp(join(tmpdir(),'audiocode-native-prepare-'));
 try{
  for(const [name,frequency]of [['a',220],['b',440]]as const){
   const wave=await render(standalone(sine(hz(frequency)).gain(dB(-20)),{duration:sec(1),executionContext:{projectRoot:join(root,'source-'+name)}}),'master',{sampleRate:48000,tail:'truncate'});
   await registry(root).import(wave.path,{as:name});
  }
  const a=audioClip(sample('a'),{start:beats(0),duration:beats(2)}).id('a'),b=audioClip(sample('b'),{start:beats(0),duration:beats(2)}).id('b');
  const arrangement=arrange(section('pair',{length:beats(2),layers:[a,b]}));
  const song=project({tempo:bpm(120),arrangement,master:master({input:bus({id:'main',input:arrangement})}),executionContext:{projectRoot:root}});
  const first=await prepareProject(song),second=await prepareProject(song);
  assert.deepEqual(first,second);assert.deepEqual(first.build,await build(song));
  assert.equal(first.plan.sourceDurationFrames,48000);assert.equal(first.plan.sourceDurationSeconds,1);assert.equal(first.plan.targetLatencyFrames,0);
  const cold=await estimate(song,'master',{sampleRate:48000,tail:'truncate'});
  assert.equal(cold.cacheHits,0);assert.equal(cold.cacheMisses,3);assert.deepEqual(await estimate(song,'master',{sampleRate:48000,tail:'truncate'}),cold);
  // Corrupt both independent sources before any decoded cache is published.
  const assetRoot=join(root,'.audio/assets'),files=(await readdir(assetRoot)).filter(name=>name.endsWith('.wav'));assert.equal(files.length,2);
  const originals=await Promise.all(files.map(name=>readFile(join(assetRoot,name))));
  for(const name of files)await writeFile(join(assetRoot,name),'invalid source');
  await assert.rejects(prepareProject(song),{code:'UNSUPPORTED_ASSET_FORMAT'});
  await assert.rejects(estimate(song,'master',{sampleRate:48000,tail:'truncate'}),{code:'UNSUPPORTED_ASSET_FORMAT'});
  for(let index=0;index<files.length;index++)await writeFile(join(assetRoot,files[index]!),originals[index]!);
  const ordinary=await render(song,'master',{sampleRate:48000,tail:'truncate'}),expected=await readFile(ordinary.path);
  const native=await NativeDevSession.open(first.prepared,48000);
  try{
   let cursor=0;const chunks:Buffer[]=[];
   while(cursor<48000){const end=Math.min(48000,cursor+(cursor===0?native.opened.firstAdvanceFrames:native.opened.maxAdvanceFrames)),audio=await native.advanceFrames(cursor,end);chunks.push(audio.bytes.subarray(44));cursor=end;}
   assert.deepEqual(Buffer.concat(chunks),expected.subarray(44));
  }finally{await native.close();}
 }finally{await rm(root,{recursive:true,force:true});}
});

test('Interactive frozen clips retain native PCM without publishing ordinary materializations',async()=>{
 const root=await mkdtemp(join(tmpdir(),'audiocode-native-frozen-'));
 try{
  const clip=audioClip(sine(hz(313)).gain(dB(-20)).freeze({duration:ms(500)}),{start:beats(0),duration:beats(1)}).id('frozen');
  const arrangement=arrange(section('frozen',{length:beats(2),layers:[clip]}));
  for(const sampleRate of [44100,48000,96000]as const){
   const projectRoot=join(root,String(sampleRate));
   const song=project({tempo:bpm(120),arrangement,master:master({input:bus({id:'main',input:arrangement})}),executionContext:{projectRoot}});
   const {prepared}=await prepareProject(song);
   const cached=()=>readdir(join(projectRoot,'.audio/cache'),{recursive:true}).catch((error:NodeJS.ErrnoException)=>{if(error.code==='ENOENT')return [];throw error;});
   const before=await cached(),native=await NativeDevSession.open(prepared,sampleRate,'interactive');
   const chunks:Buffer[]=[];
   try{
    let cursor=0;
    while(cursor<sampleRate){const end=Math.min(sampleRate,cursor+(cursor===0?native.opened.firstAdvanceFrames:native.opened.maxAdvanceFrames));const audio=await native.advanceFrames(cursor,end);chunks.push(audio.bytes.subarray(44));cursor=end;}
    assert(native.opened.preparedPcmBytes>0);
   }finally{await native.close();}
   assert.deepEqual(await cached(),before,'Interactive preparation and playback leave the ordinary cache untouched');
   const ordinary=await render(song,'master',{sampleRate,tail:'truncate'});
   assert.deepEqual(Buffer.concat(chunks),(await readFile(ordinary.path)).subarray(44));
   assert((await cached()).some(path=>path.includes('materializations')),'ordinary export retains materialization publication');
  }
 }finally{await rm(root,{recursive:true,force:true});}
});
