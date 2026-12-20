import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {keysFor, validSnapshot, type Control, type Passage, type Values} from '../../../../sdk/src/canvas';
import type {DevState} from '@/data/contract';

export function partValues(control:Control, values:Values): Values {
  return Object.fromEntries(keysFor(control).map(k => [k,values[k]!]));
}

export function same(a:Values,b:Values) {
  return Object.keys(a).every(k=>a[k]===b[k]);
}

type Listen = {number:number; values:Values};
type History = {past:Values[]; draft:Values; future:Values[]; listen?:Listen; gesture?:symbol};
const remember = (items:Values[], values:Values) => [...items.slice(-31),values];

// Comparing never overwrites the draft. Editing a comparison forks the sound
// on screen, with one Undo back to the untouched draft.
export function useVariations(initial: Values) {
  const [book,set] = useState<History>(()=>({past:[],future:[],draft:initial}));
  const pointer=useRef<{id:number|symbol;token:symbol}|null>(null);
  const change=useCallback((patch:Values)=>{
    const gesture=pointer.current?.token;
    set(old=>{
      const current=old.listen?.values??old.draft;
      if(same(patch,current))return old;
      const continuing=gesture!==undefined && gesture===old.gesture;
      return {draft:{...current,...patch},past:continuing?old.past:remember(old.past,old.draft),future:[],gesture};
    });
  },[]);
  const end=(id:number|symbol)=>{if(pointer.current?.id===id)pointer.current=null;};
  return {
    ...book, target:book.listen?.values??book.draft, change,
    begin:(id:number|symbol)=>{pointer.current={id,token:Symbol()};},end,
    undo:()=>set(b=>!b.past.length?b:{
      past:b.past.slice(0,-1),draft:b.past.at(-1)!,future:remember(b.future,b.draft)}),
    redo:()=>set(b=>!b.future.length?b:{
      future:b.future.slice(0,-1),draft:b.future.at(-1)!,past:remember(b.past,b.draft)}),
    compare:(listen?:Listen)=>set(b=>({...b,listen})),
  };
}

