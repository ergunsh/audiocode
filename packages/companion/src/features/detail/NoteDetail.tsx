import {LoopSurface} from '../transport/LoopSelection';
import {useEffect,useMemo,useRef,useState,useSyncExternalStore} from 'react';
import {ChevronRight} from 'lucide-react';
import {MusicalRuler} from '../arrangement/MusicalRuler';
import type {MusicalGrid} from '@/data/grid';
import {TimelineNavigation} from '../arrangement/TimelineNavigation';
import {Button} from '@/components/ui/button';
import type {Arrangement} from '@/data/arrangement';
import {noteEnd,noteViewport,projectNotes,type NoteView} from '@/data/notes';
import {hitNote,noteActivityPainter,noteGeometry,paintNotes,pitchName,NOTE_HEIGHT,KEY_WIDTH} from '@/music/notes';
import type {Domains} from '@/state/domains';
import type {Transport} from '@/transport/scheduler.js';
const seconds=(frame:number,rate:number)=>(frame/rate).toFixed(3);
export function NoteDetail({model,lane,domains,transport,retry,navigation=true}:{model:Arrangement;lane:string;domains:Domains;transport:Transport;retry:()=>void;navigation?:boolean}){
  const preferences=useSyncExternalStore(domains.preferences.subscribe,domains.preferences.getSnapshot);
  const state=useSyncExternalStore(domains.notes.subscribe,domains.notes.getSnapshot);
  const saved=preferences.projects[model.projectPath],range=noteViewport(model,saved);
  const ready=state.status==='ready'&&state.value.projectPath===model.projectPath&&state.value.revision===model.revision&&state.value.generation===model.generation&&state.value.lane===lane?state.value:null;
  const projected=useMemo(()=>ready?projectNotes(ready,range.start,range.end):null,[ready,range.start,range.end]);
  return <section className="note-detail" aria-label="Selected part notes">
    {navigation&&<div className="detail-toolbar"><TimelineNavigation model={model} lane={lane} domains={domains}/></div>}
    {ready?<ReadyNotes key={JSON.stringify([ready.revision,ready.generation,lane])} view={projected!} updating={ready.start>range.start||ready.end<range.end} transport={transport} grid={model.grid?.status==='ready'?model.grid.value:undefined}/>:state.status==='error'?<div className="detail-message" role="alert"><p>{state.message}</p><Button variant="outline" onClick={retry}>Retry notes</Button></div>:<p className="detail-message" role="status">Loading effective notes…</p>}
  </section>;
}
function ReadyNotes({view,transport,grid,updating}:{view:NoteView;updating:boolean;transport:Transport;grid?:MusicalGrid}){
  const [inspectOpen,setInspectOpen]=useState(false);
  const [selectedIndex,setSelected]=useState(0),[width,setWidth]=useState(600);
  const selected=Math.min(selectedIndex,Math.max(0,view.notes.length-1));
  const host=useRef<HTMLDivElement>(null),canvas=useRef<HTMLCanvasElement>(null),activity=useRef<HTMLCanvasElement>(null);
  const geometry=useMemo(()=>noteGeometry(view,width),[view,width]);
  useEffect(()=>{const parent=host.current;if(!parent)return;const resize=()=>setWidth(Math.max(1,parent.clientWidth));resize();const observer=new ResizeObserver(resize);observer.observe(parent);return()=>observer.disconnect();},[]);
  useEffect(()=>{const draw=()=>{if(canvas.current)paintNotes(canvas.current,view,width,selected,grid);};draw();const media=matchMedia('(prefers-color-scheme: dark)');media.addEventListener('change',draw);return()=>media.removeEventListener('change',draw);},[view,width,selected,grid]);
  useEffect(()=>{
    if(!activity.current||!view.notes.length)return;let paint=noteActivityPainter(activity.current,view,width),frame=0;
    const recolor=()=>{if(activity.current)paint=noteActivityPainter(activity.current,view,width);};const media=matchMedia('(prefers-color-scheme: dark)');media.addEventListener('change',recolor);
    const tick=()=>{const snapshot=transport.getSnapshot();paint(snapshot.playing&&snapshot.revision===view.revision?transport.currentTime()*view.sampleRate:null);frame=requestAnimationFrame(tick);};tick();return()=>{cancelAnimationFrame(frame);media.removeEventListener('change',recolor);};
  },[view,width,transport]);
  const timeline={transport,revision:view.revision,from:view.start,to:view.end,rate:view.sampleRate,gutter:KEY_WIDTH};
  const page=Math.floor(selected/10),note=view.notes[selected];
  const missing=view.unavailableSources.length;
  const summary=<span className="detail-summary" role="status">
    {updating?'Loading notes for the expanded view…':view.notes.length
      ? `${view.notes.length} effective ${view.notes.length===1?'note':'notes'} in view`
      : missing?'Note data unavailable for this audio source.':'No notes in this time range.'}
    {missing>0&&view.notes.length>0&&` · ${missing} audio ${missing===1?'source has':'sources have'} no note data`}
  </span>;
  return <>
    {!view.notes.length&&summary}
    {!!view.notes.length&&grid&&<LoopSurface {...timeline} className="piano-ruler"><MusicalRuler grid={grid} start={view.start} end={view.end} rate={view.sampleRate} width={Math.max(1,width-KEY_WIDTH)}/></LoopSurface>}
    <LoopSurface {...timeline} className="piano-roll" ref={host} hidden={!view.notes.length} style={{height:NOTE_HEIGHT}}>
      <canvas ref={canvas} aria-hidden="true" style={{width,height:NOTE_HEIGHT}} onClick={event=>{const rect=event.currentTarget.getBoundingClientRect();const index=hitNote(geometry.boxes,event.clientX-rect.left,event.clientY-rect.top);if(index!==null){setSelected(index);setInspectOpen(true);}}}/>
      <canvas ref={activity} className="note-activity" aria-hidden="true" style={{width,height:NOTE_HEIGHT}}/>
    </LoopSurface>
    {!!view.notes.length&&<details className="note-inspector" open={inspectOpen} onToggle={event=>setInspectOpen(event.currentTarget.open)}><summary title="Brighter notes have higher velocity"><span><ChevronRight/>Note details</span>{summary}</summary><div className="note-pager"><Button variant="ghost" size="sm" disabled={page===0} onClick={()=>setSelected(Math.max(0,(page-1)*10))}>Previous notes</Button><span>{page*10+1}–{Math.min(view.notes.length,(page+1)*10)} of {view.notes.length}</span><Button variant="ghost" size="sm" disabled={(page+1)*10>=view.notes.length} onClick={()=>setSelected(Math.min(view.notes.length-1,(page+1)*10))}>Next notes</Button></div>
      <div className="note-table-wrap"><table aria-label="Effective notes"><thead><tr><th>Pitch</th><th>Onset</th><th>Gate</th><th>Bar</th><th>Source</th></tr></thead><tbody>{view.notes.slice(page*10,(page+1)*10).map((item,index)=>{const absolute=page*10+index;return <tr key={JSON.stringify([item.sourceId,item.occurrenceId])} data-selected={absolute===selected}><td><Button variant="ghost" size="sm" aria-label={`Inspect ${pitchName(item.midi)} at ${seconds(item.onsetFrame,view.sampleRate)} seconds`} aria-pressed={absolute===selected} onClick={()=>setSelected(absolute)}>{pitchName(item.midi)} · {item.midi}</Button></td><td>{seconds(item.onsetFrame,view.sampleRate)} s</td><td>{seconds(noteEnd(item)-item.onsetFrame,view.sampleRate)} s</td><td>{(1+Number(item.onsetBars.numerator)/Number(item.onsetBars.denominator)).toFixed(3)}</td><td>{item.sourceId}</td></tr>;})}</tbody></table></div>
      {note&&<p className="note-identity">{note.occurrenceId} · {note.instrumentId} · {note.frequencyHz.toFixed(2)} Hz · velocity {note.velocity.toFixed(3)} · onset beat {note.onsetBeats.numerator}/{note.onsetBeats.denominator} · gate end beat {note.gateEndBeats.numerator}/{note.gateEndBeats.denominator}{note.sectionCutFrame!==null?` · section cut ${seconds(note.sectionCutFrame,view.sampleRate)} s`:''}</p>}
    </details>}
  </>;
}
