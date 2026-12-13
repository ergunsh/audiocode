import {afterEach,expect,test,vi} from 'vitest';
import {noteViewport,startNoteLoader,validateNotePage} from './notes';
import {createDomains} from '../state/domains';
import type {Arrangement} from './arrangement';
export const model:Arrangement={projectPath:'/notes.ts',projectHash:'hash',revision:'r1',generation:1,sampleRate:48000,durationFrames:48000*120,graphExtentFromPreparedPlan:false,parts:{nodes:[{key:'["pattern","p"]',kind:'pattern',id:'p',origins:[{kind:'authored',authoredId:'p'}],audiblePath:true,directToMaster:true},{key:'["clip","stem"]',kind:'clip',id:'stem',origins:[{kind:'authored',authoredId:'stem'}],audiblePath:true,directToMaster:true}],edges:[],lanes:[{key:'["pattern","p"]',role:'part',sources:['["pattern","p"]'],noteData:'available'},{key:'["clip","stem"]',role:'part',sources:['["clip","stem"]'],noteData:'unavailable'}]},spans:[]};
export const note={occurrenceId:'p@0',instrumentId:'sine',midi:60,frequencyHz:261.6256,velocity:.75,onsetFrame:24000,gateEndFrame:72000,sectionCutFrame:48000,onsetBeats:{numerator:'1',denominator:'1'},gateEndBeats:{numerator:'3',denominator:'1'},onsetBars:{numerator:'1',denominator:'4'}};
const page={version:'companion-notes-v1',projectHash:'hash',sourceId:'p',sampleRate:48000,startFrame:0,endFrame:1440000,offset:0,nextOffset:null,notes:[note]};
afterEach(()=>vi.unstubAllGlobals());
// Paging/cache cases explicitly use a thirty-second viewport; initial-fit has its own assertion.
function zoomedDomains(){const domains=createDomains();domains.setPreferences({projects:{[model.projectPath]:{selection:null,start:0,end:1440000}}});return domains;}
test('the initial viewport fits the complete project',()=>{expect(noteViewport(model)).toEqual({start:0,end:model.durationFrames});});

test('note boundary preserves integer cuts and exact coordinates and rejects stale/unbounded data',()=>{
  const value=validateNotePage(page,model,'p',0,1440000,0);expect(value.notes[0]!.sectionCutFrame).toBe(48000);expect(Object.isFrozen(value.notes[0]!.onsetBeats)).toBe(true);
  for(const patch of [{projectHash:'other'},{sourceId:'other'},{offset:1},{startFrame:1},{nextOffset:0},{nextOffset:2},{notes:Array(2049).fill(note)},{notes:[note,note]},{notes:[{...note,onsetFrame:1.5}]},{notes:[{...note,midi:128}]},{notes:[{...note,sectionCutFrame:24000}]},{notes:[{...note,onsetBars:{numerator:'1',denominator:'0'}}]}])expect(()=>validateNotePage({...page,...patch},model,'p',0,1440000,0)).toThrow();
  expect(noteViewport(model,{start:48000*119,end:48000*200})).toEqual({start:48000*39,end:48000*120});
});
test('one page-owned loader rejects late selection responses and distinguishes audio-only from empty notes',async()=>{
  const domains=zoomedDomains();domains.arrangement.set({status:'ready',value:model});
  const pending:{signal:AbortSignal;resolve:(value:unknown)=>void}[]=[];
  vi.stubGlobal('fetch',vi.fn((_url:string,options:RequestInit)=>new Promise(resolve=>pending.push({signal:options.signal as AbortSignal,resolve}))));
  const loader=startNoteLoader(domains,'/listener');expect(pending).toHaveLength(1);
  domains.setPreferences({sidebarOpen:false});expect(pending).toHaveLength(1);
  domains.setPreferences({projects:{'/notes.ts':{selection:'["clip","stem"]',start:0,end:1440000}}});expect(pending[0]!.signal.aborted).toBe(true);
  await vi.waitFor(()=>expect(domains.notes.getSnapshot().status).toBe('ready'));
  const audio=domains.notes.getSnapshot();expect(audio.status==='ready'&&audio.value.unavailableSources).toEqual(['stem']);
  pending[0]!.resolve({ok:true,json:async()=>({revision:'r1',projectHash:'hash',data:page})});await new Promise(resolve=>setTimeout(resolve,0));expect(domains.notes.getSnapshot()).toBe(audio);
  domains.setPreferences({projects:{'/notes.ts':{selection:'["pattern","p"]',start:0,end:1440000}}});
  expect(pending[1]!.signal.aborted).toBe(true); // Obsolete audio waveform query.
  pending[2]!.resolve({ok:true,json:async()=>({revision:'r1',projectHash:'hash',data:{...page,notes:[]}})});
  await vi.waitFor(()=>expect(domains.notes.getSnapshot().status).toBe('ready'));
  const empty=domains.notes.getSnapshot();expect(empty.status==='ready'&&empty.value.notes).toEqual([]);expect(empty.status==='ready'&&empty.value.unavailableSources).toEqual([]);
  loader.refresh();expect(pending).toHaveLength(4);loader.destroy();expect(pending[3]!.signal.aborted).toBe(true);expect(domains.notes.getSnapshot().status).toBe('idle');
});
test('source revision changes cancel visible note pages and malformed identity has recoverable error state',async()=>{
  const domains=zoomedDomains();domains.arrangement.set({status:'ready',value:model});
  vi.stubGlobal('fetch',vi.fn(async()=>({ok:true,json:async()=>({revision:'stale',projectHash:'hash',data:page})})));
  const loader=startNoteLoader(domains,'');await vi.waitFor(()=>expect(domains.notes.getSnapshot().status).toBe('error'));
  domains.arrangement.set({status:'loading'});expect(domains.notes.getSnapshot().status).toBe('idle');loader.destroy();
});

