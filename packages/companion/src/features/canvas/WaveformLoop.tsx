import {useEffect,useId,useRef,useState,type PointerEvent} from 'react';
import {pointerFrame,type FrameRange} from '@/music/timeline';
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
const interval=(a:number,b:number)=>a===b?null:{start:Math.min(a,b),end:Math.max(a,b)};

export function WaveformLoop({control,title,from,to,rate}:{
  control:WaveformControl;title:string;from:number;to:number;rate:number;
}){
  const description=useId();
  const pointer=useRef<{id:number;x:number;anchor:number}|null>(null);
  const [cursor,setCursor]=useState(from);
  const [anchor,setAnchor]=useState<number>();
  const [drag,setDrag]=useState<FrameRange|null>(null);
  const {selection}=control;
  const draft=drag??(anchor===undefined?null:interval(anchor,cursor));
  const range=draft??(selection&&{start:Math.round(selection.start*rate),end:Math.round(selection.end*rate)});
  const percent=(frames:number)=>100*frames/(to-from)+'%';
  const seconds=(frame:number)=>((frame-from)/rate).toFixed(3);
  function cancel(){
    pointer.current=null;
    setDrag(null);
    setAnchor(undefined);
  }
  function commit(value:FrameRange){
    cancel();
    setCursor(value.start);
    control.select({start:value.start/rate,end:value.end/rate});
  }
  function frame(event:PointerEvent<HTMLDivElement>){
    const rect=event.currentTarget.getBoundingClientRect();
    return pointerFrame(event.clientX-rect.left,rect.width,{start:from,end:to});
  }
  function dragged(event:PointerEvent<HTMLDivElement>){
    const held=pointer.current;
    return held&&Math.abs(event.clientX-held.x)>=4?interval(held.anchor,frame(event)):null;
  }
  return <>
    <div role="slider" className="wave-selector" tabIndex={0} aria-label={title+' loop'}
      aria-describedby={description} aria-valuemin={0} aria-valuemax={(to-from)/rate}
      aria-valuenow={(cursor-from)/rate} aria-valuetext={seconds(cursor)+' seconds'+
        (range?', loop '+seconds(range.start)+' to '+seconds(range.end)+' seconds':'')}
      onPointerDown={event=>{
        if(event.button!==0||pointer.current)return;
        event.currentTarget.focus({preventScroll:true});
        event.currentTarget.setPointerCapture(event.pointerId);
        const start=frame(event);
        pointer.current={id:event.pointerId,x:event.clientX,anchor:start};
        setAnchor(undefined);
        setCursor(start);
      }}
      onPointerMove={event=>{
        if(pointer.current?.id!==event.pointerId)return;
        setDrag(dragged(event));
      }}
      onPointerUp={event=>{
        if(pointer.current?.id!==event.pointerId)return;
        const next=dragged(event);
        if(next)commit(next);else cancel();
      }}
      onPointerCancel={event=>{if(pointer.current?.id===event.pointerId)cancel();}}
      onLostPointerCapture={event=>{if(pointer.current?.id===event.pointerId)cancel();}}
      onBlur={cancel}
      onDoubleClick={control.restore}
      onKeyDown={event=>{
        if(event.key==='Escape'){
          event.preventDefault();
          if(pointer.current||anchor!==undefined)cancel();else control.restore();
          return;
        }
        if(pointer.current)return;
        if(event.key==='Enter'&&draft){event.preventDefault();commit(draft);return;}
        const step=Math.max(1,Math.round((to-from)/64));
        const next=event.key==='Home'?from:event.key==='End'?to:
          event.key==='ArrowLeft'?cursor-step:event.key==='ArrowRight'?cursor+step:null;
        if(next===null)return;
        event.preventDefault();
        setAnchor(event.shiftKey?anchor??cursor:undefined);
        setCursor(Math.max(from,Math.min(to,next)));
      }}>
      {range&&<span className="wave-range" style={{left:percent(range.start-from),width:percent(range.end-range.start)}}/>}
      <span className="wave-caret" style={{left:percent(cursor-from)}}/>
      <span className="wave-hint" aria-hidden="true">{draft?
        seconds(draft.start)+'–'+seconds(draft.end)+' s':selection?'Drag to change loop':'Drag to loop'}</span>
    </div>
    <span className="sr-only" id={description}>Drag to loop the mix. Move with the arrow keys, hold Shift to
      select and press Enter to play. Escape cancels a selection or restores the previous passage.</span>
  </>;
}
