import {type ReactNode} from 'react';
import {BookmarkPlus, ChevronDown, LoaderCircle, Redo2, RotateCcw, Undo2} from 'lucide-react';
import type {CanvasLayout, CanvasSnapshot, Control, Passage} from '../../../../sdk/src/canvas';
import {ControlView, describe} from './Controls';
import {partValues, same, type Audition} from './audition';
import type {KnobSession} from './Knobs';
import {Solo} from './Solo';
import {Visual} from './Visuals';
import './surface.css';

const label=(n:number)=>n?'Variation '+n:'Original';

function Module({control:c,edit,memory,step}:{
  control:Control;edit:Audition;memory:KnobSession;step:number;
}) {
  const {target,versions,listen}=edit;
  const current=partValues(c,target);
  const changed=!same(current,versions[0]!.values);
  const copyable=versions.some(v=>!same(current,v.values));
  const readout=c.type==='Pad'||c.type==='Decay'||c.type==='Slider'||c.type==='Steps';
  return <section className="module" data-control={c.type} data-module={c.id}>
    <div className="module-heading">
      <h2>{c.title}</h2>
      {readout&&<span className="readout">{describe(c,target)}</span>}
      <Solo label={c.label} targets={c.solo??(c.kind?[{kind:c.kind,id:c.id}]:undefined)}/>
      {versions.length>1?<label className="borrow" title={'Copy just '+c.label+' from another variation'}>
        Copy from<ChevronDown/>
        <select aria-label={'Copy '+c.label+' from'} disabled={!copyable} value="" onChange={e=>{
          const version=versions.find(v=>v.number===Number(e.target.value));
          if(version)edit.change(partValues(c,version.values));
        }}>
          <option value="" disabled>Copy {c.label} from…</option>
          {versions.map(v=><option key={v.number} value={v.number} disabled={same(current,v.values)}>{label(v.number)}</option>)}
        </select>
      </label>:<button className="quiet reset-group" title={'Reset '+c.label} aria-label={'Reset '+c.label}
        disabled={!changed} onClick={()=>edit.change(partValues(c,versions[0]!.values))}><RotateCcw/></button>}
      {edit.controls.length>1&&<button className="quiet hear-one" aria-pressed={listen?.group===c.id}
        title={'Hear original '+c.label+' with other edits intact'} aria-label={'Compare '+c.label}
        disabled={(!changed||!!listen&&!listen.group)&&listen?.group!==c.id}
        onClick={()=>listen?.group===c.id?edit.compare():edit.compare(0,c)}>A/B</button>}
    </div>
    <ControlView memory={memory} control={c} change={edit.change} values={target}
      step={['Steps','PianoRoll','Curve'].includes(c.type)?step:-1}/>
  </section>;
}

export function Surface({edit,snapshot,step,held,passage,blocked,memory}:{
  edit:Audition;snapshot:CanvasSnapshot;step:number;held:boolean;passage?:Passage;blocked:boolean;memory:KnobSession;
}) {
  const {listen,controls,versions}=edit;
  const {initial}=snapshot;
  const byId=new Map(controls.map(c=>[c.id,c]));
  function render(node:CanvasLayout, i=0):ReactNode {
    if(typeof node==='string')return <Module key={node} control={byId.get(node)!} edit={edit} memory={memory} step={step}/>;
    if(node.type==='Text')return <p key={i} className="canvas-copy">{node.text}</p>;
    if(node.type==='Button')return <button key={i} className="patch" aria-pressed={same(node.patch,edit.target)}
      onClick={()=>edit.change(node.patch)}>{node.label}</button>;
    if(!('children' in node))return <Visual key={i} view={node}/>;
    return <div key={i} className={node.type==='Row'?'layout-row':'layout-stack'}>
      {node.title&&<h3>{node.title}</h3>}
      {node.children.map(render)}
    </div>;
  }
  const last=snapshot.variations?.at(-1);
  // Keep the latest save or the version being compared within easy reach.
  const visibleSave=versions.find(v=>v.number===(listen?.number||last?.number));
  const updating=!edit.ready&&!blocked;
  return <div className="surface">
    <div className="variation-bar" role="group" aria-label="Variations">
      <div className="versions" inert={held}>
        <button aria-pressed={listen?.number===0&&!listen.group} onClick={()=>edit.compare(0)}>Original</button>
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
          {snapshot.layout?render(snapshot.layout):<div className="auto-grid">{controls.map(c=>render(c.id))}</div>}
        </div>
      </div>
    </div>
  </div>;
}
