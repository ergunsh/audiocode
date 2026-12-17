import {useMemo,useState,useSyncExternalStore} from 'react';
import {ChevronLeft,ChevronRight,LocateFixed} from 'lucide-react';
import type {Arrangement} from '@/data/arrangement';
import {songName} from '@/data/song';
import type {LoopRange,Transport} from '@/transport/scheduler.js';

const idle=()=>()=>{};

// A new passage suggests a starting bar. The clock moves the playhead, but
// only an explicit navigation action changes the bar being inspected.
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
  const playhead=useSyncExternalStore(count>1?transport.subscribe:idle,()=>indexAt(transport.getSnapshot().position));
  const context=JSON.stringify([model?.projectPath,passage?.start,passage?.end]);
  const [focus,setFocus]=useState(()=>({context,index:indexAt(passage?.start??transport.getSnapshot().position)}));
  if(model&&context!==focus.context)setFocus({context,index:indexAt(passage?.start??transport.getSnapshot().position)});
  const index=Math.max(0,Math.min(count-1,focus.index));
  const bar=bars?.[index];
  const start=bar?.startFrame??index*rate*3;
  const end=Math.min(duration,bar?.endFrame??start+rate*3);
  const section=model?.spans.find(s=>s.kind==='section'&&s.startFrame<=start&&s.endFrame>start);
  return {start,end,bar,section:section&&songName(section.id),index,count,playhead,
    total:bars?.length?bars[bars.length-1]!.bar+1:count,
    inspect:(index:number)=>setFocus({context,index})};
}

export function Inspection({focus,title,source}:{
  focus:ReturnType<typeof useInspection>;title:string;source:string;
}){
  const {index,count,bar,section,playhead,inspect}=focus;
  const unit=bar?'bar':'view';
  const label=(bar?'Bar '+(bar.bar+1):'View '+(index+1))+' of '+focus.total;
  const name=source==='master'?'Master mix':songName(source);
  return <div className="plot-inspection">
    <div className="plot-source" title={source+(section?' · '+section:'')}>
      <span>{name}</span>{section&&<> · {section}</>}
    </div>
    {count>0&&<div className="plot-navigation" role="group" aria-label={title+' inspection'}>
      <button type="button" aria-label={'Show playhead in '+title} disabled={playhead===index}
        title={playhead===index?'Playhead in view':'Show playhead · '+unit+' '+(playhead+1)}
        onClick={()=>inspect(playhead)}><LocateFixed/>{playhead!==index&&<span>Playhead</span>}</button>
      <button type="button" aria-label={'Previous '+unit+' for '+title} disabled={index===0}
        title={'Inspect previous '+unit} onClick={()=>inspect(index-1)}><ChevronLeft/></button>
      <span aria-live="polite">{label}</span>
      <button type="button" aria-label={'Next '+unit+' for '+title} disabled={index===count-1}
        title={'Inspect next '+unit} onClick={()=>inspect(index+1)}><ChevronRight/></button>
    </div>}
  </div>;
}
