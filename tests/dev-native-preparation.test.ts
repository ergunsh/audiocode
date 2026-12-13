import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,readdir,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {arrange,audioClip,beats,bpm,bus,dB,hz,master,ms,project,registry,render,sample,sec,section,sine,standalone} from '../packages/sdk/src/index.js';
import {build,estimate,prepareProject} from '../packages/sdk/src/runtime.js';
import {NativeDevSession} from '../packages/sdk/src/dev/native-session.js';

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
  const native=await NativeDevSession.open(first.prepared,48000,'exact');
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
