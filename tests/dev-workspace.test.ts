import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,mkdir,writeFile,symlink,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {discoverWorkspace,isProjectCandidate,resolveWorkspaceEntry} from '../packages/sdk/src/dev/workspace.js';

test('candidate syntax excludes helpers, comments, strings and factories without executing modules',()=>{
  for(const source of ['export function create() {}','export default function create() {}','export default () => project();','const make=()=>project(); export default make;','// export default project;','const text="export default project;";'])assert.equal(isProjectCandidate('x.ts',source),false,source);
  for(const source of ['export default project;','export default project({});','export {default} from "./song.ts";','export {song as default};','export default project; const broken = ;'])assert.equal(isProjectCandidate('x.ts',source),true,source);
});
test('workspace inventory preserves relative versions and broken candidates, excludes outputs and links, and contains IDs',async()=>{
  const root=await mkdtemp(join(tmpdir(),'audiocode-workspace-'));
  try{
    for(const folder of ['a','b','node_modules','.audio','renders'])await mkdir(join(root,folder));
    for(const path of ['a/project.ts','b/project.ts','node_modules/hidden.ts','.audio/hidden.ts','renders/hidden.ts'])await writeFile(join(root,path),'throw Error("must not execute"); export default project;');
    await writeFile(join(root,'helper.ts'),'export const helper=1;');await writeFile(join(root,'broken.ts'),'export default project; const broken=;');
    await symlink(join(root,'a'),join(root,'linked'));await symlink(root,join(root,'a','cycle'));
    const catalog=await discoverWorkspace(root);
    assert.deepEqual(catalog.entries.map(row=>row.path),['a/project.ts','b/project.ts','broken.ts']);
    assert.equal(catalog.selected,null);assert.equal(catalog.scannedFiles,4);
    assert.equal(new Set(catalog.entries.map(row=>row.id)).size,3);
    const first=catalog.entries[0]!;assert.equal(await resolveWorkspaceEntry(catalog,first.id),join(catalog.root,'a/project.ts'));
    await assert.rejects(resolveWorkspaceEntry(catalog,'../outside'),{code:'UNKNOWN_PROJECT'});
    await rm(join(root,'a/project.ts'));await symlink(join(root,'b/project.ts'),join(catalog.root,'a/project.ts'));
    await assert.rejects(resolveWorkspaceEntry(catalog,first.id),{code:'INVALID_PROJECT_PATH'});
    const explicit=await discoverWorkspace(join(root,'b/project.ts'));assert.equal(explicit.entries[0]!.id,explicit.selected);
  }finally{await rm(root,{recursive:true,force:true});}
});
test('empty workspace and candidate overflow are explicit results',async()=>{
  const root=await mkdtemp(join(tmpdir(),'audiocode-workspace-bounds-'));
  try{
    assert.deepEqual((await discoverWorkspace(root)).entries,[]);
    await Promise.all(Array.from({length:513},(_,i)=>writeFile(join(root,`${i}.ts`),'export default project;')));
    await assert.rejects(discoverWorkspace(root),{code:'RESOURCE_LIMIT'});
  }finally{await rm(root,{recursive:true,force:true});}
});

test('the public examples are all discoverable without evaluating their music',async()=>{
  const {readdir}=await import('node:fs/promises');
  const standalone=(await readdir('examples')).filter(path=>path.endsWith('.ts'));
  const expected=[...standalone,'double-take/song.ts','glasshouse/song.ts','keys-and-drums/song.ts'].sort();
  const catalog=await discoverWorkspace('examples');
  assert.equal(expected.length,32);
  assert.deepEqual(catalog.entries.map(row=>row.path),expected);
  // Two panel helpers and two compiled processors are scanned alongside the scores.
  assert.equal(catalog.scannedFiles,expected.length+4);
  await assert.rejects(discoverWorkspace('examples/glasshouse/glass.dsp.ts'),{code:'INVALID_PROJECT_EXPORT'});
});

