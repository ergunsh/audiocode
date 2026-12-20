import {useEffect, useRef, useState} from 'react';
import {
  ArrowLeft, ChevronLeft, ChevronRight, CodeXml, Grid2X2, LayoutGrid, PanelsTopLeft, Menu, MessageSquare,
  Moon, Pause, Piano, Play, Repeat2, RotateCcw, Rows2, Search, Smartphone, Sun, X,
} from 'lucide-react';
import type {CanvasSpec} from '../../../sdk/src/canvas';
import {elements, elementsIn, examples, groups, samples, type Example} from './catalog';
import {Inspector, NotesDialog, type Notes} from './Inspector';
import {Preview} from './Preview';
import {LoopIndicators} from './LoopIndicators';
import {ScorePreview} from './ScorePreview';

const storageKey = 'audiocode.playground.notes.v1';
function readNotes():Notes {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? '{}');
    return Object.fromEntries(examples.filter(e => typeof saved?.[e.id]==='string').map(e => [e.id,saved[e.id]]));
  } catch { return {}; }
}
function Related({example,spec}:{example:Example;spec:CanvasSpec}) {
  const layout = example.group==='Sample layouts';
  const links = layout ? elementsIn(spec) : samples.filter(s => elementsIn(s.spec).includes(example));
  if (!links.length) return null;
  return <div className="pg-related">
    <span>{layout ? 'Elements' : 'Used in'}</span>
    {links.map(e => <a key={e.id} href={'#'+e.id}>
      {e.name}{e.name==='PianoRoll' && (e.group==='Views' ? ' view' : ' control')}
    </a>)}
    {example.name==='PianoRoll' && <a href="#score">Score preview</a>}
  </div>;
}

function Card({example,visible,focused,animate,noted,openNotes}:{
  example:Example;visible:boolean;focused:boolean;animate:boolean;noted:boolean;openNotes:()=>void;
}) {
  const {id,icon:Icon,name,hint} = example;
  const [spec,setSpec] = useState(example.spec);
  const [values,setValues] = useState(spec.initial);
  const [revision,setRevision] = useState(0);
  if (!visible) return null;
  function reset(next:CanvasSpec) {
    setSpec(next);
    setValues(next.initial);
    setRevision(n => n+1);
  }
  return <article className="pg-card" aria-label={name+' · '+example.group}>
    <header>
      <h2><a href={'#'+id}><Icon/>{name}</a></h2>
      <button className="pg-icon" aria-label={'Reset '+name} title="Reset preview" onClick={() => reset(spec)}>
        <RotateCcw/>
      </button>
      {!focused && <a className="pg-icon" aria-label={'Inspect '+name} title="Inspect and edit JSON" href={'#'+id}>
        <CodeXml/>
      </a>}
      <button className="pg-icon" aria-label={'Note on '+name} title={noted ? 'Edit note' : 'Add note'}
        data-noted={noted} onClick={openNotes}><MessageSquare/></button>
      <p>{hint}</p>
    </header>
    <Preview key={revision} spec={spec} values={values} animate={animate}
      change={patch => setValues(old => ({...old,...patch}))}/>
    {(focused || example.group==='Sample layouts') && <Related example={example} spec={spec}/>}
    {focused && <Inspector key={'spec'+revision} example={example} spec={spec} values={values} apply={reset}/>}
  </article>;
}

