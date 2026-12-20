import {useSongActivity, type Activity} from './activity';
import {History} from './History';
import {followLoop,type SongClock} from './loop';
import {VisualProvider,visualLanes} from './Visuals';
import {useWaveformLoop} from './WaveformLoop';
import { ArrangementView } from '@/features/arrangement/ArrangementView';
import { ListeningNotice, PlaybackOptions } from '@/features/transport/TransportControls';
import { songName } from '@/data/song';
import { Check, ChevronDown, History as HistoryIcon, Grid2X2, Repeat2, RotateCcw, ArrowRight, ChartNoAxesGantt, Pause, Play, SkipBack, CornerDownRight } from 'lucide-react';
import { type ComponentProps, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Surface } from './Surface';
import { Preview, type Layer } from './Preview';
import type { DevState, WorkspaceState } from '@/data/contract';
import { mixKey } from '@/data/mix';
import { Meter } from './Meter';
import { SoloContext, useSolo } from './Solo';
import type { Domains } from '@/state/domains';
import type { Transport, TransportSnapshot } from '@/transport/scheduler.js';
import type { GridBar } from '@/data/grid';
import { useAudition } from './audition';
import './canvas.css';

interface Props {
  source: DevState;
  progress?: WorkspaceState['progress'];
  title: string;
  domains: Domains;
  transport: Transport;
  base: string;
  retry: () => void;
}

function time(seconds:number) {
  return Math.floor(seconds/60)+':'+String(Math.floor(seconds%60)).padStart(2,'0');
}

// Audio demand and the clock publish much more often than editor state
// changes. Leave exact cursor updates to the meter and arrangement painters.
type EditorState = Pick<TransportSnapshot,
  'revision' | 'requestedRevision' | 'buildStatus' | 'liveOverload' | 'liveLimit' | 'duration' | 'playing' | 'ready' | 'mode' | 'requestedMode' | 'loop' | 'status'>;
function useEditorState(transport: Transport) {
  const read = useMemo(() => {
    let previous: EditorState | undefined;
    return () => {
      const {revision, requestedRevision, buildStatus, liveOverload, liveLimit, duration, playing, ready, mode, requestedMode, loop, status} = transport.getSnapshot();
      if (previous && previous.revision === revision && previous.duration === duration &&
        previous.requestedRevision === requestedRevision && previous.buildStatus === buildStatus && previous.liveOverload === liveOverload && previous.liveLimit === liveLimit &&
        previous.playing === playing && previous.ready === ready && previous.mode === mode &&
        previous.requestedMode === requestedMode && previous.loop === loop &&
        previous.status.kind === status.kind && previous.status.label === status.label &&
        previous.status.detail === status.detail) return previous;
      return previous = {revision, requestedRevision, buildStatus, liveOverload, liveLimit, duration, playing, ready, mode, requestedMode, loop, status};
    };
  }, [transport]);
  return useSyncExternalStore(transport.subscribe, read);
}

function Elapsed({transport}: {transport: Transport}) {
  const label = useSyncExternalStore(transport.subscribe, () => time(transport.getSnapshot().position));
  return <span>{label}</span>;
}

function PlayingSurface({transport, grid, sampleRate, end, ...props}: Omit<ComponentProps<typeof Surface>, 'step'> & {
  transport: Transport; grid: readonly GridBar[] | undefined; sampleRate: number; end: number;
}) {
  const tracksStep = props.edit.controls.some(c => c.type === 'Steps' || c.type === 'PianoRoll' || c.type === 'Curve');
  const step = useSyncExternalStore(transport.subscribe, () => {
    const {position, playing} = transport.getSnapshot();
    if (!tracksStep || !playing) return -1;
    const frame = position * sampleRate;
    const bar = grid?.find(b => frame >= b.startFrame && frame < b.endFrame);
    return Math.floor(16 * (bar ? (frame - bar.startFrame) / (bar.endFrame - bar.startFrame) : position / end)) % 16;
  });
  return <Surface {...props} step={step}/>;
}

function ProgressDots() {
  return <span className="progress-dots" aria-hidden><span/><span/><span/></span>;
}