async function workspaceFixture() {
  const {pathToFileURL}=await import('node:url');
  const {resolve}=await import('node:path');
  const {startWorkspaceServer}=await import('../packages/sdk/src/dev/workspace-server.js');
  const root=await mkdtemp(join(tmpdir(),'audiocode-workspace-native-'));
  const sdk=new URL('../packages/sdk/src/index.js',import.meta.url).href;
  const source=(frequency:number)=>`import {standalone,sine,hz,dB,sec} from ${JSON.stringify(sdk)}; export default standalone(sine(hz(${frequency})).gain(dB(-12)).id('tone'),{duration:sec(1)});`;
  await writeFile(join(root,'a.ts'),source(220));await writeFile(join(root,'b.ts'),source(440));
  await writeFile(join(root,'broken.ts'),'export default project; const bad=;');
  await writeFile(join(root,'missing.ts'),`import {standalone,sample} from ${JSON.stringify(sdk)};export default standalone(sample('unavailable/sample'),{executionContext:{projectRoot:${JSON.stringify(root)}}});`);
  await writeFile(join(root,'slow.ts'),`await new Promise(r=>setTimeout(r,1000));${source(330)}`);
  const server=await startWorkspaceServer({path:root,open:false});
  const capability=new URL(server.browserUrl).hash.slice('#bootstrap='.length);
  const auth=await fetch(server.url+'/api/bootstrap',{method:'POST',headers:{Origin:server.url,'Content-Type':'application/json'},body:JSON.stringify({capability})});
  const headers={Origin:server.url,Cookie:auth.headers.get('set-cookie')!.split(';')[0]!,'Content-Type':'application/json'};
  const get=async(path:string):Promise<{status:number}&Record<string,any>>=>{const response=await fetch(server.url+path,{headers});return {status:response.status,...await response.json() as Record<string,any>};};
  const post=async(path:string,body:unknown):Promise<{status:number}&Record<string,any>>=>{const response=await fetch(server.url+path,{headers,method:'POST',body:JSON.stringify(body)});return {status:response.status,...await response.json() as Record<string,any>};};
  const state=async(id:string)=>(await get('/api/workspace?listener='+id)).workspace;
  const wait=async(id:string,status:string)=>{const end=Date.now()+8000;while(Date.now()<end){const value=await state(id);if(value.status===status)return value;await new Promise(r=>setTimeout(r,30));}throw Error('workspace did not reach '+status+': '+JSON.stringify(await state(id)));};
  return {root,server,get,post,state,wait,bytes:async(path:string)=>{const response=await fetch(server.url+path,{headers});assert.equal(response.status,200);return Buffer.from(await response.arrayBuffer());},close:async()=>{await server.close();await rm(root,{recursive:true,force:true});}};
}
test('workspace listener selections render independent native PCM and reject replaced mounts and stale intents',async()=>{
  const f=await workspaceFixture(),a='listener_a_0123456789',b='listener_b_0123456789';
  try{
    const initial=await f.state(a);assert.equal(initial.status,'empty');assert.equal(initial.evaluations.active,0);
    const id=(name:string)=>initial.entries.find((row:any)=>row.path===name).id;
    await f.post('/api/workspace/select',{listener:a,project:id('a.ts'),intent:1});
    await f.post('/api/workspace/select',{listener:b,project:id('b.ts'),intent:1});
    const [one,two]=await Promise.all([f.wait(a,'ready'),f.wait(b,'ready')]);
    const oneState=(await f.get(one.basePath+'/api/state')).state,twoState=(await f.get(two.basePath+'/api/state')).state;
    assert.notEqual(oneState.projectHash,twoState.projectHash);assert.notEqual(one.basePath,two.basePath);
    const render=async(base:string)=>{
      const value=await f.post(base+'/api/excerpts',{clientId:'ignored-client',revision:'revision-1',transportEpoch:1,startSeconds:0,playbackMode:'interactive',playbackProfile:'interactive-audition-v3'});
      assert.equal(value.status,200,JSON.stringify(value));
      const bytes=await f.bytes(base+value.excerpt.url);
      assert.equal(bytes.toString('ascii',0,4),'RIFF');
      assert(bytes.subarray(44).some(value=>value!==0));
      return {excerpt:value.excerpt,bytes};
    };
    const [x,y]=await Promise.all([render(one.basePath),render(two.basePath)]);
    assert.notEqual(x.excerpt.takeId,y.excerpt.takeId);assert.equal(x.excerpt.sampleRate,48000);
    assert(!x.bytes.equals(y.bytes),'independent authored tones produce different native PCM');
    await f.post('/api/workspace/select',{listener:a,project:id('b.ts'),intent:3});
    assert.equal((await f.post('/api/workspace/select',{listener:a,project:id('a.ts'),intent:2})).status,409);
    assert.equal((await f.get(one.basePath+'/api/state')).status,409);
    const next=await f.wait(a,'ready');assert.equal(next.selected,id('b.ts'));
    assert.equal((await f.state(b)).basePath,two.basePath);
    assert((await f.state(a)).evaluations.highWater<=2);
  }finally{await f.close();}
});
test('slow evaluation is cancellable, broken selections recover, and catalog watches addition/removal',async()=>{
  const f=await workspaceFixture(),id='listener_c_0123456789';
  try{
    const initial=await f.state(id),entry=(name:string)=>initial.entries.find((row:any)=>row.path===name).id;
    await f.post('/api/workspace/select',{listener:id,project:entry('slow.ts'),intent:1});
    await f.post('/api/workspace/select',{listener:id,project:entry('broken.ts'),intent:2});
    const failed=await f.wait(id,'error');assert.equal(failed.selected,entry('broken.ts'));assert(failed.error.message);
    await f.post('/api/workspace/select',{listener:id,project:entry('a.ts'),intent:3});await f.wait(id,'ready');
    await writeFile(join(f.root,'new.ts'),'export default unknownProject;');
    await rm(join(f.root,'a.ts'));
    const removed=await f.wait(id,'error');assert.equal(removed.error.code,'PROJECT_NOT_FOUND');
    assert(removed.entries.some((row:any)=>row.path==='new.ts'));
    assert(!removed.entries.some((row:any)=>row.path==='a.ts'));assert.equal(removed.selected,null);
    await new Promise(resolve=>setTimeout(resolve,1100));assert.equal((await f.state(id)).generation,removed.generation,'repeated scans do not keep invalidating the removed selection');
    assert.equal((await f.post('/api/workspace/select',{listener:id,project:entry('b.ts'),intent:removed.generation+1})).status,202);assert.equal((await f.wait(id,'ready')).selected,entry('b.ts'));
    assert.equal((await f.post('/api/workspace/select',{listener:id,project:'../outside.ts',intent:4})).error.code,'UNKNOWN_PROJECT');
  }finally{await f.close();}
});

