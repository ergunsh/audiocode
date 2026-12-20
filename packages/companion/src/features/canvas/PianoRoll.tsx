import {useEffect, useState, useSyncExternalStore, type ReactNode, type CSSProperties} from 'react';
import {ChartNoAxesColumn, Redo2, RotateCcw, Trash2, Undo2} from 'lucide-react';
import {pitchName} from '@/music/notes';
import {maxRollNotes,type Control} from '../../../../sdk/src/canvas';
import {useCanvasTimeline} from './Visuals';
import {useScoreEditor,type ScoreNote,type ScoreHistory} from './useScoreEditor';
import {useScoreZoom} from './useScoreZoom';
import {PitchKeyboard,RollTools} from './RollTools';

function locationLabel(step:number) {
  return [1+Math.floor(step/16),1+Math.floor(step%16/4),1+step%4].join('.');
}

function Details({editor}:{editor:ReturnType<typeof useScoreEditor>}) {
  const {current:note} = editor;
  if (!note) return <footer className="score-details">Click an empty cell to add a note or select a note to edit it.</footer>;
  const beats = note.length/4;
  return <footer className="score-details">
    <strong>{pitchName(note.midi)}</strong>
    <span>MIDI <b>{note.midi}</b></span>
    <span><b>{(440*2**((note.midi-69)/12)).toFixed(2)}</b> Hz</span>
    <span>Start <b>{locationLabel(note.start)}</b></span>
    <span>Length <b>{beats} {beats===1?'beat':'beats'}</b></span>
    <label>Velocity <b>{note.velocity}</b>
      <input type="range" min={1} max={127} value={note.velocity} aria-label="Note velocity"
        onPointerDown={event=>editor.begin(event,'velocity',note)}
        onChange={event=>editor.velocity(event.target.valueAsNumber)}/>
    </label>
    <button aria-label="Delete note" title="Delete note (Backspace)" onClick={editor.remove}><Trash2/></button>
  </footer>;
}

const idle = ()=>()=>{};

