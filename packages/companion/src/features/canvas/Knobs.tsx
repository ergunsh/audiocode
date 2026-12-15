import {useRef, type CSSProperties, type PointerEvent} from 'react';
import type {Control, Values} from '../../../../sdk/src/canvas';

import './knobs.css';

type Group = Extract<Control, {type:'Knobs'}>;
type Axis = Group['knobs'][number];

function readout(knob: Axis, index: number) {
  if (knob.unit === 'norm') return Number((knob.values[index]! * 100).toFixed(2)) + '%';
  return knob.values[index] + (knob.unit === '%' ? '' : ' ') + knob.unit;
}

type DialProps = {
  knob: Axis;
  index: number;
  initial: Values;
  showLabel?: boolean;
  adjust: (value: number) => void;
};

function Dial({knob, index, initial, showLabel, adjust}: DialProps) {
  const drag = useRef<{id:number; x:number; y:number; start:number} | null>(null);
  const max = knob.values.length - 1;
  const fraction = index / max;
  const label = readout(knob, index);
  const home = knob.values.indexOf(Number(initial[knob.key]));
  function step(next:number) {
    const value = Math.max(0, Math.min(max, Math.round(next)));
    if (value !== index) adjust(knob.values[value]!);
  }
  function finish(event: PointerEvent) {
    if (drag.current?.id === event.pointerId) drag.current = null;
  }
  return <div className="dial">
    {showLabel&&<strong className="dial-title" title={knob.label}>{knob.label}</strong>}
    <div className="dial-wheel" role="slider" tabIndex={0} aria-label={knob.label}
      aria-valuemin={0} aria-valuemax={max} aria-valuenow={index}
      aria-valuetext={label+' · '+knob.low+' to '+knob.high}
      title={'Double-click to reset to '+readout(knob,home)+'. Drag up or right to increase. Use arrow keys for one step.'}
      onDoubleClick={()=>step(home)}
      onKeyDown={event=>{
        const next:Record<string,number>={ArrowUp:index+1,ArrowRight:index+1,ArrowDown:index-1,ArrowLeft:index-1,
          PageUp:index+Math.ceil(max/5),PageDown:index-Math.ceil(max/5),Home:0,End:max};
        if (!Object.hasOwn(next,event.key)) return;
        event.preventDefault();
        step(next[event.key]!);
      }}
      onPointerDown={event=>{
        if (event.button !== 0 || drag.current) return;
        event.currentTarget.focus({preventScroll:true});
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current={id:event.pointerId,x:event.clientX,y:event.clientY,start:index};
      }}
      onPointerMove={event=>{
        const d=drag.current;
        if (!d || d.id!==event.pointerId) return;
        const distance=(event.clientX-d.x)+(d.y-event.clientY);
        const next=Math.max(0,Math.min(max,Math.round(d.start+max*distance/130)));
        step(next);
      }}
      onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish}>
      <svg viewBox="0 0 120 120" aria-hidden="true">
        <g transform="rotate(-135 60 60)">
          {Array.from({length:31},(_,i)=><path key={i} transform={'rotate('+i*9+' 60 60)'}
            d={i%5?'M60 4v3':'M60 2v6'} stroke={i<=30*fraction?'var(--signal)':'var(--edge)'} strokeWidth="1.5"/>)}
          <circle cx="60" cy="60" r="48" transform="rotate(-90 60 60)" fill="none" stroke="var(--line)"
            strokeWidth="3" pathLength="360" strokeDasharray="270 360" strokeLinecap="round"/>
          <circle cx="60" cy="60" r="48" transform="rotate(-90 60 60)" fill="none" stroke="var(--signal)"
            strokeWidth="3" pathLength="360" strokeDasharray={270*fraction+' 360'} strokeLinecap="round"/>
        </g>
      </svg>
      <span className="dial-cap" aria-hidden="true">
        <i style={{transform:'rotate('+(fraction*270-135)+'deg)'}}/>
        <span>{label}</span>
      </span>
    </div>
    <div className="dial-range">
      <button className="quiet" title={knob.low} aria-label={knob.label+' toward '+knob.low} disabled={!index} onClick={()=>step(index-1)}>{knob.low}</button>
      <button className="quiet" title={knob.high} aria-label={knob.label+' toward '+knob.high} disabled={index===max} onClick={()=>step(index+1)}>{knob.high}</button>
    </div>
  </div>;
}

export function SingleKnob({knob,value,initial,change}:{knob:Axis;value:number;initial:Values;change:(patch:Values)=>void}) {
  return <Dial knob={knob} initial={initial} index={knob.values.indexOf(value)} adjust={next=>change({[knob.key]:next})}/>;
}

export function Knobs({control,values,initial,change}: {
  control:Group; values:Values; initial:Values; change:(patch:Values)=>void;
}) {
  return <div className="dial-row" style={{'--count':control.knobs.length} as CSSProperties}>
    {control.knobs.map(knob=><Dial key={knob.key} knob={knob} initial={initial} showLabel
      index={knob.values.indexOf(values[knob.key] as number)} adjust={value=>change({[knob.key]:value})}/>)}
  </div>;
}
