import {useEffect,useMemo,useState} from 'react';
import {scopeSources,type CanvasLayout} from '../../../../sdk/src/canvas';
import type {Arrangement} from '@/data/arrangement';
import type {FrameRange} from '@/music/timeline';

export interface Signal {
  min:number[];
  max:number[];
  rms:number[];
  spectrum:number[];
}
type Results=Map<string,Signal|string>;
const record=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const series=(v:unknown,count:number,lo:number,hi:number):v is number[]=>
  Array.isArray(v)&&v.length===count&&v.every(x=>Number.isFinite(x)&&x>=lo&&x<=hi);
interface Query {source:string;kind:string;startFrame:number;endFrame:number}

export function readSignal(body:unknown,model:Arrangement,query:Query):Signal {
  if(record(body)&&body.ok===true&&body.revision===model.revision&&body.projectHash===model.projectHash){
    const d=body.data;
    if(record(d)&&d.source===query.source&&d.kind===query.kind&&d.startFrame===query.startFrame&&d.endFrame===query.endFrame
      &&series(d.min,256,-Infinity,0)&&series(d.max,256,0,Infinity)&&series(d.rms,256,0,Infinity)&&series(d.spectrum,64,-90,0)){
      return {min:d.min,max:d.max,rms:d.rms,spectrum:d.spectrum};
    }
  }
  throw Error('Could not read this sound');
}

// The visual is optional. Give playback and note queries a head start, then
// inspect each distinct target once, serially, even if several plots use it.
async function request(base:string,model:Arrangement,query:Query,signal:AbortSignal){
  for(let i=0;;i++){
    signal.throwIfAborted();
    const response=await fetch(base+'/api/metadata/scope',{
      method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({revision:model.revision,query}),signal,
    });
    const body=await response.json();
    if(response.ok)return readSignal(body,model,query);
    // A cold native reader can hit the server time limit under load. Retry
    // that transient failure once, only while this exact plot is current.
    const code=body.error?.code;
    const retryRead=i===0&&(code==='CANCELLED'||code==='NATIVE_SESSION_CLOSED');
    if(signal.aborted||i===3||(!retryRead&&code!=='RESOURCE_LIMIT'))throw Error('Sound unavailable');
    await new Promise(resolve=>setTimeout(resolve,150*2**i));
  }
}

// Very slow bars may exceed the three-second scope limit. Read only the
// inspected bar, in equal slices so the plot keeps a uniform time scale.
async function readBar(base:string,model:Arrangement,query:Query,signal:AbortSignal){
  const {startFrame,endFrame}=query;
  const frames=endFrame-startFrame;
  const count=Math.ceil(frames/(3*model.sampleRate));
  if(count<=1)return request(base,model,query,signal);
  const parts:Signal[]=[];
  const edge=(i:number)=>startFrame+Math.floor(frames*i/count);
  for(let i=0;i<count;i++){
    parts.push(await request(base,model,{...query,startFrame:edge(i),endFrame:edge(i+1)},signal));
  }
  return {
    min:parts.flatMap(p=>p.min),max:parts.flatMap(p=>p.max),rms:parts.flatMap(p=>p.rms),
    spectrum:parts[0]!.spectrum.map((_,i)=>Math.max(...parts.map(p=>p.spectrum[i]!))),
  };
}

export function useSignals(base:string,model:Arrangement|undefined,layout:CanvasLayout|undefined,
  startFrame:number,endFrame:number,ready:boolean,next?:FrameRange) {
  const sources=useMemo(()=>Array.from(scopeSources(layout)),[layout]);
  const key=JSON.stringify([base,model?.projectPath,model?.projectHash,model?.revision,model?.generation,sources]);
  const identity=key+':'+startFrame+':'+endFrame;
  const [cache,setCache]=useState(()=>new Map<string,Results>());
  const nextStart=next?.start,nextEnd=next?.end;
  useEffect(()=>{
    if(!ready||!model||!sources.length||endFrame<=startFrame)return;
    const controller=new AbortController();
    const load=async(startFrame:number,endFrame:number)=>{
      const id=key+':'+startFrame+':'+endFrame;
      const data=new Map(cache.get(id));
      for(const source of sources) {
        if(typeof data.get(source)==='object')continue;
        const matches=model.parts.nodes.filter(node=>node.id===source&&node.kind!=='master');
        const kind=source==='master'?'master':matches.length===1?matches[0]!.kind:null;
        try {
          const result=kind?await readBar(base,model,{kind,source,startFrame,endFrame},controller.signal):'Check the source ID';
          if(!controller.signal.aborted)data.set(source,result);
        } catch {
          if(!controller.signal.aborted)data.set(source,'Sound unavailable');
        }
        if(controller.signal.aborted)return;
        const snapshot=new Map(data);
        setCache(previous=>{
          const updated=new Map(previous);
          updated.set(id,snapshot);
          // Reuse short loops without retaining plots for the whole song.
          if(updated.size>8){
            // Reading ahead must never evict the bar currently on screen.
            const oldest=Array.from(updated.keys()).find(entry=>entry!==identity)!;
            updated.delete(oldest);
          }
          return updated;
        });
      }
    };
    // The server admits one scope request at a time. Finish the current
    // plots before reading ahead so a bar change can use them immediately.
    const timer=setTimeout(async()=>{
      await load(startFrame,endFrame);
      if(!controller.signal.aborted&&nextStart!==undefined&&nextEnd!==undefined){
        await load(nextStart,nextEnd);
      }
    },nextStart===undefined?180:0);
    return ()=>{clearTimeout(timer);controller.abort();};
  },[key,base,model,ready,startFrame,endFrame,nextStart,nextEnd]);
  return cache.get(identity);
}