// Only the present text belongs in the live region. A decorative copy of
// the previous value exits behind it, without affecting layout or focus.
function ProgressText({value}:{value:string}) {
  const [pair,setPair]=useState({current:value,previous:''});
  if(pair.current!==value)setPair({current:value,previous:pair.current});
  return <span className="progress-copy" key={value}>
    {pair.previous&&<span className="progress-out" aria-hidden data-text={pair.previous}/>}
    <span className="progress-in" onAnimationEnd={()=>{
      if(pair.previous)setPair({current:value,previous:''});
    }}>{value}</span>
  </span>;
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
  return {tempo,end,bars,sections,parts,sampleRate,grid,model:view.value};
}

type LoopMemory={current:{clock:SongClock;loop:ReturnType<Transport['getSnapshot']>['loop']}|null};
export default function Canvas(props:Props) {
  // A new take gets a fresh editor, but the project's selected passage survives.
  const prior=useRef<LoopMemory['current']>(null);
  const [expanded,setExpanded]=useState(true);
  const playable=useSyncExternalStore(props.transport.subscribe,()=>{
    const player=props.transport.getSnapshot();
    return player.ready&&player.revision===props.source.revision&&(!player.liveLimit||player.mode==='offline');
  });
  const activity=useSongActivity(props.source,props.progress,playable);
  return <Editor key={props.source.canvas?.session} {...props} prior={prior}
    notice={activity} expanded={expanded} toggle={()=>setExpanded(value=>!value)}/>;
}