async function submit(base:string, action:'keep'|'preview'|'take', body:unknown) {
  const response = await fetch(base+'/api/canvas/'+action, {
    method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok || action!=='take' && !validSnapshot(result.canvas)) throw Error(result.error?.message ?? 'Could not update Canvas');
  return result;
}

// A gesture while an evaluation runs replaces only the local destination.
// Wait for the server event and transport before saving exactly what is heard.
export function useAudition(base:string, source:DevState, active:boolean, recovering=false) {
  const {canvas:snapshot,generation,buildStatus,comparing,incoming}=source;
  const [controls] = useState(snapshot?.controls??[]);
  const continuous=useMemo(()=>new Set(controls.flatMap(c=>
    c.type==='Knobs'||c.type==='Knob'||c.type==='Slider'||c.type==='Pad'||c.type==='Decay'?keysFor(c):[])),[controls]);
  const gesture=useRef<{first:number;last:number}|null>(null);
  const history=useVariations(snapshot?.values??{});
  const [busy,setBusy] = useState(false);
  const [actionError,setActionError] = useState('');
  const [previewError,setPreviewError] = useState<{target:Values;generation:number;message:string}>();
  const [acceptedGeneration,setAcceptedGeneration] = useState(generation);
  const [message,setMessage] = useState('');
  const [received,setReceived] = useState('');
  const session=snapshot?.session;
  const frozen=comparing||incoming!==undefined;
  const target=frozen&&snapshot?snapshot.values:history.target;
  // The authored event can arrive before its PCM. Keep the last applied
  // values until the transport actually reaches this revision.
  const [lastApplied,setLastApplied]=useState(target);
  const applied=active&&snapshot?snapshot.values:lastApplied;
  useEffect(()=>{
    if(active&&snapshot)setLastApplied(old=>same(old,snapshot.values)?old:snapshot.values);
  },[active,snapshot]);
  const failure=actionError || (previewError?.target===target && previewError.generation===generation ? previewError.message : '');
  useEffect(()=>{if(frozen){setActionError('');setPreviewError(undefined);}},[frozen]);
  const dirty = snapshot && !same(target,snapshot.values);
  // The HTTP response and the authored event travel independently. Until
  // both arrive even Undo back to the old values is a pending edit.
  const submitting = busy || generation<acceptedGeneration;
  // Allow Undo or a lighter edit after a refusal. Only the audible snapshot
  // can be saved or shown as applied.
  const synchronized = (active || recovering) && !submitting && buildStatus==='ready';
  const ready = active && synchronized && !dirty;
  const latest=snapshot?.variations?.at(-1);
  const receipt=latest?.receipt;
  const versions=useMemo(()=>snapshot?[{number:0,values:snapshot.initial},...snapshot.variations??[]]:[],[snapshot]);

  useEffect(()=>{
    if (!dirty || failure) {gesture.current=null;return;}
    if (!synchronized) return;
    // Knob and pad movement updates the UI immediately. Combine adjacent
    // inputs for one frame, bounded to two frames during continuous motion.
    // Time already spent waiting for playback counts toward both limits.
    const pending=gesture.current;
    const delay=pending?Math.max(0,Math.min(pending.last+16,pending.first+32)-performance.now()):0;
    const timer = setTimeout(()=>{
      gesture.current=null;
      setBusy(true);
      void submit(base,'preview',{session,generation,values:target})
        .then(result=>{
          if(!Number.isSafeInteger(result.generation)||result.generation<=generation)throw Error('Invalid preview generation');
          setAcceptedGeneration(result.generation);
        })
        .catch(error=>setPreviewError({target,generation,message:error.message})).finally(()=>setBusy(false));
    },delay);
    return ()=>clearTimeout(timer);
  },[synchronized,dirty,failure,base,session,generation,target]);

  useEffect(()=>{
    if(!receipt||received===receipt)return;
    const abort=new AbortController();
    const poll=async()=>{
      try {
        const response=await fetch(base+'/api/canvas/ack?session='+receipt,{signal:abort.signal,cache:'no-store'});
        if(response.ok && (await response.json()).received===true&&!abort.signal.aborted)setReceived(receipt);
      } catch { /* Offline is not a delivery confirmation. */ }
    };
    void poll();
    const timer=setInterval(poll,2500);
    return ()=>{clearInterval(timer);abort.abort();};
  },[base,receipt,received]);

  const reset=useCallback(()=>{gesture.current=null;setActionError('');setPreviewError(undefined);setMessage('');},[]);
  const change = useCallback((patch:Values)=>{
    const first=gesture.current?.first;
    reset();
    if(Object.keys(patch).every(key=>continuous.has(key))){
      const last=performance.now();
      gesture.current={first:first??last,last};
    }
    history.change(patch);
  },[reset,history.change,continuous]);
  function compare(number?:number) {
    reset();
    history.compare(versions.find(v=>v.number===number));
  }
  async function save(passage?:Passage) {
    if (!ready || !snapshot || comparing || failure) return;
    setBusy(true);
    try {
      const result = await submit(base,'keep',{session,generation,action:'capture',passage});
      setMessage('Variation '+result.canvas.variations.at(-1).number+' saved locally');
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    } finally {setBusy(false);}
  }
  async function take(action:'open'|'previous'|'current'|'history',id?:string) {
    setBusy(true);
    try {await submit(base,'take',{generation,action,id});reset();return true;}
    catch(error){setActionError(error instanceof Error?error.message:String(error));return false;}
    finally{setBusy(false);}
  }
  return {...history,controls,change,compare,versions,target,applied,ready,recovering,save,take,received:!!receipt&&received===receipt,
    message,failure,submitting,retry:reset,undo:()=>{reset();history.undo();},redo:()=>{reset();history.redo();}};
}
export type Audition=ReturnType<typeof useAudition>;