test('page ownership rejects late old-page teardown and old-page selection after refresh',async()=>{
  const f=await workspaceFixture(),listener='refresh_listener_012345',first='first_page_owner_012345',second='second_page_owner_012345';
  try{
    const one=(await f.post('/api/workspace/claim',{listener,owner:first})).workspace;
    const project=one.entries.find((row:any)=>row.path==='a.ts').id;
    await f.post('/api/workspace/select',{listener,owner:first,project,intent:one.generation+1});
    const old=await f.wait(listener,'ready');
    const two=(await f.post('/api/workspace/claim',{listener,owner:second})).workspace;
    assert.equal(two.selected,project);
    await f.post('/api/workspace/select',{listener,owner:second,project,intent:two.generation+1});
    const current=await f.wait(listener,'ready');
    assert.equal((await f.post('/api/workspace/release',{listener,owner:first})).stale,true);
    assert.equal((await f.state(listener)).basePath,current.basePath);
    assert.notEqual(current.basePath,old.basePath);
    assert.equal((await f.post('/api/workspace/select',{listener,owner:first,project,intent:99})).error.code,'STALE_OWNER');
    assert.equal((await f.get(old.basePath+'/api/state')).status,409);
  }finally{await f.close();}
});

test('public CLI opens omitted-directory and explicit-file workspaces without evaluating every candidate',async()=>{
  const {spawn}=await import('node:child_process');const {resolve}=await import('node:path');
  const root=await mkdtemp(join(tmpdir(),'audiocode-workspace-cli-'));
  await writeFile(join(root,'broken.ts'),'export default unavailable;');
  const cli=resolve('dist/cli.js');
  try{for(const path of [undefined,root,join(root,'broken.ts')]){
    const child=spawn(process.execPath,[cli,'dev',...(path?[path]:[]),'--no-open','--json'],{cwd:root,stdio:'pipe'});
    const exit=new Promise<void>(done=>child.once('exit',()=>done()));
    try{
      const startup=await new Promise<{url:string}>((ok,fail)=>{let text='';const timer=setTimeout(()=>fail(Error('CLI startup timed out')),5000);child.stdout.on('data',bytes=>{text+=bytes;try{const value=JSON.parse(text);clearTimeout(timer);value.ok?ok(value):fail(Error(JSON.stringify(value)));}catch{}});child.once('error',fail);});
      const url=new URL(startup.url),capability=new URLSearchParams(url.hash.slice(1)).get('bootstrap');
      const response=await fetch(url.origin+'/api/bootstrap',{method:'POST',headers:{Origin:url.origin,'Content-Type':'application/json'},body:JSON.stringify({capability})});
      const catalog=await fetch(url.origin+'/api/workspace?listener=cli_test_listener_012345',{headers:{Origin:url.origin,Cookie:response.headers.get('set-cookie')!.split(';')[0]!}});
      const body=await catalog.json() as any;assert.equal(body.workspace.entries.length,1);assert.equal(body.workspace.evaluations.active,0);
      assert.equal(body.workspace.selected===null,path!==join(root,'broken.ts'));
    }finally{child.kill('SIGTERM');await exit;}
  }}finally{await rm(root,{recursive:true,force:true});}
});


