import { ArrangementView } from '@/features/arrangement/ArrangementView';
import { PlaybackOptions } from '@/features/transport/TransportControls';
import { songName } from '@/data/song';
import { Grid2X2, Repeat2, ArrowRight, ChartNoAxesGantt, Pause, Play, SkipBack, CornerDownRight } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Surface } from './Surface';
import { Preview, type Layer } from './Preview';
import type { DevState } from '@/data/contract';
import { mixKey } from '@/data/mix';
import { Meter } from './Meter';
import { SoloContext, useSolo } from './Solo';
import type { Domains } from '@/state/domains';
import type { Transport } from '@/transport/scheduler.js';
import type { KnobSession } from './Knobs';
import { useAudition } from './audition';
import './canvas.css';

interface Props {
  source: DevState;
  title: string;
  domains: Domains;
  transport: Transport;
  base: string;
  retry: () => void;
}

function time(seconds:number) {
  return Math.floor(seconds/60)+':'+String(Math.floor(seconds%60)).padStart(2,'0');
}

function SongMark() {
  return <svg className="song-mark" aria-hidden viewBox="0 0 28 28" fill="currentColor">
    <path d="M1 11h3v7H1zm5-5h3v16H6zm5-4h3v24h-3zm5 6h3v13h-3zm5-3h3v18h-3zm5 7h2v5h-2z"/>
  </svg>;
}

function readClock(domains:Domains) {
  const view = domains.arrangement.getSnapshot();
  if (view.status !== 'ready') return null;
  const {grid,spans,sampleRate,parts} = view.value;
  const bar = grid?.status==='ready' && grid.value.bars[0];
  const tempo = bar && bar.beats[1] && bar.beats[0]
    ? 60*sampleRate/(bar.beats[1].frame-bar.beats[0].frame)*4/bar.denominator : null;
  const sections = spans.filter(s=>s.kind==='section');
  const end = sections.reduce((n,s)=>Math.max(n,s.endFrame),0)/sampleRate;
  const bars = sections.reduce((n,s)=>Math.max(n,Number(s.endBars.numerator)/Number(s.endBars.denominator)),0);
  return {tempo,end,bars,sections,parts,sampleRate,grid};
}

