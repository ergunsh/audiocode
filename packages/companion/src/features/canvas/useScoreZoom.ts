import {useEffect, useLayoutEffect, useRef, useState} from 'react';

const maxZoom = 8;
export function useScoreZoom(steps:number, shared=false) {
  const viewport = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const [zoom,setZoom] = useState(1);
  const anchor = useRef<{fraction:number;x:number} | null>(null);

  // Start with room for a pitch label per sixteenth on narrow screens.
  useLayoutEffect(()=>{
    const width = viewport.current?.clientWidth;
    if (width && steps) setZoom(Math.min(maxZoom,Math.max(1,Math.ceil(26*steps/width))));
  },[steps]);

  function scale(factor:number,clientX?:number) {
    const host = viewport.current!;
    const x = clientX===undefined ? host.clientWidth/2 : clientX-host.getBoundingClientRect().left;
    anchor.current = {fraction:(host.scrollLeft+x)/Math.max(1,host.scrollWidth),x};
    setZoom(previous=>Math.min(maxZoom,Math.max(1,previous*factor)));
  }
  useLayoutEffect(()=>{
    const host = viewport.current!;
    if (anchor.current) host.scrollLeft = anchor.current.fraction*host.scrollWidth-anchor.current.x;
  },[zoom]);
  useEffect(()=>{
    // The Arrangement owns one frame window for every track and its detail.
    if(shared)return;
    const host = viewport.current!;
    function wheel(event:WheelEvent) {
      if (host.scrollWidth>host.clientWidth && (event.shiftKey || Math.abs(event.deltaX)>Math.abs(event.deltaY))) {
        follow.current = false;
      }
      if (!(event.metaKey || event.ctrlKey) || !event.deltaY) return;
      event.preventDefault();
      const unit = event.deltaMode===1 ? 16 : event.deltaMode===2 ? host.clientWidth : 1;
      scale(Math.exp(-event.deltaY*unit*.004),event.clientX);
    }
    host.addEventListener('wheel',wheel,{passive:false});
    return ()=>host.removeEventListener('wheel',wheel);
  },[shared]);
  return {viewport,zoom,scale,maxZoom,follow};
}
