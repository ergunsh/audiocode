import {useEffect,useId,useLayoutEffect,useState} from 'react';
import {adjacentBoundary,snappedLoop,type FrameRange} from '@/music/timeline';
import {interval,loopTime,RangeTint,useLoopDrag,visibleLoop} from '../transport/LoopSelection';
import type {LoopRange,Transport} from '@/transport/scheduler.js';

// Keep the passage that supplied the plot while listening to a smaller
// interval. The transport remains the only source of the actual loop.
export function useWaveformLoop(transport:Transport,loop:LoopRange|null,songDuration=transport.getSnapshot().duration){
  const [saved,remember]=useState<{range:LoopRange;passage:LoopRange|null}>();
  const selected=saved&&loop?.start===saved.range.start&&loop.end===saved.range.end?saved:undefined;
  useEffect(()=>{if(saved&&!selected)remember(undefined);},[saved,selected]);
  const passage=selected?selected.passage:loop;
  function select(range:LoopRange){
    const state=transport.getSnapshot();
    if(!state.ready||state.loop!==loop||range.end>state.duration)return;
    remember(passage?.start===range.start&&passage.end===range.end?undefined:{range,passage});
    transport.setLoop(range,{playFromStart:true});
  }
  function restore(){
    const state=transport.getSnapshot();
    if(!selected||!state.ready||state.loop!==loop)return;
    transport.setLoop(passage&&passage.end<=state.duration?passage:null);
    remember(undefined);
  }
  function exit(){
    const state=transport.getSnapshot();
    if(state.ready&&loop&&state.loop===loop)transport.setLoop(null);
  }
  return {passage,selection:selected?.range,select,restore,exit,loop,songDuration};
}

export type WaveformControl=ReturnType<typeof useWaveformLoop>;

export const loopHint=(selection?:LoopRange)=>selection?'Drag to change loop':'Drag to loop';

export function WaveformLoop({control,title,from,to,rate,boundaries,hold}:{
  control:WaveformControl;title:string;from:number;to:number;rate:number;boundaries?:number[];
  hold?:()=>()=>void;
}){
  const description=useId();
  const [cursor,setCursor]=useState(from);
  const [anchor,setAnchor]=useState<number>();
  const snap=boundaries?(a:number,b:number)=>snappedLoop(boundaries,a,b):undefined;
  const [pressed,setPressed]=useState(false);
  const drag=useLoopDrag({from,to,snap,onSelect:commit,onStart:frame=>{
    setPressed(true);
    setAnchor(undefined);
    setCursor(frame);
  }});
  const selecting=pressed||anchor!==undefined;
  useLayoutEffect(()=>{if(selecting)return hold?.();},[selecting,hold]);
  const {selection}=control;
  const draft=drag.preview??(anchor===undefined?null:interval(anchor,cursor));
  const range=draft??visibleLoop(control.loop,from,to,rate,Math.round(control.songDuration*rate));
  const percent=(frames:number)=>100*frames/(to-from)+'%';
  const seconds=(frame:number)=>(frame/rate).toFixed(3);
  function cancel(){
    drag.cancel();
    setPressed(false);
    setAnchor(undefined);
  }
  function commit(value:FrameRange){
    cancel();
    setCursor(value.start);
    control.select({start:value.start/rate,end:value.end/rate});
  }
  return <>
    <div role="slider" className="wave-selector" tabIndex={0} aria-label={title+' loop'}
      aria-describedby={description} aria-valuemin={from/rate} aria-valuemax={to/rate}
      aria-valuenow={cursor/rate} aria-valuetext={seconds(cursor)+' seconds'+
        (range?', loop '+seconds(range.start)+' to '+seconds(range.end)+' seconds':'')}
      {...drag.handlers}
      onPointerUpCapture={()=>setPressed(false)}
      onPointerCancelCapture={()=>setPressed(false)}
      onLostPointerCapture={event=>{setPressed(false);drag.handlers.onLostPointerCapture(event);}}
      onBlur={cancel}
      onDoubleClick={()=>{cancel();control.exit();}}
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
      {range&&<RangeTint range={range} from={from} to={to}/>}
      <span className="wave-caret" style={{left:percent(cursor-from)}}/>
      <span className="wave-hint" aria-hidden="true">{draft?
        loopTime({start:draft.start/rate,end:draft.end/rate}):loopHint(selection)}</span>
    </div>
    <span className="sr-only" id={description}>Drag to loop the mix. Double-click to exit the loop. Move with the arrow keys, hold Shift to
      select and press Enter to play. Escape cancels a selection or restores the previous passage.</span>
  </>;
}