test('visible previews finish one in-flight query and reuse it when scrolling back',async()=>{
 const domains=zoomedDomains(),p=model.parts.nodes[0]!,q={...p,key:'["pattern","q"]',id:'q'};
 const value={...model,parts:{...model.parts,nodes:[...model.parts.nodes,q],lanes:[...model.parts.lanes,{...model.parts.lanes[0]!,key:q.key,sources:[q.key]}]}};
 domains.arrangement.set({status:'ready',value});domains.previewLanes.set([p.key,q.key]);
 const pending:{body:{query:{sourceId:string}};signal:AbortSignal;resolve:(value:unknown)=>void}[]=[];
 vi.stubGlobal('fetch',vi.fn((_url:string,options:RequestInit)=>new Promise(resolve=>pending.push({body:JSON.parse(String(options.body)),signal:options.signal as AbortSignal,resolve}))));
 const loader=startNoteLoader(domains,'');expect(pending.map(p=>p.body.query.sourceId)).toEqual(['p']);
 pending[0]!.resolve({ok:true,json:async()=>({revision:'r1',projectHash:'hash',data:page})});
 await vi.waitFor(()=>expect(pending).toHaveLength(2));expect(pending[1]!.body.query.sourceId).toBe('q');
 const selected=domains.notes.getSnapshot();expect(selected.status).toBe('ready');
 expect(domains.notePreviews.getSnapshot().views[0]).toBe(selected.status==='ready'?selected.value:null);
 domains.setPreferences({sidebarOpen:false}); // Unrelated notifications must not release query ownership.
 await new Promise(resolve=>setTimeout(resolve,0));
 domains.previewLanes.set([p.key]);expect(pending[1]!.signal.aborted).toBe(false);
 pending[1]!.resolve({ok:true,json:async()=>({revision:'r1',projectHash:'hash',data:{...page,sourceId:'q',notes:[{...note,occurrenceId:'q@0'}]}})});
 await vi.waitFor(()=>expect(domains.notePreviews.getSnapshot().views.map(view=>view.lane)).toEqual([p.key]));
 expect(pending).toHaveLength(2);expect(domains.notes.getSnapshot()).toEqual(selected);
 domains.previewLanes.set([q.key]);
 await vi.waitFor(()=>expect(domains.notePreviews.getSnapshot().views.map(view=>view.lane)).toEqual([q.key]));
 expect(pending).toHaveLength(2);
 loader.destroy();expect(domains.notePreviews.getSnapshot().views).toEqual([]);
});
test('aggregate visible preview overflow is explicit and preserves the selected note detail',async()=>{
 const domains=zoomedDomains(),p=model.parts.nodes[0]!,q={...p,key:'["pattern","q"]',id:'q'};
 domains.arrangement.set({status:'ready',value:{...model,parts:{...model.parts,nodes:[p,q],lanes:[model.parts.lanes[0]!,{...model.parts.lanes[0]!,key:q.key,sources:[q.key]}]}}});domains.previewLanes.set([p.key,q.key]);
 vi.stubGlobal('fetch',vi.fn(async(_url:string,options:RequestInit)=>{const {query}=JSON.parse(String(options.body));return {ok:true,json:async()=>({revision:'r1',projectHash:'hash',data:{...page,sourceId:query.sourceId,offset:query.offset,nextOffset:query.sourceId==='p'&&query.offset<14336?query.offset+2048:null,notes:query.sourceId==='p'?Array.from({length:2048},(_,i)=>({...note,occurrenceId:`p@${query.offset+i}`})):[{...note,occurrenceId:'q@0'}]}})};}));
 const loader=startNoteLoader(domains,'');await vi.waitFor(()=>expect(domains.notePreviews.getSnapshot().errors[q.key]).toContain('16384'));
 const detail=domains.notes.getSnapshot();expect(detail.status==='ready'&&detail.value.notes.length).toBe(16384);
 expect(domains.notePreviews.getSnapshot().views.reduce((sum,view)=>sum+view.notes.length,0)).toBe(16384);loader.destroy();
});