test('missing assets remain visible and retry recovers after source repair',async()=>{
  const f=await workspaceFixture(),listener='missing_asset_listener_01';
  try{
    const initial=await f.state(listener),entry=initial.entries.find((row:any)=>row.path==='missing.ts');
    await f.post('/api/workspace/select',{listener,project:entry.id,intent:1});
    const failed=await f.wait(listener,'error');assert(failed.error.code);assert.match(failed.error.message,/asset|sample|registry/i);
    assert(failed.entries.some((row:any)=>row.id===entry.id));
    const {readFile}=await import('node:fs/promises');await writeFile(join(f.root,'missing.ts'),await readFile(join(f.root,'a.ts')));
    await f.post('/api/workspace/select',{listener,project:entry.id,intent:2});const ready=await f.wait(listener,'ready');assert.equal(ready.selected,entry.id);
  }finally{await f.close();}
});


test('directory-only trees cannot evade the workspace scan bound',async()=>{
  const root=await mkdtemp(join(tmpdir(),'audiocode-workspace-directories-'));
  try{
    await Promise.all(Array.from({length:1024},(_,i)=>mkdir(join(root,String(i)))));
    await assert.rejects(discoverWorkspace(root),{code:'RESOURCE_LIMIT'});
  }finally{await rm(root,{recursive:true,force:true});}
});

test('workspace authentication and aggregate listener ownership remain bounded',async()=>{
  const f=await workspaceFixture();
  try{
    const path='/api/workspace?listener=unauthorized_listener_01';
    assert.equal((await fetch(f.server.url+path)).status,403);
    assert.equal((await fetch(f.server.url+path,{headers:{Origin:f.server.url}})).status,401);
    const initial=await f.state('bounded_listener_0000'),project=initial.entries.find((row:any)=>row.path==='a.ts').id;
    const ids=Array.from({length:8},(_,i)=>'bounded_listener_000'+i);
    for(const listener of ids)await f.post('/api/workspace/select',{listener,project,intent:1});
    await Promise.all(ids.map(id=>f.wait(id,'ready')));
    const ready=await f.state(ids[0]!);assert.equal(ready.resources.projects,8);assert(ready.evaluations.highWater<=2);
    const overflow=await f.get('/api/workspace?listener=overflow_listener_0009');assert.equal(overflow.error.code,'RESOURCE_LIMIT');
    await f.post('/api/workspace/release',{listener:ids[0]});
    assert.equal((await f.get('/api/workspace?listener=overflow_listener_0009')).status,200);
  }finally{await f.close();}
});

