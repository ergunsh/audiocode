import {useEffect,useId,useMemo,useRef,useState,useSyncExternalStore} from 'react';
import type {MusicalGrid} from '@/data/grid';
import type {Transport} from '@/transport/scheduler.js';
import {adjacentBoundary,pointerFrame,snappedLoop,timelineBoundaries,type FrameRange} from '@/music/timeline';
import {MusicalRuler} from './MusicalRuler';
export function InteractiveRuler({grid,start,end,duration,rate,width,revision,transport}:{grid:MusicalGrid;start:number;end:number;duration:number;rate:number;width:number;revision:string;transport:Transport}){
 const boundaries=useMemo(()=>timelineBoundaries(grid,duration),[grid,duration]);
 // Audio clock ticks do not cause React renders. Only readiness/revision/loop changes do.
 const snapshot=()=>{const state=transport.getSnapshot();return JSON.stringify([state.ready,state.revision,state.loop]);};
 const state=useSyncExternalStore(transport.subscribe,snapshot);
 const [ready,activeRevision,loop]=JSON.parse(state) as [boolean,string|null,{start:number;end:number}|null];
 const enabled=ready&&activeRevision===revision;
 const [cursor,setCursor]=useState(start),[preview,setPreview]=useState<FrameRange|null>(null);
 const pointer=useRef<{id:number;x:number;anchor:number;dragged:boolean}|null>(null),keyboardAnchor=useRef<number|null>(null);
 const pending=useRef<ReturnType<typeof setTimeout>|null>(null),description=useId();
 const cancelClick=()=>{if(pending.current!==null)clearTimeout(pending.current);pending.current=null;};
 useEffect(()=>()=>{if(pending.current!==null)clearTimeout(pending.current);},[]);
 useEffect(()=>{cancelClick();pointer.current=null;keyboardAnchor.current=null;setPreview(null);},[start,end,enabled]);
 const seek=(frame:number)=>{setCursor(frame);keyboardAnchor.current=null;void transport.seek(frame/rate);};
 const commit=(range:FrameRange)=>{transport.setLoop({start:range.start/rate,end:range.end/rate});setPreview(null);};
 const visible=preview??(loop?{start:Math.round(loop.start*rate),end:Math.round(loop.end*rate)}:null);
 const left=visible?Math.max(start,visible.start):0,right=visible?Math.min(end,visible.end):0;
 return <div className="interactive-ruler" style={{width,flex:'0 0 auto'}} role="slider" tabIndex={enabled?0:-1} aria-disabled={!enabled} aria-label="Timeline position" aria-describedby={description} aria-valuemin={0} aria-valuemax={duration/rate} aria-valuenow={cursor/rate} aria-valuetext={`${(cursor/rate).toFixed(3)} seconds${loop?`; loop ${loop.start.toFixed(3)}–${loop.end.toFixed(3)} seconds`:''}`}
 onFocus={()=>setCursor(Math.max(0,Math.min(duration,Math.round(transport.currentTime()*rate))))}
 onPointerDown={event=>{if(!enabled||event.button!==0)return;cancelClick();event.currentTarget.focus();event.currentTarget.setPointerCapture(event.pointerId);const rect=event.currentTarget.getBoundingClientRect();pointer.current={id:event.pointerId,x:event.clientX,anchor:pointerFrame(event.clientX-rect.left,rect.width,{start,end}),dragged:false};}}
 onPointerMove={event=>{const drag=pointer.current;if(!drag||drag.id!==event.pointerId)return;drag.dragged ||= Math.abs(event.clientX-drag.x)>=4;if(drag.dragged){const rect=event.currentTarget.getBoundingClientRect();setPreview(snappedLoop(boundaries,drag.anchor,pointerFrame(event.clientX-rect.left,rect.width,{start,end})));}}}
 onPointerUp={event=>{const drag=pointer.current;if(!drag||drag.id!==event.pointerId)return;pointer.current=null;event.currentTarget.releasePointerCapture(event.pointerId);const rect=event.currentTarget.getBoundingClientRect(),frame=pointerFrame(event.clientX-rect.left,rect.width,{start,end});if(drag.dragged){keyboardAnchor.current=null;commit(snappedLoop(boundaries,drag.anchor,frame));}else{setCursor(frame);pending.current=setTimeout(()=>{pending.current=null;seek(frame);},250);}}}
 onPointerCancel={()=>{pointer.current=null;setPreview(null);}}
 onLostPointerCapture={()=>{pointer.current=null;setPreview(null);}}
 onDoubleClick={()=>{if(enabled){cancelClick();keyboardAnchor.current=null;transport.setLoop(null);setPreview(null);}}}
 onKeyDown={event=>{if(!enabled)return;const direction=event.key==='ArrowRight'?1:event.key==='ArrowLeft'?-1:0;if(direction||event.key==='Home'||event.key==='End'){event.preventDefault();cancelClick();const frame=direction?adjacentBoundary(boundaries,cursor,direction):event.key==='Home'?0:duration;if(event.shiftKey){keyboardAnchor.current??=cursor;setCursor(frame);commit(snappedLoop(boundaries,keyboardAnchor.current,frame));}else seek(frame);}else if(event.key==='Escape'){event.preventDefault();cancelClick();keyboardAnchor.current=null;transport.setLoop(null);setPreview(null);}else if(event.key==='Enter'){event.preventDefault();cancelClick();seek(cursor);}}}>
 <MusicalRuler grid={grid} start={start} end={end} rate={rate} width={width}/>
 {visible&&right>left&&<div aria-hidden="true" className="timeline-loop" style={{left:`${(left-start)/(end-start)*100}%`,width:`${(right-left)/(end-start)*100}%`}}/>}
 <span className="sr-only" id={description}>Click to seek. Drag to select a bar-snapped loop. Arrow keys seek by bar; Shift with arrows or Home/End selects a loop. Escape or double-click clears the loop.</span>
 </div>;
}
