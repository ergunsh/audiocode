import {useEffect, useEffectEvent, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent} from 'react';

const clamp = (n:number,min:number,max:number)=>Math.max(min,Math.min(n,max));
type Range = {top:number;count:number};

function bounded(top:number,count:number):Range {
  return {top:clamp(top,count-1,127),count};
}

export function usePitchRange(notes:readonly {midi:number}[], expanded:boolean, arrangement=false) {
  const [range,setRange] = useState<Range | 'fold'>();
  const body = useRef<HTMLDivElement>(null);
  const keyboard = useRef<HTMLDivElement>(null);
  const drag = useRef<{pointer:number;x:number;y:number;start:Range;anchor:number} | undefined>(undefined);
  const scroll = useRef({pixels:0,zoom:false,time:0});
  const used = useMemo(()=>[...new Set(notes.map(n=>n.midi))].sort((a,b)=>b-a),[notes]);
  const fold = range==='fold' || (!arrangement && !expanded && !range);
  const maxRows = expanded ? 30 : 16;
  const first = used[0]??72;
  const span = first-(used.at(-1)??first)+1;
  // Keep semitone distances intact in Arrangement. Center sparse parts
  // (including single-key drum triggers) and include both ends of wide parts.
  const count = Math.min(128,Math.max(expanded?16:9,span));
  const home = arrangement ? bounded(first+Math.floor((count-span)/2),count)
    : bounded(first,Math.max(20,Math.min(30,span)));
  const view = typeof range==='object' ? range : home;
  const rows = useMemo(()=>fold && used.length ? used : Array.from({length:view.count},(_,i)=>view.top-i),
    [fold,used,view.count,view.top]);
  const origin = {top:rows[0]!,count:rows.length};

  function reset() {
    setRange(!arrangement && expanded && span>maxRows ? 'fold' : undefined);
  }
  function pan(offset:number) {
    // When leaving the folded view, keep the leading edge in view.
    const edge = offset>0 ? origin.top : rows.at(-1)!+origin.count-1;
    setRange(bounded(edge+offset,origin.count));
  }
  function zoom(start:Range,anchor:number,factor:number) {
    const size = clamp(Math.round(start.count*factor),expanded?8:5,arrangement?Math.max(count,maxRows):maxRows);
    setRange(bounded(start.top+Math.round((size-start.count)*anchor),size));
  }
  function fraction(y:number) {
    const rect = keyboard.current!.getBoundingClientRect();
    return rect.height ? clamp((y-rect.top)/rect.height,0,1) : .5;
  }

  const handleWheel = useEffectEvent((event:WheelEvent)=>{
    if (!event.deltaY || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (!event.altKey) {
      if (!(event.target instanceof Element) || !event.target.closest('.score-keyboard,.score-grid')) return;
      if (Math.abs(event.deltaX)>Math.abs(event.deltaY)) return;
    }
    event.preventDefault();
    // Accumulate small trackpad deltas rather than skipping a key on every pixel.
    const unit = event.deltaMode===1 ? 16 : event.deltaMode===2 ? body.current!.clientHeight : 1;
    const pending = scroll.current;
    if (pending.zoom!==event.altKey || event.timeStamp-pending.time>200) pending.pixels=0;
    pending.time = event.timeStamp;
    pending.zoom = event.altKey;
    pending.pixels += event.deltaY*unit;
    const threshold = event.altKey ? 20 : 16;
    const ticks = Math.trunc(pending.pixels/threshold);
    if (!ticks) return;
    pending.pixels -= ticks*threshold;
    if (event.altKey) zoom(origin,fraction(event.clientY),Math.exp(ticks*.1));
    else pan(-ticks);
  });
  useEffect(()=>{
    const host = body.current!;
    const wheel = (event:WheelEvent)=>handleWheel(event);
    host.addEventListener('wheel',wheel,{passive:false});
    return ()=>host.removeEventListener('wheel',wheel);
  },[]);

  function keyDown(event:KeyboardEvent) {
    if (event.key!=='PageUp' && event.key!=='PageDown') return;
    event.preventDefault();
    // A focused note can disappear when the view changes.
    keyboard.current!.focus({preventScroll:true});
    pan((event.key==='PageUp'?1:-1)*(event.shiftKey?1:12));
  }
  function begin(event:PointerEvent<HTMLDivElement>) {
    if (event.button!==0) return;
    event.currentTarget.focus({preventScroll:true});
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = {pointer:event.pointerId,x:event.clientX,y:event.clientY,start:origin,anchor:fraction(event.clientY)};
  }
  function move(event:PointerEvent<HTMLDivElement>) {
    const held = drag.current;
    if (!held || event.pointerId!==held.pointer) return;
    const dx = event.clientX-held.x, dy = event.clientY-held.y;
    if (Math.max(Math.abs(dx),Math.abs(dy))<4) return;
    if (Math.abs(dx)>Math.abs(dy)) zoom(held.start,held.anchor,Math.exp(-dx/150));
    else {
      const offset = Math.round(dy*held.start.count/event.currentTarget.clientHeight);
      setRange(bounded(held.start.top+offset,held.start.count));
    }
  }
  return {body,rows,fold,keyDown,fit:reset,reset:()=>setRange(undefined),toggle:()=>setRange(fold ? (arrangement?undefined:home) : 'fold'),
    ruler:{ref:keyboard,onDoubleClick:reset,onPointerDown:begin,onPointerMove:move,
      onLostPointerCapture:()=>{drag.current=undefined;}}};
}
