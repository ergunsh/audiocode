import {useEffect,type RefObject} from 'react';
import type {Arrangement} from '@/data/arrangement';
import type {Domains} from '@/state/domains';
import {noteViewport} from '@/data/notes';
import {KEY_WIDTH} from '@/music/notes';
/** Pan and pointer-anchored trackpad pinch update preferences, never the audio transport. */
export function useTimelinePan(host:RefObject<HTMLElement|null>,model:Arrangement,domains:Domains){
 useEffect(()=>{
  const element=host.current;if(!element)return;
  let frame=0;
  let pending:{start:number;end:number}|null=null;
  const wheel=(event:WheelEvent)=>{
   if(event.metaKey||!(event.target instanceof Element))return;
   const surface=event.target.closest('.arrangement-graphics,.timeline-head-content,.piano-roll,.source-waveform');
   if(!surface)return;
   const rect=surface.getBoundingClientRect(),gutter=surface.matches('.piano-roll')?KEY_WIDTH:0;
   const width=Math.max(1,rect.width-gutter);
   const current=domains.preferences.getSnapshot(),saved=current.projects[model.projectPath];
   const range=pending??noteViewport(model,saved),span=range.end-range.start;
   const units=event.deltaMode===1?16:event.deltaMode===2?width:1;
   let start:number,end:number;
   if(event.ctrlKey){
    if(!event.deltaY)return;
    // Chromium exposes trackpad pinch as ctrl+wheel. Keep the musical time
    // beneath the pointer fixed, excluding the piano keyboard gutter.
    const anchor=Math.max(0,Math.min(1,(event.clientX-rect.left-gutter)/width));
    const factor=Math.exp(Math.max(-10,Math.min(10,event.deltaY*units*.01)));
    const nextSpan=Math.round(Math.min(model.durationFrames,Math.max(model.sampleRate,span*factor)));
    start=Math.round(Math.max(0,Math.min(model.durationFrames-nextSpan,range.start+anchor*(span-nextSpan))));
    end=start+nextSpan;
   }else{
    const horizontal=event.shiftKey&&event.deltaX===0?event.deltaY:event.deltaX;
    if(!horizontal||!event.shiftKey&&Math.abs(event.deltaY)>Math.abs(horizontal))return;
    start=Math.round(Math.max(0,Math.min(model.durationFrames-span,range.start+horizontal*units/width*span)));
    end=start+span;
   }
   event.preventDefault();pending={start,end};
   if(frame)return;
   frame=requestAnimationFrame(()=>{
    frame=0;const next=pending;pending=null;if(!next)return;
    const current=domains.preferences.getSnapshot(),saved=current.projects[model.projectPath];
    if(next.start!==saved?.start||next.end!==saved?.end)domains.setPreferences({projects:{...current.projects,[model.projectPath]:{selection:saved?.selection??null,...next}}});
   });
  };
  element.addEventListener('wheel',wheel,{passive:false});
  return()=>{element.removeEventListener('wheel',wheel);if(frame)cancelAnimationFrame(frame);};
 },[host,model,domains]);
}
