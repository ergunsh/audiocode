import {useEffect, type RefObject} from 'react';
import type {Transport} from '@/transport/scheduler.js';
import './channel-meter.css';

const floor = -60;

export function ChannelMeter({target,label}:{target:string;label?:string}) {
  // Preview buttons already have a name. Keep the extra visual inside them
  // decorative and expose the meter as its own control in Arrangement.
  return <span hidden className="channel-meter" data-meter-key={target}
    role={label ? 'meter' : undefined} aria-hidden={!label}
    aria-label={label ? `Output level for ${label}` : undefined}
    aria-valuemin={floor} aria-valuemax={0} aria-valuenow={floor}/>;
}

// One audio-clock read per frame for the whole list. Rebind only when the
// virtual viewport or the open Preview menu changes its set of elements.
export function useChannelMeters(transport:Transport, container:RefObject<HTMLElement|null>,
  revision:string|undefined, visibleRows:string|readonly unknown[]|null) {
  useEffect(()=>{
    if (!transport.channelLevels || !container.current || !revision) return;
    const meters = Array.from(container.current.querySelectorAll<HTMLElement>('[data-meter-key]'),
      element=>({element, key:element.dataset.meterKey!, db:floor, last:NaN, reading:NaN, updated:0}));
    if (!meters.length) return;
    let frame = 0, previous = 0, take:string|undefined;
    const paint = (time:number) => {
      const {playing,mode} = transport.getSnapshot();
      const levels = playing && mode==='interactive' ? transport.channelLevels?.() : null;
      const current = levels?.revision===revision ? levels : null;
      const reset = !current || current.takeId!==take;
      // Instant attack for percussion. A full-scale hit falls away in 300 ms.
      const fall = Math.max(0,time-previous)*.2;
      for (const meter of meters) {
        const {element,key} = meter;
        const peak = current?.db(key) ?? floor;
        meter.db = reset ? peak : Math.max(peak, meter.db-fall);
        const db = Math.round(meter.db);
        if (db!==meter.last) {
          meter.last = db;
          element.style.setProperty('--level', Math.min(100,(db-floor)/-floor*100)+'%');
          element.setAttribute('aria-valuenow', String(Math.min(0,db)));
          element.setAttribute('aria-valuetext', db<=floor ? 'Below −60 dBFS' : db+' dBFS');
        }
        // Show new peaks immediately, but slow the digits on the way down.
        if (db!==meter.reading && (reset || db>meter.reading || db===floor || time-meter.updated>=100)) {
          meter.reading = db;
          meter.updated = time;
          element.textContent = db<=floor ? '— dBFS' : db+' dBFS';
        }
      }
      previous = time;
      take = current?.takeId;
      frame = playing && mode==='interactive' ? requestAnimationFrame(paint) : 0;
    };
    let status = '';
    const update = () => {
      const {playing,mode} = transport.getSnapshot();
      const next = mode==='interactive' ? playing ? 'playing' : 'paused' : 'hidden';
      if (next===status) return;
      status = next;
      for (const {element} of meters) element.hidden = next==='hidden';
      cancelAnimationFrame(frame);
      paint(performance.now());
    };
    update();
    const unsubscribe = transport.subscribe(update);
    return ()=>{unsubscribe();cancelAnimationFrame(frame);};
  },[transport, container, revision, visibleRows]);
}
