import {validateGrid,type GridState} from './grid';
import type { Transport } from "../transport/scheduler.js";
import type { Domains } from '../state/domains';
export type IdentityOrigin = {readonly kind:"authored"|"derived";readonly authoredId:string}|{readonly kind:"generated"|"implicit"};
export interface PartNode {readonly rootId?:string;readonly rootOrigins?:readonly IdentityOrigin[];readonly origins:readonly IdentityOrigin[];readonly key:string;readonly kind:'master'|'bus'|'pattern'|'clip'|'graph';readonly id:string;readonly audiblePath:boolean;readonly directToMaster:boolean}
export interface PartLane {readonly key:string;readonly role:'part'|'return';readonly sources:readonly string[];readonly noteData:'available'|'unavailable'}
export interface PartEdge {readonly from:string;readonly to:string;readonly role:'input'|'send'|'detector';readonly preFader?:boolean}
export interface Parts {readonly nodes:readonly PartNode[];readonly edges:readonly PartEdge[];readonly lanes:readonly PartLane[]}
export interface Coordinate {readonly numerator:string;readonly denominator:string}
export interface Span {readonly ordinal:number;readonly kind:'section'|'pattern'|'clip';readonly id:string;readonly startFrame:number;readonly endFrame:number;readonly startBars:Coordinate;readonly endBars:Coordinate}
export interface Arrangement {readonly grid?:GridState;readonly projectPath:string;readonly projectHash:string;readonly revision:string;readonly generation:number;readonly sampleRate:number;readonly durationFrames:number;readonly parts:Parts;readonly spans:readonly Span[];readonly graphExtentFromPreparedPlan:boolean}
export type ArrangementState = {readonly status:'idle'|'loading'} | {readonly status:'error';readonly message:string} | {readonly status:'ready';readonly value:Arrangement};
const record=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const integer=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0;
const text=(v:unknown):v is string=>typeof v==='string'&&v.length>0&&v.length<=1024;
const origins=(value:unknown):value is readonly IdentityOrigin[]=>Array.isArray(value)&&value.length>0&&value.every(o=>record(o)&&(['generated','implicit'].includes(String(o.kind))||['authored','derived'].includes(String(o.kind))&&text(o.authoredId)));
const invalid=()=>new Error('The server returned invalid arrangement metadata.');
export function validateParts(value:unknown,hash:string):Parts {
  if(!record(value)||value.version!=='companion-parts-v1'||value.projectHash!==hash||!Array.isArray(value.nodes)||value.nodes.length>4096||!Array.isArray(value.edges)||value.edges.length>16384||!Array.isArray(value.lanes)||value.lanes.length>4096)throw invalid();
  const keys=new Set<string>();
  for(const node of value.nodes){if(!record(node)||!text(node.key)||!text(node.id)||!['master','bus','pattern','clip','graph'].includes(String(node.kind))||typeof node.audiblePath!=='boolean'||typeof node.directToMaster!=='boolean'||node.key!==JSON.stringify([node.kind,node.id])||!origins(node.origins)||(node.kind==='graph'&&(!text(node.rootId)||!origins(node.rootOrigins)))||keys.has(node.key))throw invalid();keys.add(node.key);}
  const lanes=new Set<string>();
  for(const lane of value.lanes){if(!record(lane)||!text(lane.key)||!keys.has(lane.key)||lanes.has(lane.key)||!['part','return'].includes(String(lane.role))||!['available','unavailable'].includes(String(lane.noteData))||!Array.isArray(lane.sources)||lane.sources.length>4096||!lane.sources.every(s=>typeof s==='string'&&keys.has(s)))throw invalid();lanes.add(lane.key);}
  for(const edge of value.edges)if(!record(edge)||!text(edge.from)||!text(edge.to)||!keys.has(edge.from)||!keys.has(edge.to)||!['input','send','detector'].includes(String(edge.role))||(edge.preFader!==undefined&&typeof edge.preFader!=='boolean'))throw invalid();
  return Object.freeze({nodes:Object.freeze(value.nodes.map(n=>Object.freeze({...n}))),edges:Object.freeze(value.edges.map(e=>Object.freeze({...e}))),lanes:Object.freeze(value.lanes.map(l=>Object.freeze({...l,sources:Object.freeze([...l.sources])})))}) as Parts;
}
function coordinate(value:unknown):value is Coordinate{return record(value)&&typeof value.numerator==='string'&&/^-?\d{1,20}$/.test(value.numerator)&&typeof value.denominator==='string'&&/^\d{1,20}$/.test(value.denominator)&&BigInt(value.denominator)>0n;}
export function validateTimeline(value:unknown,hash:string,rate:number,offset:number,end:number):{spans:readonly Span[];nextOffset:number|null;graphExtentFromPreparedPlan:boolean} {
  if(!record(value)||value.version!=='companion-timeline-v1'||value.projectHash!==hash||value.sampleRate!==rate||value.offset!==offset||value.startFrame!==0||value.endFrame!==end||typeof value.graphExtentFromPreparedPlan!=='boolean'||!Array.isArray(value.spans)||value.spans.length>512||!(value.nextOffset===null||integer(value.nextOffset)&&value.nextOffset===offset+512&&value.nextOffset<=65536))throw invalid();
  for(const span of value.spans)if(!record(span)||!integer(span.ordinal)||!text(span.id)||!['section','pattern','clip'].includes(String(span.kind))||!integer(span.startFrame)||!integer(span.endFrame)||span.endFrame<span.startFrame||!coordinate(span.startBars)||!coordinate(span.endBars))throw invalid();
  return {spans:Object.freeze(value.spans.map(s=>Object.freeze({...s}))) as readonly Span[],nextOffset:value.nextOffset as number|null,graphExtentFromPreparedPlan:value.graphExtentFromPreparedPlan};
}

