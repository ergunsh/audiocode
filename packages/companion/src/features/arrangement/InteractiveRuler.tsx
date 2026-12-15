import {useEffect,useId,useMemo,useRef,useState} from 'react';
import type {MusicalGrid} from '@/data/grid';
import type {Transport} from '@/transport/scheduler.js';
import {adjacentBoundary,snappedLoop,timelineBoundaries,type FrameRange} from '@/music/timeline';
import {useLoopDrag,useLoopState,playSelection} from '../transport/LoopSelection';
import {MusicalRuler} from './MusicalRuler';
export function InteractiveRuler({grid,start,end,duration,rate,width,revision,transport}:{grid:MusicalGrid;start:number;end:number;duration:number;rate:number;width:number;revision:string;transport:Transport}){
 const boundaries=useMemo(()=>timelineBoundaries(grid,duration),[grid,duration]);
 const {ready:enabled,loop}=useLoopState(transport,revision);
 const [cursor,setCursor]=useState(start);
 const keyboardAnchor=useRef<number|null>(null);
 const pending=useRef<ReturnType<typeof setTimeout>|null>(null),description=useId();
 const cancelClick=()=>{if(pending.current!==null)clearTimeout(pending.current);pending.current=null;};
 useEffect(()=>()=>{if(pending.current!==null)clearTimeout(pending.current);},[]);
 useEffect(()=>{cancelClick();keyboardAnchor.current=null;},[start,end,enabled,revision]);
 const seek=(frame:number)=>{setCursor(frame);keyboardAnchor.current=null;void transport.seek(frame/rate);};
 const commit=(range:FrameRange)=>{transport.setLoop({start:range.start/rate,end:range.end/rate});};
 const drag=useLoopDrag({
   from:start,to:end,enabled,revision,
   snap:(anchor,frame)=>snappedLoop(boundaries,anchor,frame),
   onStart:()=>{cancelClick();keyboardAnchor.current=null;},
   onTap:frame=>{
     setCursor(frame);
     pending.current=setTimeout(()=>{pending.current=null;seek(frame);},250);
   },
   onSelect:range=>playSelection(transport,revision,range,rate),
 });
 function clearLoop(){
   cancelClick();
   keyboardAnchor.current=null;
   drag.cancel();
   transport.setLoop(null);
 }
 const visible=drag.preview??(loop?{start:Math.round(loop.start*rate),end:Math.round(loop.end*rate)}:null);
 const left=visible?Math.max(start,visible.start):0,right=visible?Math.min(end,visible.end):0;
 return <div className="interactive-ruler" style={{width,flex:'0 0 auto'}} role="slider" tabIndex={enabled?0:-1} aria-disabled={!enabled} aria-label="Timeline position" aria-describedby={description} aria-valuemin={0} aria-valuemax={duration/rate} aria-valuenow={cursor/rate} aria-valuetext={`${(cursor/rate).toFixed(3)} seconds${loop?`; loop ${loop.start.toFixed(3)}–${loop.end.toFixed(3)} seconds`:''}`}
 onFocus={()=>setCursor(Math.max(0,Math.min(duration,Math.round(transport.currentTime()*rate))))}
 {...drag.handlers}
 onDoubleClick={()=>{if(enabled)clearLoop();}}
 onKeyDown={event=>{
   if(!enabled)return;
   const direction=event.key==='ArrowRight'?1:event.key==='ArrowLeft'?-1:0;
   if(direction||event.key==='Home'||event.key==='End'){
     event.preventDefault();
     cancelClick();
     const frame=direction?adjacentBoundary(boundaries,cursor,direction):event.key==='Home'?0:duration;
     if(event.shiftKey){
       keyboardAnchor.current??=cursor;
       setCursor(frame);
       commit(snappedLoop(boundaries,keyboardAnchor.current,frame));
     }else seek(frame);
   }else if(event.key==='Escape'){
     event.preventDefault();
     if(drag.isDragging())drag.cancel();
     else clearLoop();
   }else if(event.key==='Enter'){
     event.preventDefault();
     cancelClick();
     seek(cursor);
   }
 }}>
 <MusicalRuler grid={grid} start={start} end={end} rate={rate} width={width}/>
 {visible&&right>left&&<div aria-hidden="true" className="timeline-loop" style={{left:`${(left-start)/(end-start)*100}%`,width:`${(right-left)/(end-start)*100}%`}}/>}
 <span className="sr-only" id={description}>Click to seek. Drag to select a bar-snapped loop. Arrow keys seek by bar; Shift with arrows or Home/End selects a loop. Escape or double-click clears the loop.</span>
 </div>;
}
