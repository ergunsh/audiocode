import {memo, useEffect, useRef, useState, useSyncExternalStore} from 'react';
import type {NoteView} from '@/data/notes';
import {noteActivity,useAudioPeaks} from './songPeaks';
import {loopTime,PositionSlider} from '../transport/LoopSelection';
import type {Transport} from '@/transport/scheduler.js';

const Wave = memo(function Wave({peaks,score}:{peaks:Float32Array;score:boolean}) {
  // A seek track is usable before the first notes or decoded audio arrive.
  if(!peaks.some(Boolean))return <svg aria-hidden="true">
    <line y1="50%" y2="50%" x2="100%" stroke="currentColor" strokeWidth="3"/>
  </svg>;
  const top = score ? Math.max(.001,...peaks) : 1;
  return <svg viewBox="0 0 600 40" preserveAspectRatio="none">
    {Array.from(peaks,(v,i)=>{
      const h=1+17*Math.pow(Math.min(1,v/top),.8);
      return <path key={i} d={`M${3*i+1} ${20-h}v${2*h}`} stroke="currentColor" strokeWidth="1.65" opacity={v ? 1 : .35}/>;
    })}
  </svg>;
});

type MeterProps = {
  transport: Transport;
  end: number;
  views: readonly NoteView[];
  lanes: readonly string[] | null;
};

export function Meter({transport,end,views,lanes}:MeterProps) {
  const state=useSyncExternalStore(transport.subscribe,transport.getSnapshot);
  const {playing,revision,position}=state;
  const meter = useRef<HTMLDivElement>(null);
  const played = useRef<HTMLDivElement>(null);
  const needle = useRef<HTMLSpanElement>(null);
  const [width,setWidth] = useState(0);
  const [score,setScore] = useState<Float32Array|null>(null);
  useEffect(()=>{
    // Lane metadata arrives progressively, sometimes ahead of the sound.
    // Keep the last complete drawing across a reload or Arrangement visit.
    if(!lanes?.length || views.length!==lanes.length ||
      views.some((v,i)=>v.revision!==revision || v.lane!==lanes[i]))return;
    const next=noteActivity(views,end);
    setScore(previous=>!next.some(Boolean) ? null : previous && next.every((v,i)=>v===previous[i]) ? previous : next);
  },[views,lanes,revision,end]);

  const shape=useAudioPeaks(transport,end,!score);
  useEffect(()=>{
    if(!meter.current)return;
    const observer = new ResizeObserver(([entry])=>{
      if(entry)setWidth(entry.contentRect.width);
    });
    observer.observe(meter.current);
    return ()=>observer.disconnect();
  },[]);
  useEffect(()=>{
    const fill=played.current, line=needle.current;
    if(!fill || !line || !width || !(end>0))return;
    // A long song may advance just a few pixels per second. Avoid changing
    // an inherited style on both 200-path SVGs at the display refresh rate.
    let frame = 0, previous = -1;
    const tick = () => {
      const scale = window.devicePixelRatio || 1;
      const fraction = Math.max(0, Math.min(1, transport.currentTime() / end));
      const x = Math.round(fraction * width * scale) / scale;
      if(x!==previous) {
        previous = x;
        fill.style.clipPath = `inset(0 ${Math.max(0,width-x)}px 0 0)`;
        line.style.transform = `translateX(${x}px)`;
      }
      if (playing) frame=requestAnimationFrame(tick);
    };
    tick();
    return ()=>cancelAnimationFrame(frame);
  },[transport,playing,end,playing?null:position,width]);
  return <PositionSlider className="meter" ref={meter} state={state} transport={transport} end={end}
    label="Song position" loopLabel={state.loop?loopTime(state.loop):undefined}>
    <Wave peaks={score??shape} score={!!score}/>
    <div className="meter-played" ref={played}><Wave peaks={score??shape} score={!!score}/></div>
    <span className="needle" ref={needle}/>
  </PositionSlider>;
}