test('overlapping routed lanes reuse complete source coverage, including silent sources',async()=>{
 const domains=zoomedDomains(),pattern=model.parts.nodes[0]!;
 const nodes=['p','empty','q'].map(id=>({...pattern,id,key:JSON.stringify(['pattern',id])}));
 const [first,shared,second]=nodes.map(node=>node.key);
 const lanes=[
   {...model.parts.lanes[0]!,key:'first',sources:[first!,shared!]},
   {...model.parts.lanes[0]!,key:'return',sources:[first!,shared!,second!]},
 ];
 const arrangement={...model,parts:{nodes,lanes,edges:[]}};
 domains.arrangement.set({status:'ready',value:arrangement});
 domains.previewLanes.set(['return']);
 const requested:string[][]=[];
 vi.stubGlobal('fetch',vi.fn(async(_url:string,options:RequestInit)=>{
   const {query}=JSON.parse(String(options.body));
   const ids:string[]=query.sourceIds??[query.sourceId];
   requested.push(ids);
   const data={...page,sourceId:undefined,...query,notes:ids.filter(id=>id!=='empty').map(id=>({...note,sourceId:id,occurrenceId:id+'@0'}))};
   return {ok:true,json:async()=>({revision:'r1',projectHash:'hash',data})};
 }));
 const loader=startNoteLoader(domains,'');
 await vi.waitFor(()=>expect(domains.notePreviews.getSnapshot().views).toHaveLength(1));
 expect(requested).toEqual([['p','empty'],['q']]);
 const selected=domains.notes.getSnapshot(),returned=domains.notePreviews.getSnapshot().views[0]!;
 expect(returned.notes.map(note=>note.sourceId)).toEqual(['p','q']);
 expect(selected.status==='ready'&&selected.value.notes[0]).toBe(returned.notes[0]);
 loader.destroy();
});
test('whole-project note windows retain an ongoing gate once across a sixty-second boundary',async()=>{
 const domains=zoomedDomains();domains.arrangement.set({status:'ready',value:model});domains.setPreferences({projects:{'/notes.ts':{selection:model.parts.lanes[0]!.key,start:0,end:48000*120}}});
 const requests:{startFrame:number;endFrame:number}[]=[];
 const held={...note,occurrenceId:'held',onsetFrame:59*48000,gateEndFrame:61*48000,sectionCutFrame:null,onsetBeats:{numerator:'118',denominator:'1'},gateEndBeats:{numerator:'122',denominator:'1'},onsetBars:{numerator:'59',denominator:'2'}};
 vi.stubGlobal('fetch',vi.fn(async(_url:string,options:RequestInit)=>{const {query}=JSON.parse(String(options.body));requests.push(query);return {ok:true,json:async()=>({revision:'r1',projectHash:'hash',data:{...page,startFrame:query.startFrame,endFrame:query.endFrame,notes:query.startFrame===0?[held]:[held,{...held,occurrenceId:'later',onsetFrame:60*48000}]}})};}));
 const loader=startNoteLoader(domains,'');await vi.waitFor(()=>expect(domains.notes.getSnapshot().status).toBe('ready'));
 expect(requests.map(query=>[query.startFrame,query.endFrame])).toEqual([[0,60*48000],[60*48000,120*48000]]);const result=domains.notes.getSnapshot();expect(result.status==='ready'&&result.value.notes.map(n=>n.occurrenceId)).toEqual(['held','later']);loader.destroy();
});