test('workspace native mix persists across release, switching and refresh with isolated listeners and compatible target restoration',async()=>{
  const f=await workspaceFixture(),listener='mix_listener_0123456789',other='mix_other_0123456789',owner='mix_owner_0123456789';
  try {
    let workspace=(await f.post('/api/workspace/claim',{listener,owner})).workspace;
    const id=(name:string)=>workspace.entries.find((row:any)=>row.path===name).id;
    const select=async(name:string)=>{workspace=await f.state(listener);await f.post('/api/workspace/select',{listener,owner,project:id(name),intent:workspace.generation+1});return (await f.wait(listener,'ready')).basePath as string;};
    const hasAudio=(bytes:Buffer)=>{for(let offset=44;offset<bytes.length;offset+=4)if(bytes.readFloatLE(offset)!==0)return true;return false;};
    let base=await select('a.ts');
    const mix=async(path:string,action='state',extra:Record<string,unknown>={})=>{
      const state=(await f.get(path+'/api/state')).state;
      return f.post(path+'/api/mix',{action,revision:state.revision,projectHash:state.projectHash,...extra});
    };
    const audio=async(path:string)=>{
      const result=await f.post(path+'/api/excerpts',{revision:'revision-1',transportEpoch:1,startSeconds:0,playbackMode:'interactive',playbackProfile:'interactive-audition-v3'});
      assert.equal(result.ok,true,JSON.stringify(result));return f.bytes(path+result.excerpt.url);
    };
    let state=await mix(base);assert.equal(state.ok,true,JSON.stringify(state));assert.equal(state.mixState.generation,0);
    const mute={kind:'graph',id:'main',trimDb:-6,mute:true,solo:false};
    state=await mix(base,'apply',{expectedGeneration:0,adjustments:[mute]});assert.equal(state.ok,true,JSON.stringify(state));assert.equal(state.mixState.generation,1);
    assert.equal(hasAudio(await audio(base)),false,'native mute precedes first playback');
    assert.equal((await mix(base,'apply',{expectedGeneration:0,adjustments:[]})).error.code,'STALE_MIX');
    await f.post('/api/workspace/select',{listener:other,project:id('a.ts'),intent:1});const otherBase=(await f.wait(other,'ready')).basePath;
    assert.equal(hasAudio(await audio(otherBase)),true,'other listener stays authored');
    assert.equal((await mix(otherBase)).mixState.generation,0);
    const old=base;await select('b.ts');base=await select('a.ts');
    assert.equal((await f.post(old+'/api/mix',{action:'state'})).status,409);
    state=await mix(base);assert.equal(state.mixState.generation,1);assert.deepEqual(state.mixState.adjustments,[mute]);
    assert.equal(hasAudio(await audio(base)),false);
    await f.post(base+'/api/release',{});state=await mix(base);assert.equal(state.mixState.generation,1);
    const refreshed=(await f.post('/api/workspace/claim',{listener,owner})).workspace;
    await f.post('/api/workspace/select',{listener,owner,project:id('a.ts'),intent:refreshed.generation+1});base=(await f.wait(listener,'ready')).basePath;
    assert.deepEqual((await mix(base)).mixState.adjustments,[mute]);
    state=await mix(base,'apply',{expectedGeneration:1,adjustments:[]});assert.equal(state.mixState.generation,2);
    assert.equal(hasAudio(await audio(base)),true,'reset restores native authored PCM');
    const trim={...mute,mute:false};state=await mix(base,'apply',{expectedGeneration:2,adjustments:[trim]});assert.equal(state.mixState.generation,3);
    await select('b.ts');
    const sdk=new URL('../packages/sdk/src/index.js',import.meta.url).href;
    const source=(name:string)=>`import {standalone,sine,hz,dB,sec} from ${JSON.stringify(sdk)};export default standalone(sine(hz(330)).gain(dB(-18)).id('${name}'),{duration:sec(1)});`;
    await writeFile(join(f.root,'a.ts'),source('tone'));base=await select('a.ts');
    state=await mix(base);assert.equal(state.mixState.generation,3);assert.deepEqual(state.mixState.adjustments,[trim]);assert.deepEqual(state.removedMixTargets,[]);
    await select('b.ts');await writeFile(join(f.root,'a.ts'),source('replacement-tone'));base=await select('a.ts');
    state=await mix(base);assert.equal(state.mixState.generation,3);assert.deepEqual(state.mixState.adjustments,[]);
    assert.deepEqual(state.removedMixTargets,[{kind:'graph',id:'main',reason:'incompatible'}]);
    await f.post(base+'/api/release',{});assert.deepEqual((await mix(base)).removedMixTargets,state.removedMixTargets,'notice survives another owner release');
    const raced=await Promise.all([mix(base,'apply',{expectedGeneration:3,adjustments:[trim]}),mix(base,'apply',{expectedGeneration:3,adjustments:[]})]);
    assert.equal(raced.filter(value=>value.ok).length,1,JSON.stringify(raced));
    assert.ok(raced.some(value=>['RESOURCE_LIMIT','STALE_MIX'].includes(value.error?.code)));
    assert.equal((await mix(base)).mixState.generation,4);
    assert.equal((await f.post(base+'/api/mix',{action:'restore',revision:'revision-1'})).error.code,'INVALID_DEV_REQUEST');
  } finally {await f.close();}
});

test('listener mix memory is bounded, immutable and never silently evicts active experiments',async()=>{
  const {MixMemoryBank}=await import('../packages/sdk/src/dev/mix-memory.js');
  const bank=new MixMemoryBank(),hash='sha256:'+'a'.repeat(64);
  const adjustment={kind:'graph' as const,id:'main',trimDb:-6,mute:false,solo:false};
  const state={generation:1,hash,graphIdentity:hash,adjustments:[adjustment]};
  for(let i=0;i<64;i++)bank.project(String(i)).accept(hash,state,[]);
  adjustment.trimDb=-3;assert.equal(bank.project('0').read()!.state.adjustments[0]!.trimDb,-6);
  assert.throws(()=>bank.project('64').admit(state.adjustments),{code:'RESOURCE_LIMIT'});
  assert.equal(bank.size,64);assert.equal(bank.hasExperiments,true);
  bank.project('0').accept(hash,{...state,generation:2,adjustments:[]},[]);
  bank.project('64').accept(hash,state,[]);assert.equal(bank.size,65);
  for(let i=65;i<512;i++)bank.project(String(i)).accept(hash,{...state,adjustments:[]},[]);
  assert.throws(()=>bank.project('512').admit([]),{code:'RESOURCE_LIMIT'});
  bank.retainProjects(new Set(['0']));assert.equal(bank.size,1);assert.equal(bank.hasExperiments,false);
});