export function PianoRoll({control,value,initial,change,busy,history,inlineHistory,children}:{
  control:Extract<Control,{bars:number}>; value:string; initial:string; change:(value:string)=>void;
  busy:boolean; history:ScoreHistory; inlineHistory?:boolean; children:ReactNode;
}) {
  const {transport,timeline,ready} = useCanvasTimeline();
  const time = useSyncExternalStore(transport?.subscribe??idle,()=>transport?.getSnapshot().position??0);
  const animate = useSyncExternalStore(transport?.subscribe??idle,()=>!!transport?.getSnapshot().playing);
  const bars = timeline?.grid?.status==='ready' ? timeline.grid.value.bars : [];
  const rate = timeline?.sampleRate??1;
  const frame = time*rate;
  const steps = control.bars*16;
  const position = (step:number) => step/steps*100+'%';
  // Map both directions through the actual beat frames of this repeat.
  const bar = bars.find(b=>b.startFrame<=frame && frame<b.endFrame);
  const beat = bar?.beats.find((_,i)=>frame<(bar.beats[i+1]?.frame??bar.endFrame));
  const end = bar && beat && (bar.beats[beat.beat]?.frame??bar.endFrame);
  const step = bar && beat && end && bar.numerator===4 && bar.denominator===4 ?
    (bar.bar%control.bars)*16+(beat.beat-1+(frame-beat.frame)/Math.max(1,end-beat.frame))*4 : undefined;
  function barAt(target:number) {
    const index = Math.floor(target/16);
    const start = Math.floor((bar?.bar??0)/control.bars)*control.bars;
    const dest = bars.find(b=>b.bar===start+index)??bars.find(b=>b.bar===index);
    return dest?.numerator===4 && dest.denominator===4 ? dest : undefined;
  }
  const [expanded,expand] = useState(false);
  const [showVelocity,setVelocity] = useState(true);
  const timelineZoom = useScoreZoom(steps);
  const {zoom,viewport,follow} = timelineZoom;
  const editor = useScoreEditor(expanded,steps,value,change,history);
  const {notes,rows,current,pitches} = editor;
  const {undo,redo} = history;
  const playing = (note:ScoreNote) => animate && step!==undefined && step>=note.start && step<note.start+note.length;

  function seek(target:number) {
    const dest = barAt(target);
    if (!dest || !transport || !ready) return;
    const index = Math.floor(target/4)%4;
    const from = dest.beats[index]!.frame;
    const to = dest.beats[index+1]?.frame??dest.endFrame;
    const time = (from+(to-from)*(target%4)/4)/rate;
    const {loop} = transport.getSnapshot();
    if (loop && (time<loop.start || time>=loop.end)) transport.setLoop(null);
    follow.current = true;
    void transport.seek(time);
  }
  // Let the user explore the clip during playback until the next seek or restart.
  useEffect(()=>{follow.current=true;},[animate,follow]);
  useEffect(()=>{
    const host = viewport.current;
    if (step===undefined || !animate || !follow.current || !host || host.scrollWidth<=host.clientWidth) return;
    const x = step/steps*host.scrollWidth;
    if (x<host.scrollLeft || x>=host.scrollLeft+host.clientWidth) host.scrollLeft = x;
  },[animate,step,steps,viewport,follow]);

  return <section className="module score-preview" data-expanded={expanded} aria-label={control.label} data-control="PianoRoll" data-module={control.id} aria-busy={busy} {...editor.handlers}>
    <header className="module-heading">
      <h2>{control.title}</h2>
      {children}
      {editor.total===maxRollNotes ? <span className="readout">64 note limit</span> : !expanded && <span className="readout">{editor.total} {editor.total===1?'note':'notes'}</span>}
      {expanded && inlineHistory && <>
        <button aria-label="Undo" title="Undo (⌘/Ctrl Z)" disabled={!undo} onClick={undo}><Undo2/></button>
        <button aria-label="Redo" title="Redo (⌘/Ctrl Shift Z)" disabled={!redo} onClick={redo}><Redo2/></button>
        <button aria-label="Reset notes" title="Reset notes" onClick={()=>{pitches.reset();change(initial);}}><RotateCcw/></button>
      </>}
      <RollTools pitches={pitches} expanded={expanded} expand={expand} timeline={timelineZoom} twoBars={control.bars===2}>
        <button aria-label="Velocity" aria-pressed={showVelocity} title="Show velocity lane" onClick={()=>setVelocity(!showVelocity)}>
          <ChartNoAxesColumn/><span>Velocity</span>
        </button>
      </RollTools>
    </header>
    <div className="steps score-field">
      <div className="score-body" ref={pitches.body} style={{'--rows':rows.length,'--steps':steps} as CSSProperties}>
        <PitchKeyboard pitches={pitches} selected={current?.midi} corner="1/16"
          velocity={expanded && showVelocity}/>
        <div className="score-window" ref={viewport} onTouchMove={()=>{follow.current=false;}}>
          <div className="score-track" style={{width:zoom*100+'%'}}>
            <div className="score-ruler">
              {Array.from({length:steps/4},(_,i)=><button key={i} disabled={!ready||!barAt(i*4)} aria-label={'Seek to beat '+(i+1)}
                onClick={event=>{
                  // Button activation from the keyboard goes to the beat. Pointer clicks
                  // use the actual position inside it, including after scrolling or zoom.
                  const {left,width} = event.currentTarget.getBoundingClientRect();
                  const offset = event.detail && width ? Math.max(0,Math.min(.99999,(event.clientX-left)/width)) : 0;
                  seek((i+offset)*4);
                }}>
                {1+Math.floor(i/4)}.{1+i%4}
              </button>)}
            </div>
            <div className="score-grid" ref={editor.grid} tabIndex={-1}
              onPointerDown={event=>editor.begin(event,'draw')}>
              {rows.map(midi=><div key={midi} className="score-row" data-sharp={pitchName(midi).includes('♯')}
                data-selected={midi===current?.midi}/>)}
              {notes.map(note=>{
                const name = pitchName(note.midi);
                return <button key={note.id} className="score-note"
                  aria-label={name+' · '+locationLabel(note.start)}
                  aria-pressed={current===note} data-active={playing(note)}
                  onClick={()=>editor.select(note)} onFocus={()=>editor.select(note)}
                  onPointerDown={event=>{
                    event.stopPropagation();
                    const resize = event.target instanceof HTMLElement && event.target.matches('i');
                    editor.begin(event,resize?'resize':'move',note);
                  }}
                  style={{top:rows.indexOf(note.midi)/rows.length*100+'%',left:position(note.start),
                    width:position(note.length)}}>
                  <span>{name}</span><i aria-hidden="true"/>
                </button>;
              })}
            </div>
            {expanded && showVelocity && <div className="score-velocity" aria-hidden="true">
              {[...notes].sort((a,b)=>b.velocity-a.velocity).map(note=><i key={note.id} data-selected={current===note}
                style={{left:position(note.start),height:note.velocity/127*100+'%'}}/>)}
            </div>}
            {step!==undefined && <div className="score-playhead" style={{left:position(step)}}/>}
          </div>
        </div>
      </div>
    </div>
    {expanded && <Details editor={editor}/>}
  </section>;
}
