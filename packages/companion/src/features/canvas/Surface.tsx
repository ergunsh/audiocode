import {type ReactNode} from 'react';
import {BookmarkPlus, ChevronDown, LoaderCircle, Redo2, RotateCcw, Undo2} from 'lucide-react';
import type {CanvasLayout, CanvasSnapshot, CanvasSpec, Control, Passage} from '../../../../sdk/src/canvas';
import {ControlView, describe} from './Controls';
import {partValues, same, type Audition} from './audition';
import {Panel} from './Panel';
import {Solo} from './Solo';
import {Visual} from './Visuals';
import './surface.css';
import './panel.css';

const label=(n:number)=>n?'Variation '+n:'Original';
type Editor=Pick<Audition,'target'|'versions'|'failure'|'applied'|'change'|'controls'|'begin'|'end'>;

function Module({control:c,edit,initial,step,held}:{
  control:Control;edit:Editor;initial:CanvasSnapshot['initial'];step:number;held:boolean;
}) {
  if(c.type==='Panel')return <section className="module" data-control="Panel" data-module={c.id} aria-label={c.label}>
    {(c.solo||c.kind)&&<div className="module-heading">
      <h2>{c.label}</h2><Solo label={c.label} targets={c.solo??[{kind:c.kind!,id:c.id}]}/>
    </div>}
    <Panel panel={c} bind={c.bind} label={c.label} edit={edit} held={held}/>
  </section>;
  const {target,versions}=edit;
  const current=partValues(c,target);
  const copyable=versions.some(v=>!same(current,v.values));
  const readout=c.type==='Pad'||c.type==='Decay'||c.type==='Slider'||c.type==='Steps';
  const pending=!edit.failure&&!same(current,edit.applied);
  return <section className="module" data-control={c.type} data-module={c.id} aria-busy={pending}>
    <div className="module-heading">
      <h2>{c.title}</h2>
      {pending&&<span className="audio-pending" role="status">Updating audio…</span>}
      {readout&&<span className="readout">{describe(c,target)}</span>}
      <Solo label={c.label} targets={c.solo??(c.kind?[{kind:c.kind,id:c.id}]:undefined)}/>
      {versions.length>1&&<label className="borrow" title={'Copy just '+c.label+' from another variation'}>
        Copy from<ChevronDown/>
        <select aria-label={'Copy '+c.label+' from'} disabled={!copyable} value="" onChange={e=>{
          const version=versions.find(v=>v.number===Number(e.target.value));
          if(version)edit.change(partValues(c,version.values));
        }}>
          <option value="" disabled>Copy {c.label} from…</option>
          {versions.map(v=><option key={v.number} value={v.number} disabled={same(current,v.values)}>{label(v.number)}</option>)}
        </select>
      </label>}
    </div>
    <ControlView control={c} change={edit.change} values={target} initial={initial} applied={edit.applied}
      step={['Steps','PianoRoll','Curve'].includes(c.type)?step:-1}/>
  </section>;
}

export function CanvasContent({edit,spec,step,held=false,session}:{
  edit:Editor;spec:CanvasSpec;step:number;held?:boolean;session?:string;
}) {
  const {initial,layout}=spec;
  const byId=new Map(edit.controls.map(c=>[c.id,c]));
  function render(node:CanvasLayout, i=0):ReactNode {
    if(typeof node==='string')return <Module key={node} held={held} control={byId.get(node)!} edit={edit} initial={initial} step={step}/>;
    if(node.type==='Text')return <p key={i} className="canvas-copy">{node.text}</p>;
    if(node.type==='Button')return <button key={i} className="patch" aria-pressed={same(node.patch,edit.target)}
      onClick={()=>edit.change(node.patch)}>{node.label}</button>;
    if(!('children' in node))return <Visual key={i} view={node}/>;
    return <div key={i} className={node.type==='Row'?'layout-row':'layout-stack'}>
      {node.title&&<h3>{node.title}</h3>}
      {node.children.map(render)}
    </div>;
  }
  return <>
    {spec.panel&&<Panel key={session} panel={spec.panel} edit={edit} held={held}/>}
    {layout?render(layout):<div className="auto-grid">{edit.controls.map(c=>render(c.id))}</div>}
  </>;
}

export function Surface({edit,snapshot,step,held,passage,blocked}:{
  edit:Audition;snapshot:CanvasSnapshot;step:number;held:boolean;passage?:Passage;blocked:boolean;
}) {
  const {listen,controls,versions}=edit;
  const {initial}=snapshot;
  const last=snapshot.variations?.at(-1);
  // Keep the latest save or the version being compared within easy reach.
  const visibleSave=versions.find(v=>v.number===(listen?.number||last?.number));
  const updating=!edit.ready&&!blocked;
  return <div className="surface">
    <div className="variation-bar" role="group" aria-label="Variations">
      <div className="versions" inert={held}>
        <button aria-pressed={listen?.number===0} onClick={()=>edit.compare(0)}>Original</button>
        <button aria-pressed={!listen} title="Return to the current draft" onClick={()=>edit.compare()}>Current</button>
        {visibleSave&&<button key={visibleSave.number} aria-pressed={listen?.number===visibleSave.number}
          title={visibleSave.number===last?.number&&edit.received?'Received by agent':'Saved locally for your agent'}
          onClick={()=>edit.compare(visibleSave.number)}>{label(visibleSave.number)}
          {visibleSave.number===last?.number&&edit.received&&<span aria-label="Received by agent">✓</span>}</button>}
      </div>
      <div className="history" inert={held}>
        <button title="Undo" aria-label="Undo" disabled={!edit.past.length} onClick={edit.undo}><Undo2/></button>
        <button title="Redo" aria-label="Redo" disabled={!edit.future.length} onClick={edit.redo}><Redo2/></button>
        <button title="Reset all controls" aria-label="Reset all controls" disabled={same(edit.target,initial)}
          onClick={()=>edit.change(initial)}><RotateCcw/></button>
      </div>
      <button className="primary capture" aria-busy={updating} title={updating?'Updating audio…':undefined}
        disabled={!edit.ready||blocked} onClick={()=>void edit.save(passage)}>
        {updating?<LoaderCircle className="updating"/>:<BookmarkPlus/>}Save variation</button>
    </div>
    <div className="slot">
      <div className="sheet" data-focused={!snapshot.layout&&controls.length===1&&controls[0]?.type==='Choice'||undefined}>
        <div className="composition" inert={held}
          onPointerDownCapture={e=>edit.begin(e.pointerId)}
          onPointerUpCapture={e=>edit.end(e.pointerId)} onPointerCancelCapture={e=>edit.end(e.pointerId)}
          onLostPointerCapture={e=>edit.end(e.pointerId)}>
          <CanvasContent edit={edit} spec={snapshot} step={step} held={held} session={snapshot.session}/>
        </div>
      </div>
    </div>
  </div>;
}
