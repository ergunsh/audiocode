import { ArrowLeft, Bookmark, Check, History as HistoryIcon } from 'lucide-react';
import { useEffect, useRef } from 'react';
import {soundLabel} from '../../../../sdk/src/canvas';
import type {DevState} from '@/data/contract';
import type {Audition} from './audition';
import './history.css';

interface Props {
  source: DevState;
  edit: Audition;
  canReturn?: boolean;
  close: () => void;
}

export function History({source,edit,close,canReturn=edit.ready}:Props) {
  const panel=useRef<HTMLElement>(null);
  const {canvas,canvasHistory=[],comparing,historyId,incoming}=source;
  const saves=canvas?.variations??[];
  const enabled=edit.ready&&incoming===undefined;
  useEffect(()=>{panel.current?.focus();},[]);
  const current=async (number?:number)=>{
    if(comparing && !await edit.take('current'))return;
    if(number!==undefined)edit.compare(number);
    close();
  };
  return <section className="slot history-panel" aria-label="Listening history" tabIndex={-1} ref={panel}
    onKeyDown={e=>{if(e.key==='Escape'&&canReturn){e.preventDefault();void current();}}}>
    <div className="history-list">
      <div className="history-title">
        <h2>History</h2>
        <button type="button" className="quiet" onClick={()=>void current()} disabled={!!comparing&&!canReturn}>
          <ArrowLeft/>Back to current
        </button>
      </div>
      {canvas&&!!saves.length&&<>
        <h3>This round</h3>
        {[...saves].reverse().map(v=>
          <button key={v.receipt} type="button" className="history-sound" disabled={!enabled}
            aria-pressed={!comparing&&edit.listen?.number===v.number}
            onClick={()=>void current(v.number)}>
            <Bookmark/><span>{soundLabel(canvas,v.values)}</span><small>Variation {v.number}</small>
          </button>)}
      </>}
      {canvasHistory.map((item,index)=>{
        const selected=historyId===item.id;
        return <div key={item.id}>
          {item.round!==canvasHistory[index-1]?.round&&<h3>Round {item.round}{item.note&&' · '+item.note}</h3>}
          <button type="button" className="history-sound" aria-pressed={selected} disabled={!enabled}
            onClick={()=>{if(!selected)void edit.take('history',item.id);}}>
            {selected?<Check/>:item.variation?<Bookmark/>:<HistoryIcon/>}
            <span>{item.label}</span>
            <small>{item.variation?'Variation '+item.variation:'Take '+item.take}</small>
          </button>
        </div>;
      })}
    </div>
  </section>;
}
