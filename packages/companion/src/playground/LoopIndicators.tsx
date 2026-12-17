import {useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore} from 'react';
import {Repeat2} from 'lucide-react';
import {InteractiveRuler} from '@/features/arrangement/InteractiveRuler';
import {Meter} from '@/features/canvas/Meter';
import {StepRuler, Visual, VisualProvider} from '@/features/canvas/Visuals';
import {useWaveformLoop} from '@/features/canvas/WaveformLoop';
import {LoopSurface} from '@/features/transport/LoopSelection';
import {paintArrangement, type GeometryRow} from '@/music/arrangement';
import {createDomains} from '@/state/domains';
import type {LoopRange, Transport} from '@/transport/scheduler.js';
import {model, previewClock, sampleNotes, sampleSignals} from './fixtures';

const {durationFrames, sampleRate, revision} = model;
const duration = durationFrames/sampleRate;
const grid = model.grid?.status==='ready' ? model.grid.value : undefined;
const notes = sampleNotes({});
const lead = notes.views[0]!;
const drums = {...lead,lane:'drums',notes:lead.notes.filter((_,i)=>i%2===0 || i%8===7)};
const rows:GeometryRow[] = [lead,drums].map(({lane},i)=>({
  id:i?'drums':'lead', lane:{...model.parts.lanes[0]!,key:lane},
  regions:[{start:0,end:durationFrames}],
}));
const lanes = [lead.lane];
const signals = sampleSignals({type:'Stack',children:[
  {type:'Waveform',source:'master'}, {type:'Envelope',source:'room'},
]}, {});
const partial = {start:.5,end:1.5};
const full = {start:0,end:duration};
const presets = [
  {name:'Off',range:null},
  {name:'Partial bar',range:partial},
  {name:'One bar',range:{start:0,end:2}},
  {name:'Two bars',range:{start:2,end:6}},
  {name:'Whole song',range:full},
];

function Playhead({transport}:{transport:Transport}) {
  const position = useSyncExternalStore(transport.subscribe,transport.currentTime);
  return <i className="visual-cursor" style={{left:position/duration*100+'%'}}/>;
}

// Use the timeline's actual ruler, track painter and loop surface without
// mounting its mix, zoom and inspector controls in the comparison.
function Timeline({transport,dark}:{transport:Transport;dark:boolean}) {
  const host = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [width,setWidth] = useState(0);
  useLayoutEffect(()=>{
    const element = host.current!;
    const resize = () => setWidth(element.clientWidth);
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    resize();
    return ()=>observer.disconnect();
  },[]);
  useLayoutEffect(()=>{
    if (canvas.current && width) paintArrangement(canvas.current,rows,durationFrames,width,0,'',grid,
      undefined,[lead,drums],[],44,undefined,88);
  },[width,dark]);
  return <figure className="visual">
    <figcaption><strong>Arrangement timeline</strong><span>4 bars</span></figcaption>
    <div className="pg-timeline" ref={host}>
      {grid && <InteractiveRuler transport={transport} revision={revision} grid={grid}
        start={0} end={durationFrames} duration={durationFrames} rate={sampleRate} width={width}/>}
      <LoopSurface className="pg-tracks" transport={transport} revision={revision} from={0} to={durationFrames} rate={sampleRate}>
        <canvas key={String(dark)} ref={canvas} aria-label="Lead and drum tracks"/>
        <Playhead transport={transport}/>
      </LoopSurface>
    </div>
  </figure>;
}

function EditorRulers({transport,animate}:{transport:Transport;animate:boolean}) {
  const step = useSyncExternalStore(transport.subscribe,()=>animate ? Math.floor(transport.currentTime()*8)%16 : -1);
  return <figure className="visual pg-editors">
    <figcaption><strong>Editor rulers</strong><span>Current bar</span></figcaption>
    {['Steps','Curve','Piano roll'].map(title=><div key={title}>
      <span>{title}</span>
      <StepRuler title={title+' editor'} count={title==='Steps'?16:8} step={step}/>
    </div>)}
  </figure>;
}

function Player({transport,loop}:{transport:Transport;loop:LoopRange|null}) {
  const position = useSyncExternalStore(transport.subscribe,()=>transport.currentTime().toFixed(2));
  return <footer className="song-player">
    <div className="deck">
      <strong>Playback</strong>
      <button className="repeat" aria-label={loop?'Exit playback loop':'Loop song'} aria-pressed={!!loop}
        title={loop?'Exit loop':'Loop song'} onClick={()=>transport.setLoop(loop?null:full)}><Repeat2/></button>
      <div className="scrubber">
        <span>{position} s</span>
        <Meter transport={transport} end={duration} views={notes.views} lanes={lanes}/>
        <span>{duration.toFixed(2)} s</span>
      </div>
    </div>
  </footer>;
}

export function LoopIndicators({animate,dark}:{animate:boolean;dark:boolean}) {
  const [domains] = useState(()=>createDomains());
  const [{transport,tick}] = useState(()=>previewClock(model));
  const loop = useSyncExternalStore(transport.subscribe,()=>transport.getSnapshot().loop);
  const waveform = useWaveformLoop(transport,loop);
  // Start plot presets from the full song, just as a drag on a fresh plot would.
  // Song presets go straight to the transport and let the plots follow the passage.
  const [plotPreset,setPlotPreset] = useState<LoopRange|null>(partial);
  useEffect(()=>{
    if (!plotPreset || loop) return;
    waveform.select(plotPreset);
    setPlotPreset(null);
  },[plotPreset,loop,waveform]);
  function preset(range:LoopRange|null) {
    const plot = range && range.end<=2;
    transport.setLoop(plot?null:range);
    setPlotPreset(plot?range:null);
    if (!range) void transport.seek(0);
  }
  useEffect(()=>{
    if (!animate) return;
    let last = performance.now();
    const timer = setInterval(()=>{
      const now = performance.now();
      tick((now-last)/1000,duration);
      last = now;
    },1000/30);
    return ()=>clearInterval(timer);
  },[animate,tick]);
  return <section className="pg-loops" aria-label="Loop comparison">
    <div className="pg-loop-presets" role="group" aria-label="Loop presets">
      {presets.map(({name,range})=><button key={name}
        aria-pressed={range?.start===loop?.start && range?.end===loop?.end}
        onClick={()=>preset(range)}>{name}</button>)}
    </div>
    <div className="canvas-page">
      <VisualProvider model={model} domains={domains} transport={transport} waveform={waveform}
        signals={signals} notes={notes} ready base="">
        <div className="slot pg-loop-grid">
          <Visual view={{type:'Arrangement',title:'Song sections'}}/>
          <Timeline transport={transport} dark={dark}/>
          <Visual view={{type:'Waveform',source:'master',title:'Waveform'}}/>
          <Visual view={{type:'Envelope',source:'room',title:'Envelope'}}/>
          <Visual view={{type:'PianoRoll',source:'lead',title:'Piano roll'}}/>
          <EditorRulers transport={transport} animate={animate}/>
        </div>
        <Player transport={transport} loop={loop}/>
      </VisualProvider>
    </div>
  </section>;
}
