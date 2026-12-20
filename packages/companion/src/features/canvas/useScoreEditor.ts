import {useMemo, useRef, useState, type KeyboardEvent, type PointerEvent} from 'react';
import {maxRollNotes, type PianoRollNote} from '../../../../sdk/src/canvas';
import {usePitchRange} from './usePitchRange';

export type ScoreNote = {id:number;start:number;length:number;midi:number;velocity:number};
export type ScoreHistory = {undo?:()=>void;redo?:()=>void};
const clamp = (n:number,min:number,max:number)=>Math.max(min,Math.min(n,max));

type Clip = {notes:ScoreNote[];selected:number};

type Drag = {
  pointer:number; action:'draw'|'move'|'resize'|'velocity'; note:ScoreNote;
  x:number; y:number; stepWidth:number; rowHeight:number;
};

// Keep every note reachable. Allow chords but never cover another note on the same key.
function place(clip:Clip,note:ScoreNote):Clip {
  const others = clip.notes.filter(n=>n.id!==note.id);
  if (others.some(n=>n.midi===note.midi && n.start<note.start+note.length && n.start+n.length>note.start)) return clip;
  // Keep the captured button mounted even when a note crosses another onset.
  const notes = others.length===clip.notes.length ? [...others,note] : clip.notes.map(n=>n.id===note.id ? note : n);
  return {notes,selected:note.id};
}

export function useScoreEditor(expanded:boolean,steps:number,value:string,change:(value:string)=>void,history:ScoreHistory) {
  const saved = useMemo(()=>(JSON.parse(value) as PianoRollNote[]).map(([start,length,midi,velocity],id)=>
    ({id,start,length,midi,velocity})),[value]);
  const [selection,selectId] = useState(0);
  const clip:Clip = {notes:saved,selected:selection};
  const [draft,setDraft] = useState<Clip>();
  const drag = useRef<Drag | null>(null);
  const grid = useRef<HTMLDivElement>(null);
  const {notes,selected} = draft??clip;
  // Keep the ruler stable while a note is moving.
  const pitches = usePitchRange(clip.notes,expanded);
  const {rows} = pitches;
  const visible = notes.filter(n=>rows.includes(n.midi));
  const current = notes.find(n=>n.id===selected);

  function commit(next:Clip) {
    if (next===clip) return;
    selectId(next.selected);
    change(JSON.stringify(next.notes.map(n=>[n.start,n.length,n.midi,n.velocity])));
  }
  function cancel() {
    drag.current = null;
    setDraft(undefined);
  }
  function remove() {
    if (!current) return;
    grid.current?.focus({preventScroll:true});
    commit({notes:notes.filter(n=>n!==current),selected:-1});
  }
  function select(note:ScoreNote) {
    selectId(note.id);
  }
  function begin(event:PointerEvent<HTMLElement>,action:Drag['action'],note?:ScoreNote) {
    if (drag.current || event.button!==0) return;
    const rect = grid.current!.getBoundingClientRect();
    const stepWidth = rect.width/steps, rowHeight = rect.height/rows.length;
    const x = event.clientX, y = event.clientY;
    if (!note) {
      if (saved.length>=maxRollNotes) return;
      const start = clamp(Math.floor((x-rect.left)/stepWidth),0,steps-1);
      const midi = rows[clamp(Math.floor((y-rect.top)/rowHeight),0,rows.length-1)]!;
      note = {id:saved.length,start,midi,length:1,velocity:96};
      setDraft(place(clip,note));
      event.currentTarget.focus({preventScroll:true});
    } else select(note);
    drag.current = {pointer:event.pointerId,action,note,x,y,stepWidth,rowHeight};
    event.currentTarget.setPointerCapture(event.pointerId);
  }
  function move(event:PointerEvent) {
    const held = drag.current;
    if (!held || event.pointerId!==held.pointer || held.action==='velocity') return;
    const {action,note,x,y,stepWidth,rowHeight} = held;
    const dx = Math.round((event.clientX-x)/stepWidth);
    const next = {...note};
    if (action==='move') {
      next.start = clamp(note.start+dx,0,steps-note.length);
      const row = rows.indexOf(note.midi)+Math.round((event.clientY-y)/rowHeight);
      next.midi = rows[clamp(row,0,rows.length-1)]!;
    } else {
      next.length = clamp(note.length+dx,1,steps-note.start);
    }
    const result = place(clip,next);
    if (result!==clip) setDraft(result);
  }
  function end(event:PointerEvent) {
    const held = drag.current;
    if (!held || event.pointerId!==held.pointer) return;
    if (draft && current && (held.action==='draw' || current.start!==held.note.start ||
      current.length!==held.note.length || current.midi!==held.note.midi || current.velocity!==held.note.velocity)) {
      commit(draft);
    }
    cancel();
  }
  function velocity(value:number) {
    if (!current) return;
    const next = place(clip,{...current,velocity:value});
    if (drag.current) setDraft(next);
    else commit(next);
  }
  function keyDown(event:KeyboardEvent) {
    const {key,shiftKey} = event;
    if (key==='Escape') return cancel();
    if (drag.current) return;
    if (event.key==='PageUp'||event.key==='PageDown') return pitches.keyDown(event);
    if ((event.metaKey||event.ctrlKey) && key.toLowerCase()==='z') {
      event.preventDefault();
      return shiftKey ? history.redo?.() : history.undo?.();
    }
    if (!current || event.target instanceof HTMLInputElement) return;
    if (key==='Delete' || key==='Backspace') {
      event.preventDefault();
      return remove();
    }
    if (!grid.current?.contains(event.target as Node) || !rows.includes(current.midi)) return;
    const dx = key==='ArrowLeft' ? -1 : key==='ArrowRight' ? 1 : 0;
    const dy = key==='ArrowUp' ? -1 : key==='ArrowDown' ? 1 : 0;
    if (!dx && !dy) return;
    event.preventDefault();
    const midi = rows[rows.indexOf(current.midi)+dy];
    const start = current.start+(shiftKey?0:dx), length = current.length+(shiftKey?dx:0);
    if (midi!==undefined && start>=0 && length>0 && start+length<=steps) {
      commit(place(clip,{...current,midi,start,length}));
    }
  }
  return {notes:visible,total:notes.length,rows,current,pitches,grid,select,velocity,remove,begin,
    handlers:{onPointerMove:move,onPointerUp:end,onPointerCancel:cancel,onLostPointerCapture:cancel,onKeyDown:keyDown}};
}