test('a warmed evaluator loads the latest imported module exactly once per process',async()=>{
  const {EvaluationSession,warmEvaluator}=await import('../packages/sdk/src/dev/evaluate.js');
  const root=await mkdtemp(join(tmpdir(),'audiocode-warm-source-'));
  const sdk=new URL('../packages/sdk/src/index.js',import.meta.url).href;
  const entry=join(root,'song.ts'), dependency=join(root,'frequency.ts');
  const session=new EvaluationSession();
  const spare=warmEvaluator();
  try {
    await writeFile(entry,`import {standalone,sine,hz,sec} from ${JSON.stringify(sdk)};
      import frequency from './frequency.ts';
      export default standalone(sine(hz(frequency)),{duration:sec(1)});`);
    await writeFile(dependency,'export default 220;');
    const first=await session.run(entry,[]);
    await writeFile(dependency,'export default 440;');
    const child=spare.take();
    assert.ok(child);
    assert.equal(spare.take(),undefined);
    const edited=await session.run(entry,[],undefined,undefined,child);
    assert.notEqual(edited.prepared.projectHash,first.prepared.projectHash);
    assert.equal(edited.prepared.projectHash,(await session.run(entry,[])).prepared.projectHash);
  } finally {
    spare.close();
    session.close();
    await rm(root,{recursive:true,force:true});
  }
});

test('watched mix revision adoption keeps the acknowledged snapshot through native replacement and release',async()=>{
  const f=await workspaceFixture(),listener='watched_mix_0123456789';
  try {
    const initial=await f.state(listener),project=initial.entries.find((row:any)=>row.path==='a.ts').id;
    await f.post('/api/workspace/select',{listener,project,intent:1});const base=(await f.wait(listener,'ready')).basePath;
    const before=(await f.get(base+'/api/state')).state,trim={kind:'graph',id:'main',trimDb:-6,mute:false,solo:false};
    const applied=await f.post(base+'/api/mix',{action:'apply',revision:before.revision,projectHash:before.projectHash,expectedGeneration:0,adjustments:[trim]});
    assert.equal(applied.ok,true,JSON.stringify(applied));
    const first=await f.post(base+'/api/excerpts',{revision:before.revision,transportEpoch:1,startSeconds:0,playbackMode:'interactive',playbackProfile:'interactive-audition-v3'});assert.equal(first.ok,true);
    const sdk=new URL('../packages/sdk/src/index.js',import.meta.url).href;
    await writeFile(join(f.root,'a.ts'),`import {standalone,sine,hz,dB,sec} from ${JSON.stringify(sdk)};export default standalone(sine(hz(220)).gain(dB(-18)).id('tone'),{duration:sec(1)});`);
    let latest=before;const deadline=Date.now()+8000;
    while(Date.now()<deadline){latest=(await f.get(base+'/api/state')).state;if(latest.buildStatus==='ready'&&latest.projectHash!==before.projectHash)break;await new Promise(resolve=>setTimeout(resolve,25));}
    assert.notEqual(latest.projectHash,before.projectHash);
    const queued:Record<string,any>=await f.post(base+'/api/candidate',{action:'status',revision:latest.revision});
    assert.ok(['preparing','ready'].includes(queued.status?.state),
      'a watched save prequeues the validated revision without waiting for a browser request');
    assert.equal((await f.post(base+'/api/mix',{action:'state',revision:latest.revision,projectHash:latest.projectHash})).error.code,'REVISION_NOT_READY');
    assert.equal((await f.post(base+'/api/mix',{action:'state',revision:latest.revision,projectHash:latest.projectHash,replaceUnplayedOwner:true})).error.code,'REVISION_NOT_READY','an advanced owner still requires explicit native revision adoption');
    let candidate:Record<string,any>=await f.post(base+'/api/candidate',{action:'prepare',revision:latest.revision});
    while(Date.now()<deadline&&candidate.status?.state!=='ready'){await new Promise(resolve=>setTimeout(resolve,10));candidate=await f.post(base+'/api/candidate',{action:'status',revision:latest.revision});}
    assert.equal(candidate.status.state,'ready',JSON.stringify(candidate));
    const adopted=await f.post(base+'/api/excerpts',{revision:latest.revision,applyGeneration:latest.generation,transportEpoch:2,startSeconds:.075,playbackMode:'interactive',playbackProfile:'interactive-audition-v3'});
    assert.equal(adopted.ok,true,JSON.stringify(adopted));assert.equal(adopted.revisionApplication.mixState.generation,1);
    assert.deepEqual(adopted.revisionApplication.mixState.adjustments,[trim]);
    await f.post(base+'/api/release',{});
    const restored=await f.post(base+'/api/mix',{action:'state',revision:latest.revision,projectHash:latest.projectHash});
    assert.equal(restored.mixState.generation,1);assert.deepEqual(restored.mixState.adjustments,[trim]);
    assert.equal((await f.post(base+'/api/mix',{action:'apply',revision:latest.revision,projectHash:before.projectHash,expectedGeneration:1,adjustments:[]})).error.code,'STALE_MIX');
  } finally {await f.close();}
});

