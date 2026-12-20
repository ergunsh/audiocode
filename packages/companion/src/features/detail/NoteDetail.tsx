import {ReadOnlyRoll} from '../canvas/ReadOnlyRoll';
import {useMemo,useState,useSyncExternalStore} from 'react';
import type {MusicalGrid} from '@/data/grid';
import {TimelineNavigation} from '../arrangement/TimelineNavigation';
import {Button} from '@/components/ui/button';
import type {Arrangement} from '@/data/arrangement';
import {noteViewport,projectNotes,type Note,type NoteView} from '@/data/notes';
import type {Domains} from '@/state/domains';
import type {Transport} from '@/transport/scheduler.js';
export function NoteDetail({model,lane,domains,transport,retry,navigation=true,toolsHost}:{model:Arrangement;lane:string;domains:Domains;transport:Transport;retry:()=>void;navigation?:boolean;toolsHost?:HTMLDivElement|null}){
  const preferences=useSyncExternalStore(domains.preferences.subscribe,domains.preferences.getSnapshot);
  const state=useSyncExternalStore(domains.notes.subscribe,domains.notes.getSnapshot);
  const saved=preferences.projects[model.projectPath],range=noteViewport(model,saved);
  const ready=state.status==='ready'&&state.value.projectPath===model.projectPath&&state.value.revision===model.revision&&state.value.generation===model.generation&&state.value.lane===lane?state.value:null;
  const projected=useMemo(()=>ready?projectNotes(ready,range.start,range.end):null,[ready,range.start,range.end]);
  return <section className="note-detail" aria-label="Selected part notes">
    {navigation&&<div className="detail-toolbar"><TimelineNavigation model={model} lane={lane} domains={domains}/></div>}
    {ready?<ReadyNotes key={JSON.stringify([ready.revision,ready.generation,lane])} toolsHost={toolsHost} view={projected!} updating={ready.start>range.start||ready.end<range.end} transport={transport} grid={model.grid?.status==='ready'?model.grid.value:undefined}/>:state.status==='error'?<div className="detail-message" role="alert"><p>{state.message}</p><Button variant="outline" onClick={retry}>Retry notes</Button></div>:<p className="detail-message" role="status">Loading effective notes…</p>}
  </section>;
}
function ReadyNotes({view,transport,grid,updating,toolsHost}:{
  view:NoteView;updating:boolean;transport:Transport;grid?:MusicalGrid;toolsHost?:HTMLDivElement|null;
}){
  // Track the occurrence, since panning changes indices in the projected notes.
  const [selection,select]=useState<Note>();
  const selected=useMemo(()=>selection?view.notes.findIndex(n=>
    n.sourceId===selection.sourceId&&n.occurrenceId===selection.occurrenceId):-1,[selection,view.notes]);
  const missing=view.unavailableSources.length;
  const message=updating?'Loading notes for the expanded view…'
    :!view.notes.length?(missing?'Note data unavailable for this audio source.':'No notes in this time range.')
    :missing?`${missing} audio ${missing===1?'source has':'sources have'} no note data`:null;
  return <>
    {(!!view.notes.length||!missing)&&<ReadOnlyRoll arrangement view={view} transport={transport} grid={grid}
      title="Piano roll" toolsHost={toolsHost} selected={selected>=0?selected:undefined}
      inspect={index=>select(index===null?undefined:view.notes[index])}/>}
    {message&&<span className="detail-summary" role="status">{message}</span>}
  </>;
}
