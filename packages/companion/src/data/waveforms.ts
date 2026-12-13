import {waveformWindows} from './viewport';
import type {Arrangement,PartLane,PartNode} from './arrangement';
import type {Domains} from '../state/domains';
export interface Waveform {
 readonly kind:'clip'|'graph';readonly sourceId:string;readonly identity:string;readonly pcmHash:string|null;
 readonly binFrames?:readonly number[];
 readonly pages?:readonly {readonly start:number;readonly end:number;readonly identity:string;readonly pcmHash:string|null}[];
 readonly sampleRate:number;readonly start:number;readonly end:number;readonly bins:number;
 readonly channels:readonly (readonly (readonly [number,number])[])[];
}
export interface WaveformView {readonly projectPath:string;readonly revision:string;readonly generation:number;readonly lane:string;readonly start:number;readonly end:number;readonly sources:readonly Waveform[]}
export interface WaveformState {readonly views:readonly WaveformView[];readonly errors:Readonly<Record<string,string>>}
const record=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value);
const hash=(value:unknown):value is string=>typeof value==='string'&&/^sha256:[a-f0-9]{64}$/.test(value);
export function validateWaveform(value:unknown,model:Arrangement,source:PartNode,start:number,end:number,bins:number):Waveform{
 const invalid=()=>Error('The server returned invalid source waveform data.');
 if(!record(value)||value.version!=='companion-waveform-v1'||value.signal!=='authored-source-pre-routing-v1'||value.projectHash!==model.projectHash||value.kind!==source.kind||!['clip','graph'].includes(source.kind)||value.sourceId!==source.id||value.sampleRate!==model.sampleRate||value.startFrame!==start||value.endFrame!==end||value.bins!==bins||bins<1||bins>2048||bins>end-start||!hash(value.identity)||!hash(value.pcmHash)||!Array.isArray(value.channels)||value.channels.length!==2)throw invalid();
 const channels=value.channels.map(channel=>{
  if(!Array.isArray(channel)||channel.length!==bins)throw invalid();
  return Object.freeze(channel.map(pair=>{
   if(!Array.isArray(pair)||pair.length!==2||pair.some(v=>typeof v!=='number'||!Number.isFinite(v))||pair[0]>pair[1])throw invalid();
   return Object.freeze([pair[0],pair[1]]) as readonly [number,number];
  }));
 });
 return Object.freeze({kind:source.kind as 'clip'|'graph',sourceId:source.id,identity:value.identity,pcmHash:value.pcmHash,sampleRate:model.sampleRate,start,end,bins,channels:Object.freeze(channels),binFrames:Object.freeze(Array.from({length:bins+1},(_,index)=>start+Math.floor(index*(end-start)/bins)))});
}
/** Composite identity lists native page identities; it is not a new PCM hash. */
export function mergeWaveforms(pages:readonly Waveform[]):Waveform{
 const first=pages[0];if(!first)throw Error('Missing waveform pages.');if(pages.length===1)return first;
 let end=first.start,bins=0;
 for(const page of pages){if(page.start!==end||page.kind!==first.kind||page.sourceId!==first.sourceId||page.sampleRate!==first.sampleRate)throw Error('Waveform pages are not adjacent or compatible.');end=page.end;bins+=page.bins;}
 if(bins>1024||pages.length>256)throw Error('Combined waveform exceeds its display bound.');
 return Object.freeze({...first,end,bins,identity:'pages:'+JSON.stringify(pages.map(page=>page.identity)),pcmHash:null,
  pages:Object.freeze(pages.map(page=>Object.freeze({start:page.start,end:page.end,identity:page.identity,pcmHash:page.pcmHash}))),
  channels:Object.freeze([0,1].map(channel=>Object.freeze(pages.flatMap(page=>page.channels[channel]!)))),
  binFrames:Object.freeze([...pages.flatMap(page=>(page.binFrames??Array.from({length:page.bins+1},(_,i)=>page.start+Math.floor(i*(page.end-page.start)/page.bins))).slice(0,-1)),end])});
}
/** Driven by the session music-data coordinator, after its note queries finish. */
export function createWaveformData(domains:Domains,basePath:string){
 const cache=new Map<string,Waveform>();let closed=false;
 const preparationWaits=new Set<()=>void>();
 function waitForInitialOwner(signal:AbortSignal):Promise<void>|undefined{
  const preparing=()=>{const mix=domains.mixView.getSnapshot();return mix.status==='loading'&&!mix.accepted;};
  if(!preparing())return;
  // Initial source PCM inspection must not compete with native playback-owner
  // preparation. Cached views and ordinary listening adjustments never wait.
  return new Promise<void>((resolve,reject)=>{
   let unsubscribe=()=>{};
   const finish=(error?:Error)=>{unsubscribe();signal.removeEventListener('abort',cancel);preparationWaits.delete(cancel);error?reject(error):resolve();};
   const cancel=()=>finish(new DOMException('Aborted','AbortError'));
   const changed=()=>{if(!preparing())finish();};
   unsubscribe=domains.mixView.subscribe(changed);preparationWaits.add(cancel);signal.addEventListener('abort',cancel,{once:true});
   if(closed||signal.aborted)cancel();else changed();
  });
 }
 function reset(){domains.waveforms.set({views:[],errors:{}});}
 function clear(){cache.clear();reset();}
 async function load(model:Arrangement,lanes:readonly PartLane[],start:number,end:number,request:AbortController,force:boolean){
  if(closed)return;domains.waveforms.set({views:[],errors:{}});
  const views:WaveformView[]=[],errors:Record<string,string>={},admitted=new Set<string>(),fresh=new Set<string>();
  let publishedViews=0,publishedErrors=0;
  const publish=()=>{
   request.signal.throwIfAborted();if(closed)return;
   if(views.length===publishedViews&&Object.keys(errors).length===publishedErrors)return;
   publishedViews=views.length;publishedErrors=Object.keys(errors).length;
   domains.waveforms.set({views:Object.freeze([...views]),errors:Object.freeze({...errors})});
  };
  const nodes=new Map(model.parts.nodes.map(node=>[node.key,node])),bins=Math.min(1024,end-start);
  for(const lane of lanes){
   try{
    request.signal.throwIfAborted();
    const sources:Waveform[]=[];
    for(const key of [...new Set(lane.sources)]){
     const source=nodes.get(key);if(!source||!['clip','graph'].includes(source.kind))continue;
     if(!admitted.has(key)&&admitted.size>=32)throw Error('Waveform view exceeds 32 audio sources. Select a part with fewer audio sources.');
     admitted.add(key);
     // A metadata-only generation does not change native source PCM. Published
     // views still bind the current generation; cached bins bind audio identity.
     const identity=JSON.stringify([model.projectPath,model.projectHash,model.revision,model.sampleRate,key,start,end,bins]);
     let wave=force&&!fresh.has(identity)?undefined:cache.get(identity);
     if(!wave){
      // Flush completed lanes before native work, but publish a run of cache
      // hits together instead of synchronously rerendering once per lane.
      publish();
      const preparation=waitForInitialOwner(request.signal);if(preparation)await preparation;
      request.signal.throwIfAborted();if(closed)return;
      const pages:Waveform[]=[];
      for(const window of waveformWindows(start,end,model.sampleRate,bins)){
      for(let attempt=0;;attempt++){
       request.signal.throwIfAborted();
       const response=await fetch(`${basePath}/api/metadata/waveform`,{method:'POST',credentials:'same-origin',signal:request.signal,headers:{'Content-Type':'application/json'},body:JSON.stringify({revision:model.revision,query:{kind:source.kind,sourceId:source.id,startFrame:window.start,endFrame:window.end,bins:window.bins}})});
       const body=await response.json();request.signal.throwIfAborted();
       if(!response.ok){
        if(body.error?.code==='RESOURCE_LIMIT'&&attempt<3){await new Promise<void>((resolve,reject)=>{const abort=()=>{clearTimeout(timer);reject(new DOMException('Aborted','AbortError'));};const timer=setTimeout(()=>{request.signal.removeEventListener('abort',abort);resolve();},150*2**attempt);request.signal.addEventListener('abort',abort,{once:true});if(request.signal.aborted)abort();});continue;}
        throw Error(body.error?.message??'Source waveform is unavailable.');
       }
       if(!record(body)||body.projectHash!==model.projectHash||body.revision!==model.revision)throw Error('Source waveform revision does not match.');
       pages.push(validateWaveform(body.data,model,source,window.start,window.end,window.bins));break;
      }
      }
      wave=mergeWaveforms(pages);
     }
     cache.delete(identity);cache.set(identity,wave);fresh.add(identity);
     while(cache.size>32)cache.delete(cache.keys().next().value!);
     sources.push(wave);
    }
    views.push(Object.freeze({projectPath:model.projectPath,revision:model.revision,generation:model.generation,lane:lane.key,start,end,sources:Object.freeze(sources)}));
   }catch(error){request.signal.throwIfAborted();errors[lane.key]=error instanceof Error?error.message:String(error);}
   request.signal.throwIfAborted();if(closed)return;
  }
  publish();
 }
 return {load,reset,clear,destroy:()=>{closed=true;for(const cancel of preparationWaits)cancel();clear();}};
}