test('mix preparation publishes native duration before the first excerpt can seek into an effect tail',async()=>{
  const f=await workspaceFixture(),listener='tail_mix_0123456789';
  try {
    const sdk=new URL('../packages/sdk/src/index.js',import.meta.url).href;
    await writeFile(join(f.root,'a.ts'),`import {arrange,section,beats,note,instrument,sine,dB,bus,master,project,delayFx,ms,norm} from ${JSON.stringify(sdk)};
      const part=note('A3',{duration:beats(1)}).sound(instrument(v=>sine(v.note).gain(dB(-18)))).id('part');
      const song=arrange(section('one',{length:beats(1),layers:[part]}));
      export default project({arrangement:song,master:master({input:bus({id:'main',input:song,chain:[delayFx({time:ms(137),feedback:norm(.4),mix:norm(.5)})]})})});`);
    const initial=await f.state(listener),project=initial.entries.find((row:any)=>row.path==='a.ts').id;
    await f.post('/api/workspace/select',{listener,project,intent:1});const base=(await f.wait(listener,'ready')).basePath;
    const state=(await f.get(base+'/api/state')).state;
    const prepared=await f.post(base+'/api/mix',{action:'state',revision:state.revision,projectHash:state.projectHash});assert.equal(prepared.ok,true,JSON.stringify(prepared));
    const audio=await f.post(base+'/api/excerpts',{revision:state.revision,transportEpoch:1,startSeconds:.55,playbackMode:'interactive',playbackProfile:'interactive-audition-v3'});
    assert.equal(audio.ok,true,JSON.stringify(audio));assert.ok(audio.excerpt.playbackDurationFrames>.55*48000);
    const bytes=await f.bytes(base+audio.excerpt.url);assert.ok(Array.from({length:(bytes.length-44)/4},(_,i)=>bytes.readFloatLE(44+i*4)).some(value=>Math.abs(value)>1e-6));
  } finally {await f.close();}
});

test('mix-prepared unplayed owners restore compatible controls after a watched save without rendering PCM',async()=>{
  const f=await workspaceFixture(),listener='unplayed_mix_0123456789';
  try {
    const initial=await f.state(listener),project=initial.entries.find((row:any)=>row.path==='a.ts').id;
    await f.post('/api/workspace/select',{listener,project,intent:1});const base=(await f.wait(listener,'ready')).basePath;
    const before=(await f.get(base+'/api/state')).state,trim={kind:'graph',id:'main',trimDb:-6,mute:false,solo:false};
    const mixed=await f.post(base+'/api/mix',{action:'apply',revision:before.revision,projectHash:before.projectHash,expectedGeneration:0,adjustments:[trim]});assert.equal(mixed.ok,true);
    const sdk=new URL('../packages/sdk/src/index.js',import.meta.url).href;
    await writeFile(join(f.root,'a.ts'),`import {standalone,sine,hz,dB,sec} from ${JSON.stringify(sdk)};export default standalone(sine(hz(220)).gain(dB(-18)).id('tone'),{duration:sec(1)});`);
    let latest=before;const deadline=Date.now()+8000;
    while(Date.now()<deadline){latest=(await f.get(base+'/api/state')).state;if(latest.buildStatus==='ready'&&latest.projectHash!==before.projectHash)break;await new Promise(resolve=>setTimeout(resolve,25));}
    assert.notEqual(latest.projectHash,before.projectHash);
    const restored=await f.post(base+'/api/mix',{action:'state',revision:latest.revision,projectHash:latest.projectHash,replaceUnplayedOwner:true});
    assert.equal(restored.ok,true,JSON.stringify(restored));assert.equal(restored.mixState.generation,1);assert.deepEqual(restored.mixState.adjustments,[trim]);assert.notEqual(restored.takeId,mixed.takeId);
    assert.equal((await f.get(base+'/api/state')).state.resourceUsage.excerptHandles,0);
  } finally {await f.close();}
});

test('prepared workspace reuse validates source bytes, new config, deleted artifacts and bounded teardown',async()=>{
  const {PreparedProjects}=await import('../packages/sdk/src/dev/prepared-projects.js');
  const {readFile}=await import('node:fs/promises');
  const {evaluateProject}=await import('../packages/sdk/src/dev/evaluate.js');
  const f=await workspaceFixture(),cache=new PreparedProjects();
  try{
    const entry=join(f.root,'a.ts'),original=await readFile(entry,'utf8');
    const started=Date.now(),value=await evaluateProject(entry,[]);
    await cache.remember(value,[],started);assert.equal(cache.snapshot().entries,1);
    assert.equal(await cache.get(entry,[]),value);
    await writeFile(entry,original.replace('220','330'));
    assert.equal(await cache.get(entry,[]),undefined,'changed authored bytes invalidate prepared IR');
    await writeFile(entry,original);await new Promise(resolve=>setTimeout(resolve,5));
    await cache.remember(value,[],Date.now());assert.equal(cache.snapshot().entries,1);
    await writeFile(join(f.root,'audiocode.config.json'),'{}');assert.equal(await cache.get(entry,[]),undefined,'new configuration invalidates a formerly missing input');
    await rm(join(f.root,'audiocode.config.json'));await new Promise(resolve=>setTimeout(resolve,5));
    await cache.remember(value,[],Date.now());assert.equal(cache.snapshot().entries,1);
    await rm(value.provenancePath);assert.equal(await cache.get(entry,[]),undefined,'removed compiler artifact forces fresh preparation');
    await cache.remember(value,[],Date.now());assert.equal(cache.snapshot().entries,0,'missing compiler artifacts cannot enter the cache');
    const window=Date.now();await writeFile(entry,original.replace('220','440'));await cache.remember(value,[],window);assert.equal(cache.snapshot().entries,0,'a write during evaluation is never certified afterward');
    cache.clear();assert.equal(cache.snapshot().bytes,0);
  }finally{await f.close();}
});

