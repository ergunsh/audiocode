import {createContext, useContext, useEffect, useRef, useState, useSyncExternalStore, type ComponentProps, type PointerEvent, type MouseEvent} from 'react';
import {pointerFrame, type FrameRange} from '@/music/timeline';
import type {LoopRange, Transport, TransportSnapshot} from '@/transport/scheduler.js';
import './loop-selection.css';

export function interval(a:number,b:number) {
  return a===b ? null : {start:Math.min(a,b),end:Math.max(a,b)};
}

// A second press on a looping timeline exits the loop without first seeking.
export function usePendingTap(revision:string|null,from:number,to:number,enabled:boolean){
  const timer=useRef<ReturnType<typeof setTimeout>|null>(null);
  function cancel(){
    if(timer.current!==null)clearTimeout(timer.current);
    timer.current=null;
  }
  useEffect(()=>cancel,[revision,from,to,enabled]);
  function defer(action:()=>void){
    cancel();
    timer.current=setTimeout(()=>{timer.current=null;action();},250);
  }
  return {defer,cancel};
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
      if((suppressClick.current&&event.detail>0)||(enabled&&event.detail===2)){
        event.preventDefault();
        event.stopPropagation();
      }
      suppressClick.current=false;
    },
  };
  return {preview,handlers,cancel,isDragging:()=>pointer.current!==null};
}

export function loopTime({start,end}:LoopRange) {
  const digits=end-start<.01?3:2;
  return Number(start.toFixed(digits))+'–'+Number(end.toFixed(digits))+' s';
}

// A loop covering the entire song needs no overlay. A single plotted bar
// can still be the exact loop within a longer song.
export function visibleLoop(loop:LoopRange|null|undefined,from:number,to:number,rate:number,songEnd?:number) {
  if(!loop)return null;
  const start=Math.round(loop.start*rate),end=Math.round(loop.end*rate);
  if(start<=from&&end>=to){
    const exactPlot=songEnd!==undefined&&start===from&&end===to&&(from>0||to<songEnd);
    if(!exactPlot)return null;
  }
  const left=Math.max(from,start),right=Math.min(to,end);
  return right>left ? {start:left,end:right} : null;
}

// Arrangement plots include release tails beyond the last authored section.
// A passage can cover the entire zoomed window and still be a partial loop.
export const ArrangementEndFrame=createContext<number|undefined>(undefined);

export function useLoopOverlay(loop:LoopRange|null|undefined,from:number,to:number,rate:number){
  const songEnd=useContext(ArrangementEndFrame);
  if(songEnd===undefined)return visibleLoop(loop,from,to,rate);
  if(!loop)return null;
  const start=Math.round(loop.start*rate),end=Math.round(loop.end*rate);
  if(start===0&&end>=songEnd)return null;
  const left=Math.max(from,start),right=Math.min(to,end);
  return right>left?{start:left,end:right}:null;
}

export function RangeTint({range,from,to,gutter=0}:{range:FrameRange;from:number;to:number;gutter?:number}) {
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
  const overlay=useLoopOverlay(loop,from,to,rate);
  const range=preview??overlay;
  return <div {...props} className={className+' loop-surface'} {...handlers} data-loopable={enabled}
    onDoubleClick={()=>{
      if(enabled&&transport.getSnapshot().loop)transport.setLoop(null);
    }}
    title={enabled?'Drag to loop this part of the song. Double-click to exit the loop.':undefined}>
    {children}
    {enabled&&range&&<RangeTint range={range} from={from} to={to} gutter={gutter}/>}
  </div>;
}

// The footer waveform and the seek track in Playback options share one interaction.
export function PositionSlider({transport,state,end,label,loopLabel,children,className,ref}:{
  transport:Transport;state:TransportSnapshot;end:number;label:string;loopLabel?:string;
  children?:React.ReactNode;className:string;ref?:React.Ref<HTMLDivElement>;
}) {
  const {position,ready,revision,sampleRate,loop}=state;
  const rate=sampleRate||48000,to=Math.round(end*rate);
  const enabled=ready&&to>0;
  const [keyboard,setKeyboard]=useState<{anchor:number;cursor:number}|null>(null);
  const select=(range:FrameRange)=>playSelection(transport,revision,range,rate);
  const tap=usePendingTap(revision,0,to,enabled);
  const drag=useLoopDrag({from:0,to,enabled,revision,onStart:()=>{tap.cancel();setKeyboard(null);},onSelect:select,
    onTap:frame=>{
      const seek=()=>void transport.seek(frame/rate);
      if(loop)tap.defer(seek);else seek();
    }});
  useEffect(()=>setKeyboard(null),[revision,to,enabled]);
  const draft=drag.preview??(keyboard&&interval(keyboard.anchor,keyboard.cursor));
  const overlay=useLoopOverlay(loop,0,to,rate);
  const range=draft??overlay;
  const cursor=keyboard?.cursor??Math.min(to,Math.round(position*rate));
  function cancel(){
    tap.cancel();
    drag.cancel();
    setKeyboard(null);
  }
  return <div ref={ref} className={className+' loop-surface'} role="slider" aria-label={label}
    aria-valuemin={0} aria-valuemax={end} aria-valuenow={cursor/rate}
    aria-valuetext={(cursor/rate).toFixed(2)+' seconds'} aria-disabled={!enabled} tabIndex={enabled?0:-1}
    title="Click to seek. Drag to loop, or use Shift + arrows and Enter. Escape or double-click clears the loop."
    {...drag.handlers} onBlur={cancel}
    onDoubleClick={()=>{
      cancel();
      if(enabled&&loop)transport.setLoop(null);
    }}
    onKeyDown={event=>{
      if(!enabled)return;
      if(event.key==='Escape'){
        event.preventDefault();
        if(!drag.isDragging()&&!keyboard)transport.setLoop(null);
        cancel();
        return;
      }
      if(drag.isDragging())return;
      if(event.key==='Enter'&&draft){event.preventDefault();select(draft);cancel();return;}
      const step=Math.max(1,Math.round(rate*.01));
      const next=event.key==='Home'?0:event.key==='End'?to:
        event.key==='PageUp'?cursor+step*10:event.key==='PageDown'?cursor-step*10:
        event.key==='ArrowRight'||event.key==='ArrowUp'?cursor+step:
        event.key==='ArrowLeft'||event.key==='ArrowDown'?cursor-step:null;
      if(next===null)return;
      event.preventDefault();
      const frame=Math.max(0,Math.min(to,next));
      if(event.shiftKey)setKeyboard({anchor:keyboard?.anchor??cursor,cursor:frame});
      else {setKeyboard(null);void transport.seek(frame/rate);}
    }}>
    {children}
    {range&&<RangeTint range={range} from={0} to={to}/>}
    {range&&(draft||loopLabel)&&<span className={draft?'loop-duration':'loop-caption'} aria-hidden
      style={{left:'clamp(60px, '+(range.start+range.end)*50/to+'%, 100% - 60px)'}}>
      {draft?loopTime({start:draft.start/rate,end:draft.end/rate}):loopLabel}
    </span>}
  </div>;
}