export default function Canvas({source,transport,domains,base,title,retry}:Props) {
  const snapshot=source.canvas;
  const [knobMemory]=useState<KnobSession>(()=>new Map());
  const [open,setOpen]=useState(false);
  const [map,setMap]=useState(false);
  const player=useSyncExternalStore(transport.subscribe,transport.getSnapshot);
  const mix=useSyncExternalStore(domains.mixView.subscribe,domains.mixView.getSnapshot);
  const notes=useSyncExternalStore(domains.notePreviews.subscribe,domains.notePreviews.getSnapshot);
  const model=useSyncExternalStore(domains.arrangement.subscribe,domains.arrangement.getSnapshot);
  const [clock,setClock]=useState(()=>readClock(domains));
  useEffect(()=>{if(model.status==='ready')setClock(readClock(domains));},[domains,model]);
  const end=Math.min(clock?.end || player.duration,player.duration)||source.durationSeconds;
  const active=player.revision===source.revision;
  const edit=useAudition(base,source,active && mix.status!=='pending' && mix.status!=='loading');
  const parts=useMemo(()=>{
    const labels=new Map(edit.controls.flatMap(c=>c.kind?[[mixKey({id:c.id,kind:c.kind}),c.label] as const]:[]));
    const nodes=new Map(clock?.parts.nodes.map(node=>[node.key,node]));
    const layers:Layer[]=[];
    for(const lane of clock?.parts.lanes??[]){
      const node=nodes.get(lane.key);
      if(node&&node.kind!=='master')layers.push({kind:node.kind,id:node.id,label:labels.get(node.key)??songName(node.id)});
    }
    return layers;
  },[edit.controls,clock]);
  const labels=useMemo(()=>new Map(parts.map(part=>[mixKey(part),part.label])),[parts]);
  const solo=useSolo(transport,mix,labels,player.mode==='interactive'&&player.requestedMode==='interactive',
    !active||edit.submitting);
  const grid=clock?.grid?.status==='ready'?clock.grid.value.bars:undefined;
  const frame=player.position*source.sampleRate;
  const bar=grid?.find(b=>frame>=b.startFrame&&frame<b.endFrame);
  const step=player.playing?Math.floor(16*(bar?(frame-bar.startFrame)/(bar.endFrame-bar.startFrame):player.position/end))%16:-1;
  const problem=source.buildError?.message || edit.failure || mix.error || (player.status.kind==='error'?player.status.detail:null);
  const initialLoop=useRef(false);
  const held=source.incoming!==undefined;
  const {loop}=player;
  const passage=loop && (loop.start>0 || Math.abs(loop.end-end)>.001)
    ? {startFrame:Math.round(loop.start*source.sampleRate),endFrame:Math.round(loop.end*source.sampleRate),sampleRate:source.sampleRate} : undefined;

  const loopLabel=useMemo(()=>{
    if(!passage)return '';
    const first=grid?.find(b=>b.startFrame===passage.startFrame);
    const last=grid?.find(b=>b.endFrame===passage.endFrame);
    if(first && last)return first===last?'Bar '+(first.bar+1):'Bars '+(first.bar+1)+'–'+(last.bar+1);
    return (passage.startFrame/passage.sampleRate).toFixed(2)+'–'+(passage.endFrame/passage.sampleRate).toFixed(2)+' s';
  },[grid,passage?.startFrame,passage?.endFrame,passage?.sampleRate]);
  const overviewLanes=useMemo(()=>parts.slice(0,32).map(mixKey),[parts]);
  useEffect(()=>{
    if(map)return;
    domains.previewLanes.set(overviewLanes);
    return ()=>domains.previewLanes.set([]);
  },[overviewLanes,domains,map]);
  useEffect(()=>{
    if(initialLoop.current||!snapshot||!clock||!player.ready)return;
    const focus=snapshot.loopBars;
    if(focus && !clock.grid)return;
    initialLoop.current=true;
    if(player.loop || player.playing || end>player.duration)return;
    if(focus && clock.grid?.status==='ready'){
      const bars=clock.grid.value.bars;
      const from=bars.find(b=>b.bar===focus[0]-1),to=bars.find(b=>b.bar===focus[1]-1);
      if(from&&to){
        const start=from.startFrame/clock.sampleRate;
        transport.setLoop({start,end:Math.min(player.duration,to.endFrame/clock.sampleRate)});
        if(start>0)void transport.seek(start);
        return;
      }
    }
    transport.setLoop({start:0,end});
  },[snapshot,clock,player.ready,player.loop,player.playing,player.duration,end,transport]);

  const switchView=()=>{setMap(!map);setOpen(false);};
  const canvasLabel=<><Grid2X2/>Canvas</>;
  const arrangementLabel=<><ChartNoAxesGantt/>Arrangement</>;
  const total=loop ? Math.max(loop.end,end) : player.duration||end;
  return <main className="canvas-page">
    <header className="song-header">
      <div className="song-identity">
        <SongMark/><i aria-hidden/><h1 title={title}>{title}</h1>
        <span className="take">Take {(source.take??1)-(source.comparing?1:0)}</span>
      </div>
      <nav className="canvas-nav" aria-label="Song view">
        {map?<button key="switch" className="return-canvas" onClick={switchView}>{canvasLabel}</button>:<span aria-current="page">{canvasLabel}</span>}
        {map?<span aria-current="page">{arrangementLabel}</span>:<button key="switch" onClick={switchView}>{arrangementLabel}</button>}
      </nav>
      <div className="song-tools">
        <Preview open={open} setOpen={setOpen} transport={transport} mix={mix} layers={parts}
          sections={clock?.sections??[]} grid={grid} rate={clock?.sampleRate??source.sampleRate}
          end={end} loopLabel={loopLabel} ready={player.ready&&active}/>
      </div>
    </header>
    <div id="ac-channel-stage">
      {(held||source.previous||source.takeNote)&&<div className="take-line" role="status">
        {held?<><strong>New take ready</strong>{source.incoming}
          <span>Save any variation you want before switching.</span><button onClick={()=>void edit.take('open')}>Open new take</button></>:
          <>{source.comparing?'Playing previous take':source.takeNote}
          {source.previous&&<button disabled={!edit.ready||model.status==='loading'} onClick={()=>void edit.take(source.comparing?'current':'previous')}>
            {source.comparing?'Back to current take':'Hear previous take'}</button>}</>}
      </div>}
      <section className="ac" aria-label="AudioCode canvas">
        <div className="work">
          {map?<div className="song-map"><ArrangementView domains={domains} transport={transport} retry={retry}
            song={{labels,select:()=>setOpen(false)}}/></div>:
          snapshot&&!source.comparing?<SoloContext.Provider value={solo.context}>
            <Surface edit={edit} snapshot={snapshot} step={step} held={held}
              memory={knobMemory} blocked={!!problem} passage={passage}/>
          </SoloContext.Provider>:
          <div className="slot">
            {source.comparing?<div className="face"><div className="head"><h2>Previous take</h2></div>
              <div className="wrapup"><button onClick={()=>void edit.take('current')}>Back to current take</button></div></div>:
              <div className="face"><div className="head"><h2>Song overview</h2></div>
              <div className="wrapup"><div className="summary">{clock?.sections.length?clock.sections.map(s=>
                <button className="record" key={s.ordinal} onClick={()=>{transport.setLoop(null);void transport.seek(s.startFrame/clock.sampleRate);}}>
                  <CornerDownRight/>{songName(s.id)}<span className="tiny">{time(s.startFrame/clock.sampleRate)}</span><ArrowRight/>
                </button>):<button onClick={()=>setMap(true)}>Explore arrangement</button>}</div></div></div>}
          </div>}
        </div>
      </section>
      <div className="canvas-message" data-notice={!problem && edit.ready && !!edit.message || undefined} role="status">{problem?<><strong>{source.buildError?'Update failed. The last take is still available.':'Could not update playback.'}</strong> <button onClick={()=>{
        if(edit.failure)edit.retry();
        else if(mix.error)transport.refreshMix?.();
        else if(!source.buildError && player.status.label==='Connection interrupted')void transport.play();
        else void transport.rebuild();
      }}>{!source.buildError&&!edit.failure&&!mix.error&&player.status.label==='Connection interrupted'?'Retry playback':'Retry'}</button><details><summary>Technical details</summary>{problem}</details></>:(edit.ready&&edit.message)}</div>
    </div>
    <footer className="song-player" aria-label="Playback controls">
      {solo.adjusted&&<div className="mix-notice">
        <span aria-live="polite">{solo.selected.length?solo.selected.map(row=>labels.get(mixKey(row))??row.id).join(', ')+' soloed':'Mix adjusted'}</span>
        <button onClick={solo.reset}>Hear full mix</button>
      </div>}
      <div className="deck">
        <button className="skip-back" aria-label="Return to start" title="Return to start" disabled={!player.ready} onClick={()=>void transport.seek(loop?.start??0)}><SkipBack/></button>
        <button id="play" className="primary play" aria-label={player.playing?'Pause':'Play'} aria-pressed={player.playing} aria-keyshortcuts="Space" title="Play / pause (Space)" disabled={!player.ready} onClick={()=>player.playing?transport.pause():void transport.play()}>
          {player.playing?<Pause/>:<Play/>}
        </button>
        <button className="repeat" aria-pressed={!!loop} aria-label={loop?'Exit loop':'Loop song'}
          title={loop?'Exit loop':'Loop song'} disabled={!player.ready} onClick={()=>transport.setLoop(loop?null:{start:0,end})}><Repeat2/>{passage&&<span>{loopLabel}</span>}</button>
        <div className="scrubber">
          <span>{time(player.position)}</span>
          <Meter passage={!!passage} transport={transport} end={total} views={notes.views} lanes={map?null:overviewLanes}/>
          <span>{time(Math.round(total))}</span>
        </div>
        <div className="metadata">
          {clock?.tempo&&<span>{Number(clock.tempo.toFixed(1))} BPM</span>}
          {!!clock?.bars&&<span>{Number(clock.bars.toFixed(2))} {clock.bars===1?'bar':'bars'}</span>}
        </div>
        <PlaybackOptions transport={transport}/>
      </div>
    </footer>
  </main>;
}
