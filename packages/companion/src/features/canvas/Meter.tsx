import {memo, useEffect, useRef, useState, useSyncExternalStore} from 'react';
import {noteEnd, type NoteView} from '@/data/notes';
import type {Transport} from '@/transport/scheduler.js';

// One common scale for the entire timeline. Only store the display bins.
function activity(views:readonly NoteView[],end:number) {
  const bins = new Float32Array(200);
  for (const view of views) for (const note of view.notes) {
    const start = Math.floor(note.onsetFrame * bins.length/(end * view.sampleRate));
    const length = Math.max(1,Math.min(12,Math.ceil((noteEnd(note)-note.onsetFrame)*bins.length/(end*view.sampleRate))));
    for (let i=0;i<length && start+i<bins.length;i++) {
      bins[start+i] = bins[start+i]! + note.velocity * (1-i/length);
    }
  }
  return bins;
}

const Wave = memo(function Wave({peaks,score}:{peaks:Float32Array;score:boolean}) {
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
  passage: boolean;
  views: readonly NoteView[];
  lanes: readonly string[] | null;
};

const empty = new Float32Array(200);
export function Meter({transport,end,views,lanes,passage}:MeterProps) {
  const {playing,revision,takeId,mode,position,ready,loop} = useSyncExternalStore(transport.subscribe,transport.getSnapshot);
  const [seek,setSeek]=useState<number|null>(null);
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
    const next=activity(views,end);
    setScore(previous=>!next.some(Boolean) ? null : previous && next.every((v,i)=>v===previous[i]) ? previous : next);
  },[views,lanes,revision,end]);

  // Audio-only fallback. Accumulate peaks as PCM comes and goes from the
  // bounded playback cache. Never mix a moving strip of PCM into note data.
  const owner=JSON.stringify([revision,takeId,mode,end]);
  const [audio,setAudio]=useState({owner,bins:empty as Float32Array});
  useEffect(()=>{
    if(score || !transport.peaks)return;
    const sample=()=>{
      const next=transport.peaks!(end);
      setAudio(previous=>{
        if(previous.owner===owner){
          if(next.every((v,i)=>v<=previous.bins[i]!))return previous;
          for(let i=0;i<next.length;i++)next[i]=Math.max(next[i]!,previous.bins[i]!);
        }
        return {owner,bins:next};
      });
    };
    sample();
    if(playing){
      const timer=setInterval(sample,400);
      return ()=>clearInterval(timer);
    }
  },[transport,owner,end,playing,playing?null:position,score]);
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
      const fraction = Math.max(0, Math.min(1, (seek ?? transport.currentTime()) / end));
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
  },[transport,playing,end,playing?null:position,seek,width]);
  const commit=(time:number)=>{setSeek(null);void transport.seek(time);};
  const shape=score??(audio.owner===owner?audio.bins:empty);
  return <div className="meter" ref={meter} title={score?'Note activity':'Decoded audio peaks'}>
    {passage&&loop&&<div className="loop-tint" style={{left:loop.start/end*100+'%',width:(loop.end-loop.start)/end*100+'%'}}/>}
    <Wave peaks={shape} score={!!score}/>
    <div className="meter-played" ref={played}><Wave peaks={shape} score={!!score}/></div>
    <span className="needle" ref={needle}/>
    <input aria-label="Song position" type="range" min={0} max={end} step={.01} disabled={!ready}
      value={seek??position} aria-valuetext={(seek??position).toFixed(2)+' seconds'}
      onChange={event=>setSeek(event.target.valueAsNumber)}
      onPointerUp={event=>commit(event.currentTarget.valueAsNumber)} onPointerCancel={()=>setSeek(null)}
      onKeyUp={event=>commit(event.currentTarget.valueAsNumber)} onBlur={()=>setSeek(null)}/>
  </div>;
}