test('batch identity rejects foreign notes, reordered headers and duplicate occurrences within a source',()=>{
 const {sourceId:_,...header}=page;
 const batch={...header,sourceIds:['p','q'],notes:[{...note,sourceId:'p'},{...note,sourceId:'q'}]};
 expect(validateNotePage(batch,model,['p','q'],0,1440000,0).notes.map(n=>n.sourceId)).toEqual(['p','q']);
 for(const patch of [{sourceId:'p'},{sourceIds:['q','p']},{sourceIds:['p']},{notes:[note]},{notes:[{...note,sourceId:'foreign'}]},{notes:[{...note,sourceId:'p'},{...note,sourceId:'p'}]}])expect(()=>validateNotePage({...batch,...patch},model,['p','q'],0,1440000,0)).toThrow();
});

test('93-source lane uses two bounded batches without pruning notes by authored spans',async()=>{
 const domains=zoomedDomains();
 const nodes=Array.from({length:93},(_,i)=>({...model.parts.nodes[0]!,key:JSON.stringify(['pattern',`p${i}`]),id:`p${i}`}));
 const lane={...model.parts.lanes[0]!,sources:nodes.map(n=>n.key)};
 // Empty spans must not suppress native effective notes (held gates can cross authored regions).
 domains.arrangement.set({status:'ready',value:{...model,parts:{nodes,edges:[],lanes:[lane]},spans:[]}});
 const requests:string[][]=[];
 vi.stubGlobal('fetch',vi.fn(async(_url:string,options:RequestInit)=>{
  const {query}=JSON.parse(String(options.body));requests.push(query.sourceIds);
  const {sourceId:_,...header}=page;
  return {ok:true,json:async()=>({revision:'r1',projectHash:'hash',data:{...header,sourceIds:query.sourceIds,notes:query.sourceIds.map((sourceId:string)=>({...note,sourceId}))}})};
 }));
 const loader=startNoteLoader(domains,'');await vi.waitFor(()=>expect(domains.notes.getSnapshot().status).toBe('ready'));
 expect(requests.map(ids=>ids.length)).toEqual([64,29]);
 const result=domains.notes.getSnapshot();expect(result.status==='ready'&&new Set(result.value.notes.map(n=>n.sourceId)).size).toBe(93);
 loader.destroy();
});

