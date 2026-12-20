import {useCallback,useMemo,useState,useSyncExternalStore} from 'react';
import {ChevronLeft,ChevronRight,LocateFixed,LockKeyhole} from 'lucide-react';
import type {Arrangement} from '@/data/arrangement';
import {songName} from '@/data/song';
import type {LoopRange,Transport} from '@/transport/scheduler.js';

const idle=()=>()=>{};

// The three plots share a manual bar or follow the transport's current bar.
export function useInspection(model:Arrangement|undefined,passage:LoopRange|null,transport:Transport){
  const rate=model?.sampleRate??48000;
  // Match the section ruler. A release can extend the rendered grid past the song.
  const {duration,bars}=useMemo(()=>{
    const rendered=model?.durationFrames??0;
    const end=model?.spans.reduce((last,span)=>
      span.kind==='section'&&span.endFrame>span.startFrame?Math.max(last,span.endFrame):last,0);
    const duration=end?Math.min(end,rendered):rendered;
    const grid=model?.grid?.status==='ready'?model.grid.value.bars:undefined;
    return {duration,bars:grid?.filter(bar=>bar.startFrame<duration)};
  },[model]);
  const count=bars?.length??Math.ceil(duration/(3*rate));
  const indexAt=useMemo(()=> (seconds:number)=>{
    const frame=Math.round(seconds*rate);
    if(!bars)return Math.min(count-1,Math.floor(frame/(3*rate)));
    let low=0,high=bars.length-1;
    while(low<high){
      const mid=(low+high)>>>1;
      if(frame<bars[mid]!.endFrame)high=mid;else low=mid+1;
    }
    return low;
  },[bars,count,rate]);
  const [following,setFollowing]=useState(false);
  const [held,setHeld]=useState<number>();
  const playhead=useSyncExternalStore(following&&count>1?transport.subscribe:idle,()=>indexAt(transport.getSnapshot().position));
  const context=JSON.stringify([model?.projectPath,passage?.start,passage?.end]);
  const [focus,setFocus]=useState(()=>({context,index:indexAt(passage?.start??transport.getSnapshot().position)}));
  if(model&&context!==focus.context)setFocus({context,index:indexAt(passage?.start??transport.getSnapshot().position)});
  const index=Math.max(0,Math.min(count-1,following?held??playhead:focus.index));
  // Keep the inspected range stable until a loop gesture finishes.
  const hold=useCallback(()=>{
    setHeld(index);
    return ()=>setHeld(undefined);
  },[index]);
  function inspect(index:number){
    setFollowing(false);
    setFocus({context,index});
  }
  function range(i:number){
    const bar=bars?.[i];
    const start=bar?.startFrame??i*rate*3;
    return {start,end:Math.min(duration,bar?.endFrame??start+rate*3),bar};
  }
  const {start,end,bar}=range(index);
  const nextIndex=passage&&Math.round(passage.end*rate)<=end?indexAt(passage.start):index+1;
  const next=following&&nextIndex!==index&&nextIndex<count?range(nextIndex):undefined;
  const section=model?.spans.find(s=>s.kind==='section'&&s.startFrame<=start&&s.endFrame>start);
  return {start,end,bar,next,section:section&&songName(section.id),index,count,following,inspect,
    total:bars?.length?bars[bars.length-1]!.bar+1:count,
    hold:following?hold:undefined,
    toggleFollow:()=>following?inspect(index):setFollowing(true)};
}

export function Inspection({focus,title,source}:{
  focus:ReturnType<typeof useInspection>;title:string;source:string;
}){
  const {index,count,bar,section,following,inspect,toggleFollow}=focus;
  const unit=bar?'bar':'view';
  const label=(bar?'Bar '+(bar.bar+1):'View '+(index+1))+' of '+focus.total;
  const name=source==='master'?'Master mix':songName(source);
  return <div className="plot-inspection">
    <div className="plot-source" title={source+(section?' · '+section:'')}>
      <span>{name}</span>{section&&<> · {section}</>}
    </div>
    {count>0&&<div className="plot-navigation" role="group" aria-label={title+' inspection'}>
      <button type="button" aria-label={'Follow playhead in '+title} aria-pressed={following}
        title={following?'Stop following the playhead':'Follow the playhead across plots'}
        onClick={toggleFollow}>{following?<LockKeyhole/>:<LocateFixed/>}<span>Playhead</span></button>
      <button type="button" aria-label={'Previous '+unit+' for '+title} disabled={index===0}
        title={'Inspect previous '+unit} onClick={()=>inspect(index-1)}><ChevronLeft/></button>
      <span aria-live={following?'off':'polite'}>{label}</span>
      <button type="button" aria-label={'Next '+unit+' for '+title} disabled={index===count-1}
        title={'Inspect next '+unit} onClick={()=>inspect(index+1)}><ChevronRight/></button>
    </div>}
  </div>;
}
