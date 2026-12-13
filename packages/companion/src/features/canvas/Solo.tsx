import {Headphones} from 'lucide-react';
import {createContext,useContext,useEffect,useState} from 'react';
import {mixKey} from '@/data/mix';
import type {MixView} from '@/state/mix-controller';
import type {Transport} from '@/transport/scheduler.js';
import type {SoloTarget} from '../../../../sdk/src/canvas';

type Targets = readonly SoloTarget[];
type Selection = Targets | 'full';
type Listening = {
  labels:ReadonlyMap<string,string>;
  selected:Targets;
  choose:(selection:Selection)=>void;
};
export const SoloContext=createContext<Listening|null>(null);

export function useSolo(transport:Transport,mix:MixView,labels:Listening['labels'],interactive:boolean,changing:boolean){
  // A new revision temporarily clears the mix view while the native owner
  // carries the actual mix across. Keep its labels in place during this read.
  const [last,setLast]=useState(mix.desired);
  const [queued,choose]=useState<Selection|null>(null);
  const available=mix.status==='ready'||mix.status==='pending';
  useEffect(()=>{if(available)setLast(mix.desired);},[available,mix.desired]);
  useEffect(()=>{
    if(queued===null)return;
    if(!interactive||mix.error){choose(null);return;}
    if(!available||changing)return;
    if(queued==='full')transport.resetMix?.();
    else if(queued.every(target=>labels.has(mixKey(target))))transport.setSolos?.(queued);
    choose(null);
  },[queued,interactive,available,changing,transport,labels,mix.error]);
  const rows=available?mix.desired:last;
  const selected=queued==='full'?[]:queued??rows.filter(row=>row.solo);
  return {
    selected,adjusted:interactive&&queued!=='full'&&(!!selected.length||!!rows.length),
    reset:()=>choose('full'),
    context:interactive&&transport.setSolos?{labels,selected,choose}:null,
  };
}

export function Solo({targets,label,compact=false,off=false}:{
  targets?:Targets;label:string;compact?:boolean;off?:boolean;
}){
  const listening=useContext(SoloContext);
  if(!listening||!targets?.length)return null;
  const {labels,selected,choose}=listening;
  const names=targets.map(target=>labels.get(mixKey(target)));
  if(names.some(name=>!name))return null;
  const pressed=selected.length===targets.length&&targets.every(t=>selected.some(s=>mixKey(s)===mixKey(t)));
  return <button className="solo" aria-label={'Solo '+label} aria-pressed={pressed} disabled={off&&!pressed}
    title={pressed?'Stop solo':off?'Turn on '+label+' to hear it alone':'Hear only '+names.join(', ')}
    onClick={()=>choose(pressed?[]:targets)}>
    <Headphones/>{!compact&&'Solo'}
  </button>;
}