test('metadata-only rebuilds reuse source waveform bins but publish the current generation',async()=>{
 const domains=zoomedDomains(),clip=model.parts.lanes[1]!;
 let current=model;
 domains.arrangement.set({status:'ready',value:current});
 domains.setPreferences({projects:{[model.projectPath]:{selection:clip.key,start:0,end:48000}}});
 const fetcher=vi.fn(async(_url:string,options:RequestInit)=>{
  const {query}=JSON.parse(String(options.body));
  return {ok:true,json:async()=>({revision:current.revision,projectHash:current.projectHash,data:{
   version:'companion-waveform-v1',projectHash:current.projectHash,kind:'clip',sourceId:'stem',sampleRate:48000,
   startFrame:query.startFrame,endFrame:query.endFrame,bins:query.bins,identity:'sha256:'+'a'.repeat(64),pcmHash:'sha256:'+'b'.repeat(64),
   signal:'authored-source-pre-routing-v1',channels:[Array.from({length:query.bins},()=>[-.4,.8]),Array.from({length:query.bins},()=>[-.2,.3])],
  }})};
 });
 vi.stubGlobal('fetch',fetcher);
 const loader=startNoteLoader(domains,'');
 await vi.waitFor(()=>expect(domains.waveforms.getSnapshot().views).toHaveLength(1));
 const original=domains.waveforms.getSnapshot().views[0]!.sources[0];
 domains.arrangement.set({status:'loading'});expect(domains.waveforms.getSnapshot().views).toEqual([]);
 current={...model,generation:2};domains.arrangement.set({status:'ready',value:current});
 await vi.waitFor(()=>expect(domains.waveforms.getSnapshot().views[0]?.generation).toBe(2));
 expect(fetcher).toHaveBeenCalledTimes(1);expect(domains.waveforms.getSnapshot().views[0]!.sources[0]).toBe(original);
 current={...current,projectHash:'changed',generation:3};domains.arrangement.set({status:'ready',value:current});
 await vi.waitFor(()=>expect(domains.waveforms.getSnapshot().views[0]?.generation).toBe(3));expect(fetcher).toHaveBeenCalledTimes(2);
 loader.refresh();await vi.waitFor(()=>expect(fetcher).toHaveBeenCalledTimes(3));
 loader.destroy();expect(domains.waveforms.getSnapshot().views).toEqual([]);
});

test('visible lanes share one bounded query after the selection and publish cached reordering once',async()=>{
 const domains=zoomedDomains(),p=model.parts.nodes[0]!;
 const nodes=Array.from({length:3},(_,i)=>({...p,key:`["pattern","p${i}"]`,id:`p${i}`}));
 const lanes=nodes.map(node=>({...model.parts.lanes[0]!,key:node.key,sources:[node.key]}));
 domains.arrangement.set({status:'ready',value:{...model,parts:{nodes,lanes,edges:[]}}});domains.previewLanes.set(lanes.map(l=>l.key));
 const requests:string[][]=[];
 const fetcher=vi.fn(async(_url:string,options:RequestInit)=>{
   const {query}=JSON.parse(String(options.body));
   const ids:string[]=query.sourceIds??[query.sourceId];
   requests.push(ids);
   const {sourceId:_,...header}=page;
   return {ok:true,json:async()=>({revision:'r1',projectHash:'hash',data:{...header,
     ...(query.sourceIds?{sourceIds:ids}:{sourceId:ids[0]}),
     notes:ids.map(sourceId=>({...note,sourceId})),
   }})};
 });
 vi.stubGlobal('fetch',fetcher);const loader=startNoteLoader(domains,'');
 await vi.waitFor(()=>expect(domains.notePreviews.getSnapshot().views).toHaveLength(3));
 expect(requests).toEqual([['p0'],['p1','p2']]);
 expect(domains.notePreviews.getSnapshot().views.map(v=>v.notes.map(n=>n.sourceId))).toEqual([['p0'],['p1'],['p2']]);
 const sizes:number[]=[];const unsubscribe=domains.notePreviews.subscribe(()=>sizes.push(domains.notePreviews.getSnapshot().views.length));
 domains.previewLanes.set(lanes.map(l=>l.key).reverse());
 await vi.waitFor(()=>expect(domains.notePreviews.getSnapshot().views.map(v=>v.lane)).toEqual(lanes.map(l=>l.key).reverse()));
 expect(sizes).toEqual([3]);expect(fetcher).toHaveBeenCalledTimes(2);unsubscribe();loader.destroy();
});

