import {useEffect, useRef, useState, useSyncExternalStore, type ComponentProps, type PointerEvent, type MouseEvent} from 'react';
import {pointerFrame, type FrameRange} from '@/music/timeline';
import type {LoopRange, Transport} from '@/transport/scheduler.js';
import './loop-selection.css';

export function interval(a:number,b:number) {
  return a===b ? null : {start:Math.min(a,b),end:Math.max(a,b)};
}

// All geometry stays in the displayed frame window, including zoomed plots.
// Only pointer-up can change playback. A short press belongs to the underlying control.
export function useLoopDrag({from,to,gutter=0,enabled=true,revision,snap,onStart,onTap,onSelect}:{
  from:number;to:number;gutter?:number;enabled?:boolean;revision?:string|null;
  snap?:(anchor:number,end:number)=>FrameRange;
  onStart?:(frame:number)=>void;onTap?:(frame:number)=>void;onSelect:(range:FrameRange)=>void;
}) {
  const pointer=useRef<{id:number;x:number;anchor:number;moved:boolean}|null>(null);
  const suppressClick=useRef(false);
  const [preview,setPreview]=useState<FrameRange|null>(null);
  const cancel=()=>{
    pointer.current=null;
    setPreview(null);
  };
  useEffect(()=>{cancel();},[from,to,gutter,enabled,revision]);
  function frame(event:PointerEvent<HTMLDivElement>){
    const rect=event.currentTarget.getBoundingClientRect();
    return pointerFrame(event.clientX-rect.left-gutter,rect.width-gutter,{start:from,end:to});
  }
  function update(event:PointerEvent<HTMLDivElement>,finish:boolean) {
    const held=pointer.current;
    if(!held||held.id!==event.pointerId)return;
    const end=frame(event);
    const moved=Math.abs(event.clientX-held.x)>=4;
    held.moved ||= moved;
    const selection=moved ? (snap??interval)(held.anchor,end) : null;
    if(!finish){setPreview(selection);return;}
    suppressClick.current=held.moved;
    cancel();
    if(selection)onSelect(selection);
    else if(!held.moved)onTap?.(end);
  }
  function interrupted(event:PointerEvent<HTMLDivElement>) {
    if(pointer.current?.id===event.pointerId)cancel();
  }
  const handlers={
    onPointerDown(event:PointerEvent<HTMLDivElement>){
      if(event.button!==0||pointer.current)return;
      suppressClick.current=false;
      const rect=event.currentTarget.getBoundingClientRect();
      if(!enabled||to<=from||rect.width<=gutter||event.clientX<rect.left+gutter)return;
      const anchor=frame(event);
      // Preserve button and canvas click targets when a press never becomes a drag.
      const target=event.target instanceof Element ? event.target.closest('button,canvas')??event.currentTarget : event.currentTarget;
      if(event.currentTarget.tabIndex>=0)event.currentTarget.focus({preventScroll:true});
      target.setPointerCapture?.(event.pointerId);
      pointer.current={id:event.pointerId,x:event.clientX,anchor,moved:false};
      onStart?.(anchor);
    },
    onPointerMove:(event:PointerEvent<HTMLDivElement>)=>update(event,false),
    onPointerUp:(event:PointerEvent<HTMLDivElement>)=>update(event,true),
    onPointerCancel:interrupted,
    onLostPointerCapture:interrupted,
    onClickCapture(event:MouseEvent<HTMLDivElement>){
      if(suppressClick.current&&event.detail>0){
        event.preventDefault();
        event.stopPropagation();
      }
      suppressClick.current=false;
    },
  };
  return {preview,handlers,cancel,isDragging:()=>pointer.current!==null};
}

export function visibleLoop(loop:LoopRange|null|undefined,from:number,to:number,rate:number) {
  if(!loop)return null;
  const start=Math.max(from,Math.round(loop.start*rate)),end=Math.min(to,Math.round(loop.end*rate));
  return end>start ? {start,end} : null;
}

function RangeTint({range,from,to,gutter=0}:{range:FrameRange;from:number;to:number;gutter?:number}) {
  const left=(range.start-from)/(to-from),width=(range.end-range.start)/(to-from);
  return <div className="loop-overlay" aria-hidden style={{left:gutter}}>
    <span className="loop-tint" style={{left:left*100+'%',width:width*100+'%'}}/>
  </div>;
}

export function playSelection(transport:Transport,revision:string|null,range:FrameRange,rate:number) {
  const state=transport.getSnapshot();
  const start=range.start/rate,end=Math.min(range.end/rate,state.duration);
  if(state.ready&&state.revision===revision&&end>start)transport.setLoop({start,end},{playFromStart:true});
}

// Only loop and readiness changes should re-render a plot on each clock subscription.
export function useLoopState(transport:Transport,revision:string) {
  const ready=useSyncExternalStore(transport.subscribe,()=>{
    const s=transport.getSnapshot();
    return s.ready&&s.revision===revision;
  });
  const loop=useSyncExternalStore(transport.subscribe,()=>transport.getSnapshot().loop);
  return {ready,loop};
}

// Wrap time plots without replacing lane selection, note inspection or section buttons.
export function LoopSurface({transport,revision,from,to,rate,gutter=0,disabled=false,children,className,...props}:
  ComponentProps<'div'> & {transport:Transport;revision:string;from:number;to:number;rate:number;gutter?:number;disabled?:boolean}) {
  const {ready,loop}=useLoopState(transport,revision);
  const enabled=ready&&!disabled;
  const {preview,handlers}=useLoopDrag({from,to,gutter,enabled,revision,
    onSelect:range=>playSelection(transport,revision,range,rate)});
  const range=preview??visibleLoop(loop,from,to,rate);
  return <div {...props} className={className+' loop-surface'} {...handlers} data-loopable={enabled}
    title={enabled?'Drag to loop this part of the song':undefined}>
    {children}
    {enabled&&range&&(preview||range.start>from||range.end<to)&&
      <RangeTint range={range} from={from} to={to} gutter={gutter}/>}
  </div>;
}
