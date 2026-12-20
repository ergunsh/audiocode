import { useState, useSyncExternalStore, type ReactNode } from 'react';
import { Pause, Play, SkipBack, RefreshCw, Repeat2, RotateCcw, Ellipsis } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { PositionSlider } from './LoopSelection';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import type { Domains } from '@/state/domains';
import type { Transport, TransportSnapshot, ListeningPolicy } from '@/transport/scheduler.js';
export const formatTime = (seconds: number) => {
  const ticks=Math.round(seconds*100);
  return `${Math.floor(ticks/6000).toString().padStart(2,'0')}:${((ticks%6000)/100).toFixed(2).padStart(5,'0')}`;
};
export function TransportControls({transport,domains,children,fixedMode=false}: {transport: Transport;domains:Domains;children?:ReactNode;fixedMode?:boolean}) {
  const state = useSyncExternalStore(transport.subscribe, transport.getSnapshot);
  const arrangement = useSyncExternalStore(domains.arrangement.subscribe,domains.arrangement.getSnapshot);
  const model=arrangement.status==='ready'?arrangement.value:null;
  const frame=state.position*(model?.sampleRate??48000);
  const bar=model?.grid?.status==='ready'?model.grid.value.bars.find(bar=>bar.startFrame<=frame&&bar.endFrame>frame):null;
  const beat=bar?.beats.filter(beat=>beat.frame<=frame).at(-1);
  const beatFrames=bar?(bar.endFrame-bar.startFrame)/bar.numerator:1;
  const subdivision=beat?Math.min(4,Math.floor((frame-beat.frame)/beatFrames*4)+1):1;
  const position=bar?`${bar.bar+1}.${beat?.beat??1}.${subdivision}`:'—';
  return <section className="transport" aria-label="Playback controls">
    <div className="transport-row">
      <Button size="icon" variant="ghost" aria-label="Return to start" disabled={!state.ready} onClick={() => void transport.seek(0)}><SkipBack/></Button>
      <Button aria-keyshortcuts="Space" title="Play / pause (Space)" id="play" size="icon" aria-label={state.playing ? 'Pause' : 'Play'} aria-pressed={state.playing} disabled={!state.ready} onClick={() => state.playing ? transport.pause() : void transport.play()}>{state.playing ? <Pause/> : <Play/>}{!fixedMode&&<span>{state.playing ? 'Pause' : 'Play'}</span>}</Button>
      <div className="transport-position"><strong aria-label="Musical position">{position}</strong><span id="elapsed" role="timer" aria-live="off">{formatTime(state.position)}</span></div>
      {state.loop ? <Button className="loop-button" aria-label="Exit loop" title="Exit loop" variant="outline" onClick={() => transport.setLoop(null)}><Repeat2/><span>Exit loop</span></Button> : null}
      {children}
      <PlaybackOptions transport={transport} fixedMode={fixedMode}/>
    </div>
    {!fixedMode&&<LiveLimitNotice state={state} transport={transport}/>}
    {(state.buildStatus==='error'||state.status.kind==='error')&&<p className="transport-alert" role="alert">{state.status.label} · {state.status.detail}</p>}
  </section>;
}

export function LiveLimitNotice({state,transport}:{state:Pick<TransportSnapshot,'revision'|'requestedRevision'|'liveLimit'|'buildStatus'>;transport:Transport}) {
  if(!state.liveLimit)return null;
  return <div role="status" className="listening-notice">
    <span>Live playback unavailable for {state.requestedRevision}. {state.liveLimit}
      {state.revision&&state.revision!==state.requestedRevision&&` The previous take (${state.revision}) is still selected.`}
    </span>
    {state.buildStatus==='ready'&&transport.retryLive&&<button onClick={()=>void transport.retryLive?.()}>Retry live playback</button>}
  </div>;
}

const noClock = () => () => {};
export function PlaybackOptions({transport,fixedMode=false}:{transport:Transport;fixedMode?:boolean}) {
  // The host updates status and ownership. Only a visible seek control
  // needs the per-tick clock, including after a pointer commit while paused.
  const [open,setOpen]=useState(false);
  const state=useSyncExternalStore(open ? transport.subscribe : noClock, transport.getSnapshot);
  return (
      <details className="playback-options" onToggle={event=>setOpen(event.currentTarget.open)}><summary aria-label="Playback options"><Ellipsis/></summary><div className="playback-options-panel">
        <div className="transport-option-actions"><Button size="sm" variant="ghost" aria-label="Replay audition" title="Replay from the last audition start or loop start" disabled={!state.ready} onClick={() => void transport.replay()}><RotateCcw/>Replay audition</Button><Button variant="ghost" size="sm" aria-label="Rebuild project" onClick={() => void transport.rebuild()}><RefreshCw/>Rebuild</Button></div>
        {!fixedMode&&<>
        <Select value={state.listeningPolicy ?? 'responsive'} disabled={!state.ready || state.playing} onValueChange={value => transport.selectListeningPolicy?.(value as ListeningPolicy)}><SelectTrigger aria-label="Listening stability"><SelectValue/></SelectTrigger><SelectContent><SelectItem value="responsive">Responsive (150–350 ms)</SelectItem><SelectItem value="stable">Stable (350 ms)</SelectItem></SelectContent></Select>
        {state.playing&&state.liveBufferSeconds!==undefined&&
          <p className="transport-footnote">Buffer target {Math.round(state.liveBufferSeconds*1000)} ms · Processing lead {Math.round((state.processingLeadSeconds??0)*1000)} ms. A longer buffer can delay live changes.</p>}
        <p className="transport-footnote">{state.playing ? 'Pause to change listening stability.' : 'Stable helps prevent interruptions. Live edits and mix changes may take up to 200 ms longer.'}</p>
        </>}
        <div className="seek-row">
          <PositionSlider className="position-track" state={state} transport={transport} end={state.duration} label="Seek position in seconds">
            <span className="position-thumb" style={{left:(state.duration?100*state.position/state.duration:0)+'%'}}/>
          </PositionSlider>
        </div>
        <div className="status-row"><div role="status" aria-live="polite"><strong id="status-label">{state.status.label}</strong><span id="status-detail">{state.status.detail}</span></div></div>
        <div className="transport-footnote">{state.projectPath} <span id="playing-revision">{state.revision}</span><span id="playing-mode">{state.mode === 'interactive' ? 'Live mastering and seeks can differ from export.' : 'Rendered audio'}</span></div>
      </div></details>
  );
}