test('visible batches cap unique sources at 64 and split oversized pages without publishing partial coverage',async()=>{
 const domains=zoomedDomains(),p=model.parts.nodes[0]!;
 const nodes=Array.from({length:68},(_,i)=>({...p,key:JSON.stringify(['pattern','p'+i]),id:'p'+i}));
 const lanes=Array.from({length:34},(_,i)=>({...model.parts.lanes[0]!,key:'lane'+i,
   sources:nodes.slice(2*i,2*i+2).map(node=>node.key)}));
 domains.arrangement.set({status:'ready',value:{...model,parts:{nodes,lanes,edges:[]}}});
 domains.previewLanes.set(lanes.map(lane=>lane.key));
 const requests:number[][]=[];
 vi.stubGlobal('fetch',vi.fn(async(_url:string,options:RequestInit)=>{
   const {query}=JSON.parse(String(options.body)),ids:string[]=query.sourceIds;
   requests.push([ids.length,query.limit]);
   if(ids.length===64&&query.limit>512)return {ok:false,json:async()=>({error:{code:'RESOURCE_LIMIT',message:'companion response exceeds 1 MiB'}})};
   const {sourceId:_,...header}=page;
   return {ok:true,json:async()=>({revision:'r1',projectHash:'hash',data:{...header,
     sourceIds:ids,notes:ids.map(sourceId=>({...note,sourceId}))}})};
 }));
 const sizes:number[]=[];
 const stop=domains.notePreviews.subscribe(()=>sizes.push(domains.notePreviews.getSnapshot().views.length));
 const loader=startNoteLoader(domains,'');
 await vi.waitFor(()=>expect(domains.notePreviews.getSnapshot().views).toHaveLength(34));
 expect(requests).toEqual([[2,1024],[64,1024],[64,512],[2,1024]]);
 expect(sizes.filter(Boolean)).toEqual([1,33,34]);
 expect(domains.notePreviews.getSnapshot().views.flatMap(v=>v.notes.map(n=>n.sourceId))).toEqual(nodes.map(n=>n.id));
 expect(domains.notePreviews.getSnapshot().errors).toEqual({});
 stop();loader.destroy();
});

test('one unavailable source in a preview batch leaves other lanes inspectable',async()=>{
 const domains=zoomedDomains(),p=model.parts.nodes[0]!;
 const nodes=['selected','visible','missing'].map(id=>({...p,key:JSON.stringify(['pattern',id]),id}));
 const lanes=nodes.map(node=>({...model.parts.lanes[0]!,key:node.key,sources:[node.key]}));
 domains.arrangement.set({status:'ready',value:{...model,parts:{nodes,lanes,edges:[]}}});
 domains.previewLanes.set(lanes.map(lane=>lane.key));
 const requests:string[][]=[];
 vi.stubGlobal('fetch',vi.fn(async(_url:string,options:RequestInit)=>{
   const {query}=JSON.parse(String(options.body)),ids:string[]=query.sourceIds??[query.sourceId];
   requests.push(ids);
   if(ids.includes('missing'))return {ok:false,json:async()=>({error:{code:'NOTE_DATA_UNAVAILABLE',message:'Missing pattern'}})};
   return {ok:true,json:async()=>({revision:'r1',projectHash:'hash',data:{...page,sourceId:ids[0]}})};
 }));
 const loader=startNoteLoader(domains,'');
 await vi.waitFor(()=>expect(domains.notePreviews.getSnapshot().errors[lanes[2]!.key]).toBe('Missing pattern'));
 expect(domains.notePreviews.getSnapshot().views.map(v=>v.lane)).toEqual(lanes.slice(0,2).map(lane=>lane.key));
 expect(requests).toEqual([['selected'],['visible','missing'],['visible'],['missing']]);
 loader.destroy();
});

