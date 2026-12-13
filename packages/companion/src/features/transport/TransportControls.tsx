import { useState, useSyncExternalStore, type ReactNode } from 'react';
import { Pause, Play, SkipBack, RefreshCw, Repeat2, RotateCcw, Ellipsis } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Slider } from '@/components/ui/slider';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import type { Domains } from '@/state/domains';
import type { Transport, PlaybackMode, ListeningPolicy } from '@/transport/scheduler.js';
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
    {(state.buildStatus==='error'||state.status.kind==='error')&&<p className="transport-alert" role="alert">{state.status.label} · {state.status.detail}</p>}
  </section>;
}

const noClock = () => () => {};
export function PlaybackOptions({transport,fixedMode=false}:{transport:Transport;fixedMode?:boolean}) {
  // The host updates status and ownership. Only a visible seek control
  // needs the per-tick clock, including after a pointer commit while paused.
  const [open,setOpen]=useState(false);
  const state=useSyncExternalStore(open ? transport.subscribe : noClock, transport.getSnapshot);
  const [draft,setDraft]=useState<number|null>(null);
  return (
      <details className="playback-options" onToggle={event=>setOpen(event.currentTarget.open)}><summary aria-label="Playback options"><Ellipsis/></summary><div className="playback-options-panel">
        <div className="transport-option-actions"><Button size="sm" variant="ghost" aria-label="Replay audition" title="Replay from the last audition start or loop start" disabled={!state.ready} onClick={() => void transport.replay()}><RotateCcw/>Replay audition</Button><Button variant="ghost" size="sm" aria-label="Rebuild project" onClick={() => void transport.rebuild()}><RefreshCw/>Rebuild</Button></div>
        {!fixedMode&&<>
        <Select value={state.requestedMode} onValueChange={value => transport.selectMode(value as PlaybackMode)}><SelectTrigger aria-label="Playback mode"><SelectValue/></SelectTrigger><SelectContent><SelectItem value="interactive">Interactive</SelectItem><SelectItem value="exact">Exact</SelectItem><SelectItem value="fast">Fast</SelectItem></SelectContent></Select>
        <Select value={state.listeningPolicy ?? 'responsive'} disabled={!state.ready || state.playing} onValueChange={value => transport.selectListeningPolicy?.(value as ListeningPolicy)}><SelectTrigger aria-label="Listening stability"><SelectValue/></SelectTrigger><SelectContent><SelectItem value="responsive">Responsive (150 ms)</SelectItem><SelectItem value="stable">Stable (350 ms)</SelectItem></SelectContent></Select>
        <p className="transport-footnote">{state.playing ? 'Pause to change listening stability.' : 'Stable helps prevent interruptions; live edits and mix changes may take up to 200 ms longer.'}</p>
        </>}
        <div className="seek-row"><Slider aria-label="Seek position in seconds" min={0} max={Math.max(state.duration,1)} step={0.01} value={[draft ?? state.position]} disabled={!state.ready} onValueChange={value => setDraft(value[0] ?? 0)} onValueCommit={value => {setDraft(null); void transport.seek(value[0] ?? 0);}}/></div>
        <div className="status-row"><div role="status" aria-live="polite"><strong id="status-label">{state.status.label}</strong><span id="status-detail">{state.status.detail}</span></div></div>
        <div className="transport-footnote">{state.projectPath} <span id="playing-revision">{state.revision}</span><span id="playing-mode">{state.mode === 'interactive' ? 'Interactive · approximate transport state' : state.mode === 'exact' ? 'Exact playback' : 'Fast · approximate mastering'}</span></div>
      </div></details>
  );
}
