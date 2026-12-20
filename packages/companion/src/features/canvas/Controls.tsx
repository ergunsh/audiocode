import { nestedToFlat, resolveElementProps, validateSpec } from '@json-render/core';
import { createArea, definePrimitive } from '@ui-sdk/core';
import { memo, useLayoutEffect, useMemo, useRef, type CSSProperties } from 'react';
import { keysFor, type NativeControl as Control, type Values } from '../../../../sdk/src/canvas';
import { Knobs, SingleKnob } from './Knobs';
import { Solo } from './Solo';
import { StepRuler } from './Visuals';

type EditorProps = {control: Control; values: Values; initial: Values; applied?:Values; change: (patch: Values) => void; step: number};
type PadControl = Extract<Control, {type: 'Pad'}>;

export function describe(c: Control, v: Values) {
  if (c.type === 'Knobs') return c.knobs.map(k=>k.label+' '+v[k.key]+k.unit).join(' · ');
  if (c.type === 'Choice') return c.options[Number(v[c.key])]!;
  if (c.type === 'MultiSelect') return c.options.filter(o=>v[o.key]).map(o=>o.label).join(' · ')||'None';
  if ('levels' in c) return c.keys.map(k=>c.levels[Number(v[k])]).join(' · ');
  if (c.type === 'PianoRoll') return JSON.parse(String(v[c.key])).length+' notes';
  if (c.type === 'Steps') {
    const n = String(v[c.key]).replace(/0/g,'').length;
    return n + (n === 1 ? ' hit' : ' hits');
  }
  return (c.type === 'Pad' ? [c.x, c.y] : [c.axis]).map(a =>
    a.unit==='norm' ? Number((Number(v[a.key])*100).toFixed(2))+'%' : v[a.key]+' '+a.unit).join(' · ');
}

// A contour of the two parameters, independent of playback and render latency.
const Contour = memo(function Contour({x,y}: {x:number;y:number}) {
  // The focus travels across the field with x. The second axis changes
  // the spread and persistence of the folds. No samples leave the transport.
  const traces = Array.from({length:53}, (_, r) => {
    const t = r/52;
    const points = Array.from({length:241}, (_, i) => {
      const u = i/240;
      const d = u - (.27 + .46*x + .085*(.5-t));
      const envelope = Math.exp(-(d*d)/(.026+.086*y));
      const phase = 2*Math.PI*((1.5+x)*d + .53*t - .01);
      const wave = Math.sin(phase)*.7 + Math.sin(phase*1.65 + t*.82)*.24;
      const skew = Math.sin((u*(1.15+x) + .25*t)*Math.PI*2);
      const z = .5 + (.5-t)*(.11+.13*skew) - envelope*wave*(.31+.105*y);
      return (i*4)+','+(z*360).toFixed(2);
    });
    return <polyline key={r} points={points.join(' ')} vectorEffect="non-scaling-stroke" opacity={.32+.57*Math.sin(Math.PI*t)}/>;
  });
  return <svg aria-hidden className="ridge" viewBox="0 0 960 360" preserveAspectRatio="none" fill="none" stroke="currentColor">{traces}</svg>;
});

function makePad(c: PadControl, x:number, y:number) {
  const bounds = (a: PadControl['x']) => ({min:0,max:a.values.length-1,step:1,label:a.low+' to '+a.high});
  const primitive = definePrimitive({
    name: 'sound-pad',
    state: () => ({point: {x,y}}),
    api: ctx => ({area:createArea(ctx,{
      value: s => s.point,
      set: point => {ctx.store.set({point});return true;},
      x: () => bounds(c.x), y: () => bounds(c.y),
      valueText: point => describe(c,{[c.x.key]:c.x.values[point.x]!,[c.y.key]:c.y.values[point.y]!}),
    })}),
    slots: slot => ({root:slot({}),thumb:slot({})}),
  });
  return primitive({id:'canvas-pad'});
}