test('scrolled note cache evicts old lanes and invalidates on revision change',async()=>{
 const domains=zoomedDomains(),p=model.parts.nodes[0]!;
 const nodes=Array.from({length:50},(_,i)=>({...p,key:`["pattern","p${i}"]`,id:`p${i}`}));
 const lanes=nodes.map(node=>({...model.parts.lanes[0]!,key:node.key,sources:[node.key]}));
 let current={...model,parts:{nodes,lanes,edges:[]}};
 domains.arrangement.set({status:'ready',value:current});
 const fetched:string[]=[];
 vi.stubGlobal('fetch',vi.fn(async(_url:string,options:RequestInit)=>{
  const {query}=JSON.parse(String(options.body));fetched.push(query.sourceId);
  return {ok:true,json:async()=>({revision:current.revision,projectHash:current.projectHash,data:{...page,sourceId:query.sourceId,notes:[]}})};
 }));
 const loader=startNoteLoader(domains,'');
 await vi.waitFor(()=>expect(domains.notes.getSnapshot().status).toBe('ready'));
 for(const lane of lanes.slice(1)){
  domains.previewLanes.set([lane.key]);
  await vi.waitFor(()=>expect(domains.notePreviews.getSnapshot().views[0]?.lane).toBe(lane.key),{interval:1});
 }
 expect(fetched).toHaveLength(50);
 domains.previewLanes.set([lanes[1]!.key]);
 await vi.waitFor(()=>expect(domains.notePreviews.getSnapshot().views[0]?.lane).toBe(lanes[1]!.key));
 expect(fetched.filter(id=>id==='p1')).toHaveLength(2);
 current={...current,revision:'r2',generation:2};domains.arrangement.set({status:'ready',value:current});
 await vi.waitFor(()=>expect(domains.notePreviews.getSnapshot().views[0]?.revision).toBe('r2'));
 expect(fetched.filter(id=>id==='p1')).toHaveLength(3);
 loader.destroy();
});

test('zoom reprojects cached notes without refetch or blank previews and retains overlap during expansion',async()=>{
 const domains=zoomedDomains(),lane=model.parts.lanes[0]!;
 domains.arrangement.set({status:'ready',value:model});domains.previewLanes.set([lane.key]);
 let release:(value:unknown)=>void=()=>{};
 const fetcher=vi.fn(async(_url:string,options:RequestInit)=>{
  const {query}=JSON.parse(String(options.body));
  if(query.endFrame>1440000)return new Promise(resolve=>{release=resolve;});
  return {ok:true,json:async()=>({revision:'r1',projectHash:'hash',data:page})};
 });
 vi.stubGlobal('fetch',fetcher);const loader=startNoteLoader(domains,'');
 await vi.waitFor(()=>expect(domains.notePreviews.getSnapshot().views).toHaveLength(1));
 const counts:number[]=[];const stop=domains.notePreviews.subscribe(()=>counts.push(domains.notePreviews.getSnapshot().views.length));
 const move=(start:number,end:number)=>domains.setPreferences({projects:{[model.projectPath]:{selection:lane.key,start,end}}});
 move(24000,120000);
 await vi.waitFor(()=>expect(domains.notePreviews.getSnapshot().views[0]?.end).toBe(120000));
 expect(domains.notes.getSnapshot().status).toBe('ready');expect(fetcher).toHaveBeenCalledTimes(1);
 move(0,1440000);await vi.waitFor(()=>expect(domains.notePreviews.getSnapshot().views[0]?.end).toBe(1440000));
 expect(fetcher).toHaveBeenCalledTimes(1);expect(counts).not.toContain(0);
 move(0,1920000);expect(fetcher).toHaveBeenCalledTimes(2);
 expect(domains.notePreviews.getSnapshot().views[0]?.notes).toHaveLength(1);expect(domains.notes.getSnapshot().status).toBe('ready');
 release({ok:true,json:async()=>({revision:'r1',projectHash:'hash',data:{...page,endFrame:1920000}})});
 await vi.waitFor(()=>expect(domains.notePreviews.getSnapshot().views[0]?.end).toBe(1920000));
 expect(counts).not.toContain(0);
 domains.arrangement.set({status:'ready',value:{...model,revision:'r2',generation:2}});
 expect(domains.notePreviews.getSnapshot().views).toEqual([]);expect(domains.notes.getSnapshot().status).toBe('loading');
 stop();loader.destroy();
});