export function Playground() {
  const [hash,setHash] = useState(location.hash);
  const focus = examples.find(e => e.id===hash.slice(1));
  const loops = hash==='#loops';
  const score = hash==='#score';
  const layouts = hash==='#layouts' || focus?.group==='Sample layouts';
  const collection = layouts ? samples : elements;
  const home = layouts ? '#layouts' : '#all';
  const findLabel = layouts ? 'Find a layout' : 'Find an element';
  const [search,setSearch] = useState('');
  const [animate,setAnimate] = useState(false);
  const [wide,setWide] = useState(false);
  const [compact,setCompact] = useState(false);
  const [dark,setDark] = useState(() => window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false);
  const [menu,setMenu] = useState(false);
  const [notes,setNotes] = useState(readNotes);
  const [persistent,setPersistent] = useState(true);
  const [dialog,setDialog] = useState<string>();
  const input = useRef<HTMLInputElement>(null);
  const main = useRef<HTMLElement>(null);
  const count = examples.filter(e => notes[e.id]?.trim()).length;
  const query = search.trim().toLowerCase();
  const matches = collection.filter(e => [e.name,e.group,e.hint,...(layouts ? elementsIn(e.spec).map(part => part.name) : [])]
    .some(text => text.toLowerCase().includes(query)));
  const index = focus ? collection.indexOf(focus) : -1;
  useEffect(() => {
    const navigate = () => {
      setHash(location.hash); setSearch(''); setMenu(false);
      if (main.current) main.current.scrollTop = 0;
    };
    const shortcuts = (event:KeyboardEvent) => {
      if (dialog!==undefined || event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key==='Escape') setMenu(false);
      if (event.key==='/' && !(event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement)) {
        event.preventDefault();
        if (window.matchMedia('(max-width:760px)').matches) setMenu(true);
        requestAnimationFrame(() => input.current?.focus());
      }
    };
    window.addEventListener('hashchange',navigate);
    window.addEventListener('keydown',shortcuts);
    return () => {
      window.removeEventListener('hashchange',navigate);
      window.removeEventListener('keydown',shortcuts);
    };
  },[dialog]);
  function filter(value:string) {
    setSearch(value);
    if (focus || loops || score) {
      history.replaceState(null,'',home);
      setHash(home);
    }
    if (main.current) main.current.scrollTop = 0;
  }
  function save(next:Notes) {
    setNotes(next);
    try { localStorage.setItem(storageKey,JSON.stringify(next)); setPersistent(true); }
    catch { setPersistent(false); }
  }
  const theme = dark ? 'light' : 'dark';
  return <div className="pg" style={{colorScheme:dark?'dark':'light'}}>
    {menu && <button className="pg-scrim" aria-label="Close navigation" onClick={() => setMenu(false)}/>}
    <aside data-open={menu}>
      <a className="pg-brand" href="#all" onClick={() => {setMenu(false);setSearch('');}}>
        <svg aria-hidden="true" viewBox="0 0 28 28" fill="currentColor">
          <path d="M1 11h3v7H1zm5-5h3v16H6zm5-4h3v24h-3zm5 6h3v13h-3zm5-3h3v18h-3zm5 7h2v5h-2z"/>
        </svg>AudioCode
      </a>
      <label className="pg-search">
        <Search/><input ref={input} placeholder={findLabel} aria-label={findLabel} value={search}
          onChange={event => filter(event.target.value)} onKeyDown={event => {
            if (event.key==='Escape') filter('');
            if (event.key==='Enter' && matches[0]) {location.hash=matches[0].id;setMenu(false);}
          }}/>
        {search ? <button aria-label="Clear search" onClick={() => filter('')}><X/></button> : <kbd>/</kbd>}
      </label>
      <nav aria-label="Canvas elements" onClick={e => {
        if ((e.target as Element).closest('a')) {setMenu(false);setSearch('');}
      }}>
        <a href="#all" aria-current={!layouts&&!focus&&!loops&&!score&&!query?'page':undefined}><LayoutGrid/>All elements<small>{elements.length}</small></a>
        <a href="#layouts" aria-current={layouts&&!focus&&!query?'page':undefined}><PanelsTopLeft/>Sample layouts<small>{samples.length}</small></a>
        <a href="#loops" aria-current={loops?'page':undefined}><Repeat2/>Loop indicators</a>
        <a href="#score" aria-current={score?'page':undefined}><Piano/>Score preview</a>
        {(layouts ? ['Sample layouts'] : groups).map(group => <section key={group}>
          <h2>{layouts ? 'Examples' : group}</h2>
          {matches.filter(e => e.group===group).map(({icon:Icon,name,id}) =>
            <a key={id} href={'#'+id} aria-current={focus?.id===id?'page':undefined}>
              <Icon/>{name}{notes[id]?.trim() && <i aria-label="Has note"/>}
            </a>)}
        </section>)}
        {!matches.length && <p>No matches found</p>}
      </nav>
    </aside>
    <main ref={main}>
      <div className="pg-content" data-loops={loops || undefined}>
        <header className="pg-header">
          <button className="pg-icon pg-menu" aria-label="Browse elements" aria-expanded={menu} onClick={() => setMenu(true)}><Menu/></button>
          <div>
            <h1>{score ? 'Keys & drums' : loops ? 'Loop indicators' : 'Companion playground'}</h1>
            <p>{score ? 'Scroll to change pitches. Click the ruler to jump in time, or click the grid to add notes. Silent preview.' :
              loops ? 'Click Playhead to follow playback across all three plots. Use the arrows to browse bars.' :
              (layouts ? 'Explore complete Canvas layouts with simulated data.' : 'Try the Canvas elements agents can use.')+' Previews run without audio.'}</p>
          </div>
          <div className="pg-tools">
            <button className="pg-action" aria-pressed={animate} onClick={() => setAnimate(!animate)}
              title="Animate playheads and step indicators">
              {animate ? <Pause/> : <Play/>}{animate ? 'Pause' : 'Animate'}
            </button>
            <button className="pg-action" onClick={() => setDialog('')}><MessageSquare/>Notes {count || ''}</button>
            <button className="pg-icon" title={'Use '+theme+' theme'} aria-label={'Use '+theme+' theme'}
              onClick={() => setDark(!dark)}>{dark ? <Sun/> : <Moon/>}</button>
          </div>
        </header>
        {loops && <LoopIndicators animate={animate} dark={dark}/>}
        {score && <ScorePreview animate={animate}/>}
        {layouts && !focus && !query && <a className="pg-score-example" href="#score"><Piano/>Try the editable score in Keys &amp; drums</a>}
        {focus ? <div className="pg-toolbar">
          <a href={home}><ArrowLeft/>{layouts ? 'Sample layouts' : 'All elements'}</a>
          <span>{index+1} / {collection.length}</span>
          <button className="pg-action" aria-label="Compact preview" title="Preview at 375 px" aria-pressed={compact}
            onClick={() => setCompact(!compact)}><Smartphone/>375 px</button>
          {[-1,1].map(delta => <a key={delta} className="pg-icon" aria-label={(delta<0?'Previous ':'Next ')+(layouts?'layout':'element')}
            href={'#'+collection[(index+delta+collection.length)%collection.length]!.id}>
            {delta<0 ? <ChevronLeft/> : <ChevronRight/>}
          </a>)}
        </div> : null}
        {!matches.length && <div className="pg-empty">No {layouts?'layouts':'elements'} match “{search}”.
          <button className="pg-action" onClick={() => filter('')}>Clear search</button>
        </div>}
        {[...groups,'Sample layouts'].map(group => {
          const visible = loops || score ? [] : focus ? [focus].filter(e => e.group===group) : matches.filter(e => e.group===group);
          return <section className="pg-group" key={group} hidden={!visible.length}>
            {!focus && <header>
              <h2>{group}</h2><small>{visible.length}</small>
              {!layouts && matches[0]?.group===group && <div className="pg-switch" role="group" aria-label="Preview width">
                <button className="pg-icon" aria-label="Two columns" title="Two columns" aria-pressed={!wide} onClick={() => setWide(false)}><Grid2X2/></button>
                <button className="pg-icon" aria-label="Full width" title="Full width" aria-pressed={wide} onClick={() => setWide(true)}><Rows2/></button>
              </div>}
            </header>}
            <div className="pg-grid" data-wide={layouts || wide || !!focus} data-compact={compact && !!focus}>
              {examples.filter(e => e.group===group).map(e => <div key={e.id} hidden={!visible.includes(e)}>
                <Card example={e} focused={focus===e} animate={animate} visible={visible.includes(e)}
                  noted={!!notes[e.id]?.trim()} openNotes={() => setDialog(e.id)}/>
              </div>)}
            </div>
          </section>;
        })}
      </div>
    </main>
    {dialog!==undefined && <NotesDialog current={dialog} notes={notes} persistent={persistent}
      onChange={save} onClose={() => setDialog(undefined)}/>}
  </div>;
}
