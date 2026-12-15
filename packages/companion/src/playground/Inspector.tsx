import {useEffect, useRef, useState} from 'react';
import {Check, Copy, X} from 'lucide-react';
import {validSpec, type CanvasSpec, type Values} from '../../../sdk/src/canvas';
import {examples, type Example} from './catalog';

const json = (value:unknown) => JSON.stringify(value,null,2);
function CopyButton({text,label}:{text:string;label:string}) {
  const [status,setStatus] = useState('');
  useEffect(() => {
    if (!status) return;
    const timer = setTimeout(() => setStatus(''),2000);
    return () => clearTimeout(timer);
  },[status]);
  return <button className="pg-action" disabled={!text} onClick={async () => {
    try { await navigator.clipboard.writeText(text); setStatus('Copied'); }
    catch { setStatus('Copy failed'); }
  }}>{status==='Copied' ? <Check/> : <Copy/>}<span aria-live="polite">{status || label}</span></button>;
}

export function Inspector({example,spec,values,apply}:{
  example:Example;spec:CanvasSpec;values:Values;apply:(spec:CanvasSpec)=>void;
}) {
  const view = example.group==='Views';
  const original = json(view ? spec.layout : spec);
  const [draft,setDraft] = useState(original);
  const [error,setError] = useState('');
  function update() {
    try {
      const parsed:unknown = JSON.parse(draft);
      if (view) {
        // Views mount next to controls. Validate the fragment in a minimal, complete spec.
        const host = examples.find(e => e.id==='Slider')!.spec;
        if (!validSpec({...host,layout:{type:'Stack',children:['mix',parsed]}}) ||
          (parsed as {type:string}).type !== (example.spec.layout as {type:string}).type) {
          throw Error('Use a valid '+example.name+' view.');
        }
        apply({...spec,layout:parsed as CanvasSpec['layout']});
      } else {
        if (!validSpec(parsed)) throw Error('Check control IDs, allowed values and layout references. Include every control once.');
        apply(parsed);
      }
    } catch (issue) { setError(issue instanceof Error ? issue.message : 'Invalid JSON'); }
  }
  return <section className="pg-inspector">
    {!view && <div>
      <h3>Current values</h3>
      <pre>{json(values)}</pre>
    </div>}
    <div>
      <header><h3>{view ? 'Layout fragment' : 'Canvas spec'}</h3>
        <CopyButton text={draft} label="Copy JSON"/></header>
      <textarea spellCheck={false} aria-label="Example JSON" value={draft} onChange={event => {
        setDraft(event.target.value); setError('');
      }}/>
      {error && <p role="alert">{error}</p>}
      <footer>
        <button className="pg-action" onClick={() => apply(example.spec)}>Restore example</button>
        <button className="pg-action pg-primary" disabled={draft===original} onClick={update}>Apply JSON</button>
      </footer>
    </div>
  </section>;
}

export type Notes = Record<string,string>;
export function NotesDialog({current,notes,onChange,onClose,persistent}:{
  current:string;notes:Notes;onChange:(notes:Notes)=>void;onClose:()=>void;persistent:boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
    if (current) dialog.current?.querySelector('textarea')?.focus();
  },[current]);
  // Keep the field mounted while replacing a note, even if it is briefly empty.
  const [items] = useState(() => examples.filter(e => current ? e.id===current : notes[e.id]?.trim()));
  const title = (e:Example) => e.name+' · '+e.group;
  const report = items.filter(e => notes[e.id]?.trim()).map(e => '## '+title(e)+'\n'+notes[e.id]!.trim()).join('\n\n');
  return <dialog ref={dialog} className="pg-notes" aria-labelledby="notes-title" onClose={onClose}>
    <header>
      <h2 id="notes-title">{current ? items[0]?.group==='Sample layouts' ? 'Layout note' : 'Element note' : 'Review notes'}</h2>
      <button className="pg-icon" aria-label="Close notes" onClick={onClose}><X/></button>
    </header>
    <p>{persistent ? 'Notes save in this browser. Copy them to share with your agent.' :
      'Browser storage unavailable. Copy your notes before leaving.'}</p>
    {!items.length && <p>Use the comment icon on an element or layout to add a note.</p>}
    {items.map(e => <label key={e.id}>{title(e)}
      <textarea placeholder="What broke or could look better?"
        value={notes[e.id] ?? ''} onChange={event => onChange({...notes,[e.id]:event.target.value})}/>
    </label>)}
    <footer><CopyButton text={report} label="Copy notes"/>
      <button className="pg-action pg-primary" onClick={onClose}>Done</button></footer>
  </dialog>;
}