function Pad({control:c, values, change}: EditorProps & {control:PadControl}) {
  const x = c.x.values.indexOf(Number(values[c.x.key])), y = c.y.values.indexOf(Number(values[c.y.key]));
  const element = useRef<HTMLDivElement>(null);
  const pad = useRef<ReturnType<typeof makePad> | null>(null);
  const latest = useRef({x,y,change});
  useLayoutEffect(() => {
    latest.current = {x,y,change};
    const current = pad.current?.get().point;
    if (current && (x !== current.x || y !== current.y)) pad.current?.api.area.set({x,y});
  }, [x,y,change]);
  useLayoutEffect(() => {
    const p = makePad(c, latest.current.x, latest.current.y);
    pad.current = p;
    const stop = p.subscribe(() => {
      const point = p.get().point;
      if (point.x !== latest.current.x || point.y !== latest.current.y)
        latest.current.change({[c.x.key]: c.x.values[point.x]!, [c.y.key]: c.y.values[point.y]!});
    });
    return () => {stop();p.destroy();pad.current=null;};
  }, [c]);
  const xMax = c.x.values.length-1, yMax = c.y.values.length-1;
  return <div className="space" onPointerDown={e => {
    if (element.current) pad.current?.api.area.pointerdown(e.nativeEvent, element.current);
  }}>
    <span className="axis x0">{c.x.low}</span><span className="axis x1">{c.x.high}</span>
    <span className="axis y0">{c.y.low}</span><span className="axis y1">{c.y.high}</span>
    <div className="pad" ref={element} style={{'--px':x/xMax*100+'%', '--py':(1-y/yMax)*100+'%'} as CSSProperties}>
      <Contour x={x/xMax} y={y/yMax}/>
      {xMax*yMax <= 100 && c.x.values.map((_,i) => c.y.values.map((_,j) =>
        <b key={i+'-'+j} className="locator" style={{left:i/xMax*100+'%',bottom:j/yMax*100+'%'}}/>))}
      <span className="hline"/><span className="vline"/>
      <button className="grab" data-area-thumb="" role="slider" aria-roledescription="two-dimensional slider"
        aria-valuemin={0} aria-valuemax={xMax} aria-valuenow={x} aria-valuetext={describe(c,values)}
        aria-label={c.title + '. Left and right for ' + c.x.key + ', up and down for ' + c.y.key}
        onKeyDown={e => pad.current?.api.area.keydown(e.nativeEvent)}/>
    </div>
  </div>;
}

function Decay({control:c, values, change}: EditorProps & {control:Extract<Control,{axis:unknown}>}) {
  const a = c.axis, index = a.values.indexOf(Number(values[a.key]));
  const pos = .1 + .8 * index/(a.values.length-1);
  return <div className="kick-field">
    <div className="kick-face" style={{'--pos':pos*100+'%'} as CSSProperties}>
      <svg className="envelope" aria-hidden viewBox="0 0 600 200" preserveAspectRatio="none">
        {Array.from({length:180},(_,i) => {
          const u = i/180, size = 1+92*Math.exp(-2.6*u/pos)*(.85+.15*Math.cos(i*.8));
          return <path key={i} d={`M${u*600} ${100-size}v${size*2}`} stroke="currentColor" strokeWidth="1.7" opacity={u>pos?.3:1}/>;
        })}
      </svg>
      <span className="bar"/><span className="pulse"/>
      <input type="range" min={0} max={a.values.length-1} step={1} value={index} aria-label={c.title}
        aria-valuetext={describe(c,values)} onChange={e => change({[a.key]:a.values[e.target.valueAsNumber]!})}/>
    </div>
    <div className="caps"><span>{a.low}</span><span>{a.high}</span></div>
  </div>;
}