/** One data owner per selected session, independent of React mounts. */
export function startArrangementLoader(domains:Domains,basePath:string,transport?: Pick<Transport,"getSnapshot"|"subscribe">) {
  let controller:AbortController|undefined,key='',closed=false;
  async function load(force=false) {
    const source=domains.authored.getSnapshot();
    if(!source||source.buildStatus!=='ready'||closed)return;
    const nextKey=JSON.stringify([source.projectPath,source.projectHash,source.revision,source.generation]);
    if(!force&&key===nextKey)return;key=nextKey;controller?.abort();
    const request=new AbortController();controller=request;domains.arrangement.set({status:'loading'});
    const query=async(kind:string,input:unknown):Promise<Record<string,unknown>>=>{
      for(let attempt=0;;attempt++){
        request.signal.throwIfAborted();
        const response=await fetch(`${basePath}/api/metadata/${kind}`,{method:'POST',credentials:'same-origin',signal:request.signal,headers:{'Content-Type':'application/json'},body:JSON.stringify({revision:source.revision,query:input})});
        const body=await response.json();request.signal.throwIfAborted();
        if(!response.ok){
          if(body.error?.code==='RESOURCE_LIMIT'&&attempt<3){await new Promise<void>((resolve,reject)=>{const abort=()=>{clearTimeout(timer);reject(new DOMException('Aborted','AbortError'));};const timer=setTimeout(()=>{request.signal.removeEventListener('abort',abort);resolve();},150*2**attempt);request.signal.addEventListener('abort',abort,{once:true});if(request.signal.aborted)abort();});continue;}
          throw Error(body.error?.message??'Arrangement data is unavailable.');
        }
        if(!record(body)||body.projectHash!==source.projectHash||body.revision!==source.revision||!record(body.data))throw invalid();
        return body.data;
      }
    };
    try{
      // Give playback priority over a complete parts/timeline/grid projection.
      // During a gesture only the settled revision needs a new visual model.
      // An interrupted handoff must not strand the arrangement in loading.
      if (!force && source.canvas && transport?.getSnapshot().playing) {
        await new Promise<void>(resolve => {
          const finish = () => {
            clearTimeout(timer);
            unsubscribe();
            request.signal.removeEventListener('abort',finish);
            resolve();
          };
          let timer = setTimeout(finish, 1000);
          let settled = false;
          const ready = () => {
            const playback = transport.getSnapshot();
            if (settled || (playback.playing && playback.revision !== source.revision)) return;
            settled = true;
            clearTimeout(timer);
            timer = setTimeout(finish, playback.playing ? 180 : 0);
          };
          const unsubscribe = transport.subscribe(ready);
          request.signal.addEventListener('abort',finish,{once:true});
          ready();
        });
        request.signal.throwIfAborted();
      }
      const parts=validateParts((await query('parts',{})).parts,source.projectHash);
      const durationFrames=Math.round(source.durationSeconds*source.sampleRate);
      if(!Number.isSafeInteger(durationFrames)||durationFrames<=0)throw invalid();
      const spans:Span[]=[];let offset:number|null=0,graphExtentFromPreparedPlan=false;
      do{
        const page=validateTimeline(await query('timeline',{startFrame:0,endFrame:durationFrames,offset,limit:512}),source.projectHash,source.sampleRate,offset,durationFrames);
        spans.push(...page.spans);if(spans.length>65536)throw Error('Arrangement exceeds the 65536-region view limit.');
        graphExtentFromPreparedPlan=page.graphExtentFromPreparedPlan;offset=page.nextOffset;
      }while(offset!==null);
      let grid:GridState;
      try{grid={status:'ready',value:validateGrid(await query('grid',{startFrame:0,endFrame:durationFrames}),source.projectHash,source.sampleRate,0,durationFrames)};}catch(error){request.signal.throwIfAborted();grid={status:'error',message:error instanceof Error?error.message:String(error)};}
      if(!closed&&!request.signal.aborted&&controller===request){domains.initializeProjectView(source.projectPath,durationFrames);domains.arrangement.set({status:'ready',value:Object.freeze({projectPath:source.projectPath,projectHash:source.projectHash,revision:source.revision,generation:source.generation,sampleRate:source.sampleRate,durationFrames,parts,grid,spans:Object.freeze(spans),graphExtentFromPreparedPlan})});}
    }catch(error){if(!closed&&!request.signal.aborted&&controller===request)domains.arrangement.set({status:'error',message:error instanceof Error?error.message:String(error)});}
  }
  const unsubscribe=domains.authored.subscribe(()=>void load());void load();
  return {refresh:()=>void load(true),destroy:()=>{closed=true;controller?.abort();unsubscribe();domains.arrangement.set({status:'idle'});}};
}