function Editor({source,transport,domains,base,title,retry,prior,notice,expanded,toggle}:Props & {
  prior:LoopMemory;notice:Activity|null;expanded:boolean;toggle:()=>void;
}) {
  const snapshot=source.canvas;
  const [open,setOpen]=useState(false);
  const [map,setMap]=useState(false);
  const [browsing,setBrowsing]=useState(false);
  const historyButton=useRef<HTMLButtonElement>(null);
  const selected=source.canvasHistory?.find(item=>item.id===source.historyId);
  const hasHistory=!!source.canvasHistory?.length||!!snapshot?.variations?.length;
  const inHistory=browsing||!!source.comparing;
  const closeHistory=()=>{setBrowsing(false);historyButton.current?.focus();};
  const player=useEditorState(transport);
  const mix=useSyncExternalStore(domains.mixView.subscribe,domains.mixView.getSnapshot);
  const notes=useSyncExternalStore(domains.notePreviews.subscribe,domains.notePreviews.getSnapshot);
  const model=useSyncExternalStore(domains.arrangement.subscribe,domains.arrangement.getSnapshot);
  const [clock,setClock]=useState(()=>model.status==='ready'&&model.value.revision===player.revision?readClock(domains):null);
  useEffect(()=>{if(model.status==='ready'&&model.value.revision===player.revision)setClock(readClock(domains));},[domains,model,player.revision]);
  const end=Math.min(clock?.end || player.duration,player.duration)||source.durationSeconds;
  const waveform=useWaveformLoop(transport,player.loop,end);
  const active=player.revision===source.revision;
  const live=player.mode==='interactive'&&player.requestedMode==='interactive';
  const interactive=live&&!player.liveLimit;
  const recovering=live&&!!player.liveLimit&&!source.comparing;
  const edit=useAudition(base,source,interactive && active && mix.status!=='pending' && mix.status!=='loading',recovering);
  // The listener must be able to leave a historical take that exceeds a
  // live limit, even though its variation editor cannot accept changes.
  const canReturn=edit.ready||(!interactive&&!edit.submitting&&source.buildStatus==='ready');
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
  const solo=useSolo(transport,mix,labels,interactive,!active||edit.submitting);
  const mixLabel=solo.selected.length
    ? solo.selected.map(row=>labels.get(mixKey(row))??row.id).join(', ')+' soloed'
    : 'Mix adjusted';
  const mixNotice=solo.adjusted&&<div className="mix-notice">
    <button type="button" onClick={solo.reset} aria-label="Hear full mix"
      title={mixLabel+' · Hear full mix and reset listening changes'}>
      <RotateCcw/><span>Hear full mix</span>
    </button>
    <span title={mixLabel}>{solo.selected.length>1 ? `${solo.selected.length} soloed` : mixLabel}</span>
  </div>;
  const grid=clock?.grid?.status==='ready'?clock.grid.value.bars:undefined;
  const problem=source.buildError?.message || edit.failure || (mix.error!==player.liveLimit&&mix.error)
    || (player.status.kind==='error'&&!(player.liveLimit&&player.status.detail.startsWith(player.liveLimit))?player.status.detail:null);
  const activity=problem?null:notice;
  const busy=activity?.label==='Working'||activity?.label==='Updating';
  const showDetail=activity?expanded:!!source.takeNote;
  const initialLoop=useRef(false);
  const draftLoop=useRef<ReturnType<Transport['getSnapshot']>['loop']|undefined>(undefined);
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
  const overviewLanes=useMemo(()=>visualLanes(snapshot?.layout,clock?.model,parts.map(mixKey)),[snapshot?.layout,clock,parts]);
  useEffect(()=>{
    if(map)return;
    domains.previewLanes.set(overviewLanes);
    return ()=>domains.previewLanes.set([]);
  },[overviewLanes,domains,map]);
  useEffect(()=>{
    if(!clock||!player.ready||!active||clock.model.revision!==player.revision)return;
    const previous=prior.current;
    const current={revision:clock.model.revision,sampleRate:clock.sampleRate,end,sections:clock.sections};
    prior.current={clock:current,loop:player.loop};
    // An earlier experiment can be shorter or omit a section entirely.
    // Restore the draft's selection even when the comparison cleared it.
    if(source.comparing&&draftLoop.current===undefined)draftLoop.current=previous?previous.loop:player.loop;
    if(!source.comparing&&draftLoop.current!==undefined){
      const restore=draftLoop.current;
      draftLoop.current=undefined;
      initialLoop.current=true;
      if(restore?.start!==player.loop?.start||restore?.end!==player.loop?.end){
        const next=restore&&restore.end<=player.duration?restore:null;
        transport.setLoop(next);
        prior.current.loop=next;
      }
      return;
    }
    if(previous && previous.clock.revision!==current.revision && previous.loop){
      initialLoop.current=true;
      const next=followLoop(previous.clock,current,previous.loop);
      if(next?.start!==player.loop?.start||next?.end!==player.loop?.end){
        transport.setLoop(next);
        prior.current.loop=next;
      }
      return;
    }
    if(initialLoop.current||!snapshot)return;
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
  },[snapshot,source.comparing,clock,player.ready,player.revision,player.loop,player.playing,player.duration,end,transport,active,prior]);

  const switchView=()=>{setMap(!map);setOpen(false);};
  const toggleHistory=async()=>{
    setOpen(false);
    if(map||!inHistory){setMap(false);setBrowsing(true);return;}
    if(!source.comparing||await edit.take('current'))closeHistory();
  };
  const canvasLabel=<><Grid2X2/>Canvas</>;
  const arrangementLabel=<><ChartNoAxesGantt/>Arrangement</>;
  const total=loop ? Math.max(loop.end,end) : player.duration||end;
  return <main className="canvas-page">
    <header className="song-header">
      <div className="song-identity">
        <SongMark/><i aria-hidden/><h1 title={title}>{title}</h1>
        <span className="take">Take {selected?.take??(source.take??1)-(source.comparing?1:0)}</span>
        {activity&&<button type="button" className="progress-toggle" data-phase={activity.label}
          aria-label={activity.label==='Working'?'Agent working':undefined}
          aria-expanded={expanded} aria-controls="song-progress" onClick={toggle}>
          {!busy ? <Check className="progress-check" aria-hidden/>
            : expanded ? <span className="progress-dot" aria-hidden/> : <ProgressDots/>}
          <ProgressText value={activity.label}/>
          <ChevronDown className="progress-chevron" aria-hidden/>
        </button>}
      </div>
      <nav className="canvas-nav" aria-label="Song view">
        {map?<button key="switch" className="return-canvas" onClick={switchView}>{canvasLabel}</button>:<span aria-current="page">{canvasLabel}</span>}
        {map?<span aria-current="page">{arrangementLabel}</span>:<button key="switch" onClick={switchView}>{arrangementLabel}</button>}
      </nav>
      <div className="song-tools">
        {hasHistory&&<button type="button" className="history-toggle" title="History" aria-label="History"
          aria-pressed={!map&&inHistory} ref={historyButton}
          disabled={inHistory ? !!source.comparing&&!canReturn : held||!edit.ready}
          onClick={()=>void toggleHistory()}><HistoryIcon/><span>History</span></button>}
        <Preview open={open} setOpen={setOpen} transport={transport} mix={mix} layers={parts} revision={clock?.model.revision}
          sections={clock?.sections??[]} grid={grid} rate={clock?.sampleRate??source.sampleRate}
          end={end} loopLabel={loopLabel} ready={player.ready&&active}/>
      </div>
    </header>
    <div id="ac-channel-stage">
      <ListeningNotice state={player} transport={transport}/>
      <span className="sr-only" aria-live="polite">{solo.adjusted&&mixLabel}</span>
      {held||source.comparing?<div className="take-line" role="status">
        {held?<><strong>New take ready</strong>{source.incoming}
          <span>Save any variation you want before switching.</span><button onClick={()=>void edit.take('open')}>Open new take</button></>:
          <><strong>{selected?.label??'Previous take'}</strong>
            <span>Listening only</span>
            {map&&<button disabled={!canReturn} onClick={async()=>{if(await edit.take('current'))setBrowsing(false);}}>Back to current</button>}
          </>}
      </div>:<div className="progress-row" data-open={showDetail}>
        <div className="progress-clip">
          <div className="take-line" id={activity?'song-progress':undefined} data-phase={activity?.label} role="status"
            aria-atomic="true" hidden={!showDetail}>
            <ProgressText key={showDetail?1:0} value={activity?.detail??source.takeNote??''}/>
            {busy&&<ProgressDots/>}
          </div>
        </div>
      </div>}
      <section className="ac" aria-label="AudioCode canvas">
        <div className="work">
          {map?<div className="song-map"><ArrangementView domains={domains} transport={transport} retry={retry}
            song={{labels,select:()=>setOpen(false),mixNotice}}/></div>:
          inHistory?<History source={source} edit={edit} canReturn={canReturn} close={closeHistory}/>:
          snapshot?<SoloContext.Provider value={solo.context}>
            <VisualProvider domains={domains} waveform={waveform} model={active&&clock?.model.revision===player.revision?clock.model:undefined}
              layout={snapshot.layout} base={base} transport={transport} notes={notes} ready={edit.ready&&!problem}>
            <PlayingSurface transport={transport} grid={grid} sampleRate={source.sampleRate} end={end}
              edit={edit} snapshot={snapshot} held={held||(!interactive&&!recovering)}
              blocked={!!problem||!interactive} passage={passage}/>
            </VisualProvider>
          </SoloContext.Provider>:
          <div className="slot">
              <div className="face"><div className="head"><h2>Song overview</h2></div>
              <div className="wrapup"><div className="summary">{clock?.sections.length?clock.sections.map(s=>
                <button className="record" key={s.ordinal} onClick={()=>{transport.setLoop(null);void transport.seek(s.startFrame/clock.sampleRate);}}>
                  <CornerDownRight/>{songName(s.id)}<span className="tiny">{time(s.startFrame/clock.sampleRate)}</span><ArrowRight/>
                </button>):<button onClick={()=>setMap(true)}>Explore arrangement</button>}</div></div></div>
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
      <div className="deck">
        <button className="skip-back" aria-label="Return to start" title="Return to start" disabled={!player.ready} onClick={()=>void transport.seek(loop?.start??0)}><SkipBack/></button>
        <button id="play" className="primary play" aria-label={player.playing?'Pause':'Play'} aria-pressed={player.playing} aria-keyshortcuts="Space" title="Play / pause (Space)" disabled={!player.ready} onClick={()=>player.playing?transport.pause():void transport.play()}>
          {player.playing?<Pause/>:<Play/>}
        </button>
        <button className="repeat" aria-pressed={!!loop} aria-label={loop?'Exit loop':'Loop song'}
          title={loop?'Exit loop':'Loop song'} disabled={!player.ready} onClick={()=>transport.setLoop(loop?null:{start:0,end})}><Repeat2/></button>
        <div className="scrubber">
          <Elapsed transport={transport}/>
          <Meter transport={transport} end={total} views={notes.views} lanes={map?null:overviewLanes}/>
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
