import {useEffect,useId,useState} from 'react';
import {adjacentBoundary,snappedLoop,type FrameRange} from '@/music/timeline';
import {interval,useLoopDrag,visibleLoop} from '../transport/LoopSelection';
import type {LoopRange,Transport} from '@/transport/scheduler.js';

// Keep the passage that supplied the plot while listening to a smaller
// interval. The transport remains the only source of the actual loop.
export function useWaveformLoop(transport:Transport,loop:LoopRange|null){
  const [saved,remember]=useState<{range:LoopRange;passage:LoopRange|null}>();
  const selected=saved&&loop?.start===saved.range.start&&loop.end===saved.range.end?saved:undefined;
  useEffect(()=>{if(saved&&!selected)remember(undefined);},[saved,selected]);
  const passage=selected?selected.passage:loop;
  function select(range:LoopRange){
    const state=transport.getSnapshot();
    if(!state.ready||state.loop!==loop||range.end>state.duration)return;
    remember({range,passage});
    transport.setLoop(range,{playFromStart:true});
  }
  function restore(){
    const state=transport.getSnapshot();
    if(!selected||!state.ready||state.loop!==loop)return;
    transport.setLoop(passage&&passage.end<=state.duration?passage:null);
    remember(undefined);
  }
  return {passage,selection:selected?.range,select,restore};
}

export type WaveformControl=ReturnType<typeof useWaveformLoop>;

export const loopHint=(selection?:LoopRange)=>selection?'Drag to change loop':'Drag to loop';

export function WaveformLoop({control,title,from,to,rate,boundaries}:{
  control:WaveformControl;title:string;from:number;to:number;rate:number;boundaries?:number[];
}){
  const description=useId();
  const [cursor,setCursor]=useState(from);
  const [anchor,setAnchor]=useState<number>();
  const snap=boundaries?(a:number,b:number)=>snappedLoop(boundaries,a,b):undefined;
  const drag=useLoopDrag({from,to,snap,onSelect:commit,onStart:frame=>{setAnchor(undefined);setCursor(frame);}});
  const {selection}=control;
  const draft=drag.preview??(anchor===undefined?null:interval(anchor,cursor));
  const active=visibleLoop(selection??(boundaries?control.passage:null),from,to,rate);
  const range=draft??(active&&(selection||active.start>from||active.end<to)?active:null);
  const percent=(frames:number)=>100*frames/(to-from)+'%';
  const seconds=(frame:number)=>((frame-from)/rate).toFixed(3);
  function cancel(){
    drag.cancel();
    setAnchor(undefined);
  }
  function commit(value:FrameRange){
    cancel();
    setCursor(value.start);
    control.select({start:value.start/rate,end:value.end/rate});
  }
  return <>
    <div role="slider" className="wave-selector" tabIndex={0} aria-label={title+' loop'}
      aria-describedby={description} aria-valuemin={0} aria-valuemax={(to-from)/rate}
      aria-valuenow={(cursor-from)/rate} aria-valuetext={seconds(cursor)+' seconds'+
        (range?', loop '+seconds(range.start)+' to '+seconds(range.end)+' seconds':'')}
      {...drag.handlers}
      onBlur={cancel}
      onDoubleClick={control.restore}
      onKeyDown={event=>{
        if(event.key==='Escape'){
          event.preventDefault();
          if(drag.isDragging()||anchor!==undefined)cancel();else control.restore();
          return;
        }
        if(drag.isDragging())return;
        if(event.key==='Enter'&&draft){event.preventDefault();commit(draft);return;}
        const move=(direction:number)=>boundaries?adjacentBoundary(boundaries,cursor,direction):
          cursor+direction*Math.max(1,Math.round((to-from)/64));
        const next=event.key==='Home'?from:event.key==='End'?to:
          event.key==='ArrowLeft'?move(-1):event.key==='ArrowRight'?move(1):null;
        if(next===null)return;
        event.preventDefault();
        setAnchor(event.shiftKey?anchor??cursor:undefined);
        setCursor(Math.max(from,Math.min(to,next)));
      }}>
      {range&&<span className="wave-range" style={{left:percent(range.start-from),width:percent(range.end-range.start)}}/>}
      <span className="wave-caret" style={{left:percent(cursor-from)}}/>
      <span className="wave-hint" aria-hidden="true">{draft?
        seconds(draft.start)+'–'+seconds(draft.end)+' s':loopHint(selection)}</span>
    </div>
    <span className="sr-only" id={description}>Drag to loop the mix. Move with the arrow keys, hold Shift to
      select and press Enter to play. Escape cancels a selection or restores the previous passage.</span>
  </>;
}