function Steps({control:c, values, change, step}: EditorProps & {control:Extract<Control,{type:'Steps'}>}) {
  const pattern = String(values[c.key]);
  const set = (next:string) => change({[c.key]:next});
  return <div className="steps">
    <StepRuler title={c.label} count={16} step={step}/>
    <div className="beats">{[0,1,2,3].map(beat =>
      <div className="beat" key={beat}><span className="tiny">0{beat+1}</span><div className="cells">
        {[0,1,2,3].map(offset => {
          const i = beat*4+offset, state = Number(pattern[i]);
          return <button key={i} className="cell" data-hit={state} data-now={i===step || undefined}
            aria-label={`Step ${i+1}, ${['off','closed','open'][state]}`}
            onClick={() => set(pattern.slice(0,i) + (state+1)%3 + pattern.slice(i+1))}><span/></button>;
        })}
      </div></div>)}</div>
    <div className="stepbase"><div className="patterns">
      {Object.entries(c.presets).map(([label,p]) => <button key={label} className="quiet" aria-pressed={p===pattern} onClick={() => set(p)}>{label}</button>)}
    </div><div className="legend"><span>Closed</span><span>Open</span></div></div>
  </div>;
}

function Sequence({control:c, values, applied, change, step}: EditorProps & {control:Extract<Control,{levels:unknown}>}) {
  const count=c.keys.length, max=c.levels.length-1;
  const point=(key:string,i:number)=>[(i+.5)*100/count,100-(Number(values[key])+.5)*100/(max+1)];
  // Levels belong to the score. A pitched lowest row is still a note, and
  // a Curve has no rests. Only erase when the roll actually offers silence.
  const rest=c.type==='PianoRoll'?c.levels.findIndex(level=>/^(?:[-–—]|rest|off|silence)$/i.test(level.trim())):-1;
  const drag=useRef<{id:number;col:number;row:number}|null>(null);
  function paint(e:React.PointerEvent<HTMLDivElement>,first=false) {
    if(!first&&drag.current?.id!==e.pointerId)return;
    const rect=e.currentTarget.getBoundingClientRect();
    const col=Math.max(0,Math.min(count-1,Math.floor(count*(e.clientX-rect.left)/rect.width)));
    const row=Math.max(0,Math.min(max,Math.floor((max+1)*(rect.bottom-e.clientY)/rect.height)));
    // A little motion within the clicked cell must not put an erased note
    // back. Crossing a boundary resumes ordinary continuous drawing.
    if(!first&&drag.current?.col===col&&drag.current.row===row)return;
    drag.current={id:e.pointerId,col,row};
    const key=c.keys[col]!;
    change({[key]:first&&rest>=0&&values[key]===row?rest:row});
  }
  function finish(e:React.PointerEvent<HTMLDivElement>){
    if(drag.current?.id===e.pointerId)drag.current=null;
  }
  const ruler=<StepRuler title={c.label} count={count} step={step}/>;
  const grid=<div className="sequence" data-shape={c.type}
    style={{'--columns':count,'--levels':max+1} as CSSProperties}
    onPointerDown={e=>{
      if(e.button!==0||drag.current)return;
      e.currentTarget.setPointerCapture(e.pointerId);
      paint(e,true);
    }}
    onPointerMove={e=>paint(e)} onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish}>
    {c.type==='Curve'&&<svg aria-hidden viewBox="0 0 100 100" preserveAspectRatio="none">
      <polyline fill="none" stroke="currentColor" strokeWidth="2" vectorEffect="non-scaling-stroke"
        points={c.keys.map((key,i)=>point(key,i).join(',')).join(' ')}/>
    </svg>}
    {c.keys.map((key,i)=>{
      const index=Number(values[key]);
      return <div key={key} className="sequence-column" data-now={i===Math.floor(step*count/16)||undefined}
        data-pending={c.type==='PianoRoll'&&applied&&values[key]!==applied[key]||undefined}>
        <input type="range" min={0} max={max} value={index} aria-label={c.label+' '+(i+1)}
          aria-valuetext={index===rest?'Rest':c.levels[index]} onChange={e=>change({[key]:e.target.valueAsNumber})}
          onKeyDown={e=>{
            if(rest>=0&&(e.key==='Backspace'||e.key==='Delete')){
              e.preventDefault();
              change({[key]:rest});
            }
          }}/>
        {index!==rest&&<i style={{bottom:(index+.5)*100/(max+1)+'%'}} aria-hidden="true">
          {c.type==='PianoRoll'&&c.levels[index]}
        </i>}
        {c.type==='Curve'&&<span>{c.levels[index]}</span>}
      </div>;
    })}
  </div>;
  if(c.type==='Curve')return <>{ruler}{grid}</>;
  // These rows are authored choices, including arbitrary names and optional rests.
  return <div className="score-body fixed-roll" style={{'--levels':c.levels.length} as CSSProperties}>
    {ruler}
    <div className="score-keys" aria-hidden="true">
      {[...c.levels].reverse().map((name,i)=><div key={i} className="score-key" title={name}
        data-sharp={/^[A-G][#♯b♭]/.test(name)}>
        <span>{name}</span>
      </div>)}
    </div>
    {grid}
  </div>;
}

// The server supplies data, never JSX or handlers.
export const ControlView = memo(function ControlView(props:EditorProps) {
  const {control,values} = props;
  const element = useMemo(() => {
    const bindings = Object.fromEntries(keysFor(control).map(key => [key, {$state:'/'+key}]));
    const spec = nestedToFlat({type:control.type, props:bindings, children:[]});
    if (!validateSpec(spec,{checkOrphans:true}).valid) throw Error('Invalid Canvas component');
    return spec.elements[spec.root]!;
  }, [control]);
  const resolved = resolveElementProps(element.props, {stateModel:values}) as Values;
  switch (control.type) {
    case 'Knobs': return <Knobs {...props} control={control} values={resolved}/>;
    case 'Pad': return <Pad {...props} control={control} values={resolved}/>;
    case 'Decay': return <Decay {...props} control={control} values={resolved}/>;
    case 'Curve':
    case 'PianoRoll': return 'key' in control ? null : <Sequence {...props} control={control} values={resolved}/>;
    case 'Knob': return <SingleKnob knob={{...control.axis,label:control.label}}
      value={Number(resolved[control.axis.key])} initial={props.initial} change={props.change}/>;
    case 'Slider': {
      const a=control.axis;
      return <div className="axis-slider">
        <input type="range" min={0} max={a.values.length-1} aria-label={control.title}
          value={a.values.indexOf(Number(resolved[a.key]))} aria-valuetext={describe(control,resolved)}
          onChange={e=>props.change({[a.key]:a.values[e.target.valueAsNumber]!})}/>
        <div><span>{a.low}</span><span>{a.high}</span></div>
      </div>;
    }
    case 'MultiSelect': return <div className="multiple" role="group" aria-label={control.title}>
      {control.options.map(o=><span className="texture" key={o.key}>
        <button aria-pressed={!!resolved[o.key]} onClick={()=>props.change({[o.key]:resolved[o.key]?0:1})}>{o.label}</button>
        <Solo label={o.label} targets={o.solo} compact off={!resolved[o.key]}/>
      </span>)}
    </div>;
    case 'Choice': return <div className="choice" role="group" aria-label={control.title}>
      {control.options.map((label,i)=><button key={i} aria-pressed={resolved[control.key]===i}
        onClick={()=>props.change({[control.key]:i})}><small>{String.fromCharCode(65+i)}</small>{label}</button>)}
    </div>;
    case 'Steps': return <Steps {...props} control={control} values={resolved}/>;
  }
}, (a,b) => {
  // The editor passes the whole score's values. A drag on another part
  // leaves this control's bindings, reset points and audible values intact.
  if(a.control!==b.control || a.change!==b.change || a.step!==b.step)return false;
  if(a.values===b.values && a.initial===b.initial && a.applied===b.applied)return true;
  return keysFor(a.control).every(key=>a.values[key]===b.values[key] &&
    a.initial[key]===b.initial[key] && a.applied?.[key]===b.applied?.[key]);
});
