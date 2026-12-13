import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {startWorkspaceServer} from '../packages/sdk/src/dev/workspace-server.js';

test('watched revisions bind effective notes and PCM while failed saves retain the last playable source',async()=>{
 const root=await mkdtemp(join(tmpdir(),'companion-revisions-')),entry=join(root,'song.ts');
 const sdk=new URL('../packages/sdk/src/index.js',import.meta.url).href;
 const program=(pitch:string,length:number,id='lead')=>`import {instrument,sine,env,ms,norm,notes,beats,arrange,section,bus,project,master} from ${JSON.stringify(sdk)};
 const voice=instrument(v=>sine(v.note).mul(.1),{ampEnvelope:env.adsr({attack:ms(5),decay:ms(0),sustain:norm(1),release:ms(10)})}).voices(4).id('voice');
 const part=notes(${JSON.stringify([pitch])},{duration:beats(1)}).sound(voice).id(${JSON.stringify(id)});
 export default project({arrangement:arrange(section('phrase',{length:beats(${length}),layers:[part]})),master:master({input:bus({id:'piano',input:part})})});`;
 await writeFile(entry,program('C4',16));
 const server=await startWorkspaceServer({path:root,open:false});
 try{
  const auth=await fetch(server.url+'/api/bootstrap',{method:'POST',headers:{Origin:server.url,'Content-Type':'application/json'},body:JSON.stringify({capability:new URL(server.browserUrl).hash.slice(11)})});
  const headers={Origin:server.url,Cookie:auth.headers.get('set-cookie')!.split(';')[0]!,'Content-Type':'application/json'};
  const call=async(path:string,body?:unknown):Promise<any>=>{const response=await fetch(server.url+path,{headers,...(body===undefined?{}:{method:'POST',body:JSON.stringify(body)})});return {status:response.status,...await response.json() as object};};
  const until=async<T>(read:()=>Promise<T>,accept:(value:T)=>boolean):Promise<T>=>{const end=Date.now()+30000;let value:T;do{value=await read();if(accept(value))return value;await new Promise(resolve=>setTimeout(resolve,50));}while(Date.now()<end);throw Error('Revision deadline: '+JSON.stringify(value));};
  const listener='revision_listener_0123456789',path='/api/workspace?listener='+listener;
  const catalog=(await call(path)).workspace;
  await call('/api/workspace/select',{listener,project:catalog.entries[0].id,intent:1});
  const workspace=await until(async()=>(await call(path)).workspace,value=>value.status==='ready');
  const base=workspace.basePath,state=async()=>(await call(base+'/api/state')).state;
  const notePage=async(revision:string,sourceId='lead')=>call(base+'/api/metadata/notes',{revision,query:{sourceId,startFrame:0,endFrame:48000*30,offset:0,limit:2048}});
  let epoch=0,activeRevision:string|undefined;
  const audio=async(value:any,midi:number)=>{
   const adopt=activeRevision!==undefined&&activeRevision!==value.revision;
   if(adopt){
    await call(base+'/api/candidate',{action:'prepare',revision:value.revision});
    await until(async()=>call(base+'/api/candidate',{action:'status',revision:value.revision}),reply=>reply.status?.state==='ready');
   }
   const reply=await call(base+'/api/excerpts',{revision:value.revision,...(adopt?{applyGeneration:value.generation}:{}),transportEpoch:++epoch,startSeconds:0,playbackMode:'interactive',playbackProfile:'interactive-audition-v3'});
   assert.equal(reply.status,200,JSON.stringify(reply));assert.equal(reply.excerpt.revision,value.revision);activeRevision=value.revision;
   const response=await fetch(server.url+base+reply.excerpt.url,{headers});assert.equal(response.status,200);
   const bytes=Buffer.from(await response.arrayBuffer());assert.equal(bytes.toString('ascii',0,4),'RIFF');
   let peak=0;for(let at=44;at<bytes.length;at+=4){const sample=bytes.readFloatLE(at);assert(Number.isFinite(sample));peak=Math.max(peak,Math.abs(sample));}assert(adopt||peak>0);
   // Adoption preserves the native cursor; it does not retrigger a newly edited
   // note whose onset is already in the past. Replay then proves the new PCM.
   if(adopt)await audio(value,midi);
   else {
    // Independent equal-temperament frequency reference from positive crossings
    // of the left PCM channel, after the five-millisecond attack.
    const crossings:number[]=[];let previous=bytes.readFloatLE(44+240*8);
    for(let frame=241;44+frame*8<bytes.length;frame++){
     const sample=bytes.readFloatLE(44+frame*8);
     if(previous<=0&&sample>0)crossings.push(frame-1-previous/(sample-previous));
     previous=sample;
    }
    assert(crossings.length>5);
    const measured=48000*(crossings.length-1)/(crossings.at(-1)!-crossings[0]!);
    assert(Math.abs(measured-440*2**((midi-69)/12))<.5,`Unexpected replay pitch: ${measured} Hz for MIDI ${midi}`);
   }
  };
  const first=await state(),original=await notePage(first.revision);
  assert.equal(original.status,200);assert(original.data.notes.length>0);assert(original.data.notes.every((note:any)=>note.midi===60));await audio(first,60);
  await writeFile(entry,'export default ;');
  const failed=await until(state,value=>value.buildStatus==='error');
  assert.equal(failed.revision,first.revision);assert.equal(failed.projectHash,first.projectHash);
  assert.deepEqual((await notePage(failed.revision)).data.notes,original.data.notes);await audio(failed,60);
  await writeFile(entry,program('A4',16));await writeFile(entry,program('G4',16));
  const recovered=await until(async()=>{const value=await state();return {value,page:value.buildStatus==='ready'&&value.revision!==first.revision?await notePage(value.revision):null};},result=>result.page?.status===200&&result.page.data.notes.every((note:any)=>note.midi===67));
  assert.notEqual(recovered.value.projectHash,first.projectHash);assert(recovered.page.data.notes.length>0);await audio(recovered.value,67);
  // Retained revisions remain explicitly addressable during live handoff.
  const retained=await notePage(first.revision);assert.equal(retained.status,200);
  assert.equal(retained.projectHash,first.projectHash);assert.deepEqual(retained.data.notes,original.data.notes);
  await writeFile(entry,program('D4',4,'replacement'));
  const shortened=await until(state,value=>value.buildStatus==='ready'&&value.generation>recovered.value.generation);
  assert(shortened.durationSeconds<recovered.value.durationSeconds);
  assert.equal((await notePage(shortened.revision)).error.code,'NOTE_DATA_UNAVAILABLE');
  const replacement=await notePage(shortened.revision,'replacement');assert.equal(replacement.status,200);assert(replacement.data.notes.every((note:any)=>note.midi===62));
  assert(replacement.data.notes.every((note:any)=>note.onsetFrame<shortened.durationSeconds*48000));await audio(shortened,62);
 }finally{await server.close();await rm(root,{recursive:true,force:true});}
});