test('switching back reuses only prepared data and rebuild bypasses the cache',async()=>{
  const {readFile}=await import('node:fs/promises');
  const f=await workspaceFixture(),listener='prepared_listener_0123456789';
  try{
    const initial=await f.state(listener),id=(name:string)=>initial.entries.find((r:any)=>r.path===name).id;
    await f.post('/api/workspace/select',{listener,project:id('a.ts'),intent:1});const first=await f.wait(listener,'ready');
    assert(first.prepared.entries>0);assert.equal(first.resources.playbackClients,0);
    await f.post('/api/workspace/select',{listener,project:id('b.ts'),intent:2});await f.wait(listener,'ready');
    await f.post('/api/workspace/select',{listener,project:id('a.ts'),intent:3});const back=await f.wait(listener,'ready');
    assert.equal(back.resources.projects,1);assert.equal(back.resources.playbackClients,0);assert.notEqual(back.basePath,first.basePath);
    const prior=(await f.get(back.basePath+'/api/state')).state;
    await f.post(back.basePath+'/api/rebuild',{});
    const deadline=Date.now()+5000;let state=prior;
    while(Date.now()<deadline){state=(await f.get(back.basePath+'/api/state')).state;if(state.generation>prior.generation&&state.buildStatus==='ready')break;await new Promise(resolve=>setTimeout(resolve,30));}
    assert(state.generation>prior.generation);assert.equal(state.buildStatus,'ready');
    await f.post('/api/workspace/select',{listener,project:id('b.ts'),intent:4});await f.wait(listener,'ready');
    const entry=join(f.root,'a.ts');await writeFile(entry,(await readFile(entry,'utf8')).replace('220','440'));
    await f.post('/api/workspace/select',{listener,project:id('a.ts'),intent:5});const changed=await f.wait(listener,'ready');
    assert.notEqual((await f.get(changed.basePath+'/api/state')).state.projectHash,prior.projectHash,'an inactive project edit is evaluated before activation');
  }finally{await f.close();}
});


test('concurrent loopback workspaces retain authentication in a shared browser cookie jar',async()=>{
  const {startWorkspaceServer}=await import('../packages/sdk/src/dev/workspace-server.js');
  const roots=await Promise.all([mkdtemp(join(tmpdir(),'audiocode-cookie-a-')),mkdtemp(join(tmpdir(),'audiocode-cookie-b-'))]);
  const servers:Awaited<ReturnType<typeof startWorkspaceServer>>[]=[];
  try{
    for(const root of roots)servers.push(await startWorkspaceServer({path:root,open:false}));
    const jar=new Map<string,string>();
    for(const server of servers){
      const capability=new URL(server.browserUrl).hash.slice('#bootstrap='.length);
      const response=await fetch(server.url+'/api/bootstrap',{method:'POST',headers:{Origin:server.url,'Content-Type':'application/json'},body:JSON.stringify({capability})});
      assert.equal(response.status,200);
      const pair=response.headers.get('set-cookie')!.split(';')[0]!;
      const name=pair.slice(0,pair.indexOf('='));
      assert.equal(name,'audiocode_session_'+new URL(server.url).port);
      jar.set(name,pair);
    }
    assert.equal(jar.size,2,'second bootstrap must not overwrite first workspace credential');
    for(const server of servers){
      const url=server.url+'/api/workspace?listener=shared_cookie_listener_012345';
      const headers={Origin:server.url,Cookie:[...jar.values()].join('; ')};
      assert.equal((await fetch(url,{headers})).status,200,'both workspaces remain authenticated');
      headers.Cookie=[...jar].filter(([name])=>name!=='audiocode_session_'+new URL(server.url).port).map(([,pair])=>pair).join('; ');
      assert.equal((await fetch(url,{headers})).status,401,'other workspace credential cannot authenticate this port');
    }
  }finally{
    await Promise.all(servers.map(server=>server.close()));
    await Promise.all(roots.map(root=>rm(root,{recursive:true,force:true})));
  }
});
