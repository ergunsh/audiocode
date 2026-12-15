import {useEffect, useRef, useState} from 'react';
import {Check, ChevronDown, Headphones} from 'lucide-react';
import type {Span} from '@/data/arrangement';
import type {GridBar} from '@/data/grid';
import type {MixView} from '@/state/mix-controller';
import {mixKey,type MixKind} from '@/data/mix';
import {songName} from '@/data/song';
import type {Transport} from '@/transport/scheduler.js';
import {ChannelMeter, useChannelMeters} from '@/features/mix/ChannelMeter';

export type Layer={kind:MixKind;id:string;label:string};

export function Preview({open,setOpen,transport,mix,layers,sections,grid,rate,end,loopLabel,ready,revision}:{
  revision?:string;
  open:boolean;setOpen:(open:boolean)=>void;transport:Transport;mix:MixView;layers:Layer[];
  sections:Span[];grid?:readonly GridBar[];rate:number;end:number;loopLabel:string;ready:boolean;
}) {
  const panel=useRef<HTMLDivElement>(null);
  useChannelMeters(transport,panel,revision,open ? layers : null);
  const trigger=useRef<HTMLButtonElement>(null);
  const bars=grid?.filter(b=>b.startFrame/rate<end)??[];
  const loop=transport.getSnapshot().loop;
  const from=loop?bars.find(b=>b.startFrame===Math.round(loop.start*rate)):undefined;
  const to=loop?bars.find(b=>b.endFrame===Math.round(loop.end*rate)):undefined;
  const [first,setFirst]=useState(1);
  const [last,setLast]=useState(1);
  const max=(bars.at(-1)?.bar??0)+1;
  useEffect(()=>{
    if(open){setFirst((from?.bar??0)+1);setLast(to?to.bar+1:max);}
  },[open,from?.bar,to?.bar,max]);
  useEffect(()=>{
    const key=(e:KeyboardEvent)=>{
      if(e.defaultPrevented||e.repeat||e.ctrlKey||e.metaKey||e.altKey||e.shiftKey)return;
      if(e.key==='Escape'&&open){e.preventDefault();setOpen(false);trigger.current?.focus();return;}
      if(e.target instanceof Element && e.target.closest('input,textarea,select,[contenteditable=true],[role=listbox]'))return;
      if(e.key.toLowerCase()==='c'){e.preventDefault();setOpen(!open);trigger.current?.focus();}
    };
    const close=(e:Event)=>{if(!panel.current?.contains(e.target as Node))setOpen(false);};
    document.addEventListener('keydown',key,true);
    document.addEventListener('pointerdown',close);
    document.addEventListener('focusin',close);
    return ()=>{
      document.removeEventListener('keydown',key,true);
      document.removeEventListener('pointerdown',close);
      document.removeEventListener('focusin',close);
    };
  },[open,setOpen]);
  function playRange(start:number,stop:number) {
    if(!ready||start>=end||stop<=start)return;
    transport.setLoop({start,end:Math.min(stop,end)});
    void transport.seek(start);
  }
  const enabled=!!transport.setMix&&['ready','pending'].includes(mix.status);
  const selected=sections.find(s=>loop&&s.startFrame===Math.round(loop.start*rate)&&s.endFrame===Math.round(loop.end*rate));
  return <div ref={panel} className="preview-picker">
    <button ref={trigger} className="preview-trigger" aria-expanded={open} aria-keyshortcuts="C"
      aria-label="Preview" onClick={()=>setOpen(!open)}>
      <Headphones/>Preview{loopLabel&&<span> · {loopLabel}</span>}<ChevronDown/>
    </button>
    {open&&<div className="preview-menu" role="group" aria-label="Preview selection">
      <h2>Passage</h2>
      <select aria-label="Preview passage" disabled={!ready} value={!loopLabel?'all':selected?.ordinal??'custom'}
        onChange={e=>{
          const section=sections.find(s=>s.ordinal===Number(e.target.value));
          if(section)playRange(section.startFrame/rate,section.endFrame/rate);
          else playRange(0,end);
        }}>
        <option value="all">Whole song</option>
        {loopLabel&&!selected&&<option value="custom" disabled>{loopLabel}</option>}
        {sections.map(s=><option key={s.ordinal} value={s.ordinal}>{songName(s.id)}</option>)}
      </select>
      {!!bars.length&&<form onSubmit={e=>{
        e.preventDefault();
        const a=bars.find(b=>b.bar===first-1), b=bars.find(b=>b.bar===last-1);
        if(a&&b&&first<=last)playRange(a.startFrame/rate,b.endFrame/rate);
      }}>
        <label>Bars<input type="number" aria-label="First bar" min={1} max={max} required value={first||''}
          onChange={e=>setFirst(Number(e.target.value))}/></label>
        <span>–</span>
        <input type="number" aria-label="Last bar" min={first||1} max={max} required value={last||''}
          onChange={e=>setLast(Number(e.target.value))}/>
        <button type="submit" disabled={!ready||!first||first>last||last>max}>Loop</button>
      </form>}
      <div className="layer-heading"><h2>Isolate sounds</h2>
        <button disabled={!mix.desired.length||!enabled} onClick={()=>transport.resetMix?.()}>Full mix</button></div>
      <div className="layer-list">
        {layers.map(layer=>{
          const key=mixKey(layer), row=mix.desired.find(a=>mixKey(a)===key);
          return <button key={key} aria-pressed={!!row?.solo} disabled={!enabled}
            onClick={()=>transport.setMix?.({id:layer.id,kind:layer.kind},{mute:false,solo:!row?.solo})}>
            <span>{row?.solo&&<Check/>}{layer.label}</span><ChannelMeter target={key}/></button>;
        })}
      </div>
      {!layers.length&&<p>No separate sounds available</p>}
      <p>Listening only. Saved variations use the full mix.</p>
    </div>}
  </div>;
}
