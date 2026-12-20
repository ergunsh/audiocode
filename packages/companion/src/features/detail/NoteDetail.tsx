import {ReadOnlyRoll} from '../canvas/ReadOnlyRoll';
import {useMemo,useState,useSyncExternalStore} from 'react';
import {ChevronRight} from 'lucide-react';
import type {MusicalGrid} from '@/data/grid';
import {TimelineNavigation} from '../arrangement/TimelineNavigation';
import {Button} from '@/components/ui/button';
import type {Arrangement} from '@/data/arrangement';
import {noteEnd,noteViewport,projectNotes,type Note,type NoteView} from '@/data/notes';
import {pitchName} from '@/music/notes';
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
  // Panning changes array indices, but must never transfer selection to another note.
  const [selection,select]=useState<Note>();
  const selected=selection?view.notes.findIndex(n=>n.sourceId===selection.sourceId&&n.occurrenceId===selection.occurrenceId):0;
  const setSelected=(index:number)=>select(view.notes[index]);
  const page=Math.max(0,Math.floor(selected/10)),note=view.notes[selected];
  const hasRoll=!!view.notes.length||!view.unavailableSources.length;
  const missing=view.unavailableSources.length;
  const summary=<span className="detail-summary" role="status">
    {updating?'Loading notes for the expanded view…':view.notes.length
      ? `${view.notes.length} effective ${view.notes.length===1?'note':'notes'} in view`
      : missing?'Note data unavailable for this audio source.':'No notes in this time range.'}
    {missing>0&&view.notes.length>0&&` · ${missing} audio ${missing===1?'source has':'sources have'} no note data`}
  </span>;
  return <>
    {hasRoll&&<ReadOnlyRoll arrangement view={view} transport={transport} grid={grid} title="Piano roll"
      selected={inspectOpen&&selected>=0?selected:undefined} inspect={index=>{setSelected(index);setInspectOpen(true);}}/>}
    {!view.notes.length?summary:<details className="note-inspector" open={inspectOpen} onToggle={event=>setInspectOpen(event.currentTarget.open)}><summary title="Inspect timing, pitch and velocity"><span><ChevronRight/>Note details</span>{summary}</summary><div className="note-pager"><Button variant="ghost" size="sm" disabled={page===0} onClick={()=>setSelected(Math.max(0,(page-1)*10))}>Previous notes</Button><span>{page*10+1}–{Math.min(view.notes.length,(page+1)*10)} of {view.notes.length}</span><Button variant="ghost" size="sm" disabled={(page+1)*10>=view.notes.length} onClick={()=>setSelected(Math.min(view.notes.length-1,(page+1)*10))}>Next notes</Button></div>
      <div className="note-table-wrap"><table aria-label="Effective notes"><thead><tr><th>Pitch</th><th>Onset</th><th>Gate</th><th>Bar</th><th>Source</th></tr></thead><tbody>{view.notes.slice(page*10,(page+1)*10).map((item,index)=>{const absolute=page*10+index;return <tr key={JSON.stringify([item.sourceId,item.occurrenceId])} data-selected={absolute===selected}><td><Button variant="ghost" size="sm" aria-label={`Inspect ${pitchName(item.midi)} at ${seconds(item.onsetFrame,view.sampleRate)} seconds`} aria-pressed={absolute===selected} onClick={()=>setSelected(absolute)}>{pitchName(item.midi)} · {item.midi}</Button></td><td>{seconds(item.onsetFrame,view.sampleRate)} s</td><td>{seconds(noteEnd(item)-item.onsetFrame,view.sampleRate)} s</td><td>{(1+Number(item.onsetBars.numerator)/Number(item.onsetBars.denominator)).toFixed(3)}</td><td>{item.sourceId}</td></tr>;})}</tbody></table></div>
      {note&&<p className="note-identity">{note.occurrenceId} · {note.instrumentId} · {note.frequencyHz.toFixed(2)} Hz · velocity {note.velocity.toFixed(3)} · onset beat {note.onsetBeats.numerator}/{note.onsetBeats.denominator} · gate end beat {note.gateEndBeats.numerator}/{note.gateEndBeats.denominator}{note.sectionCutFrame!==null?` · section cut ${seconds(note.sectionCutFrame,view.sampleRate)} s`:''}</p>}
    </details>}
  </>;
}
