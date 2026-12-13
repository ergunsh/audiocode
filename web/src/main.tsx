import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { AudioLines, ChevronDown, CodeXml, Download, FileDown, FolderOpen, LoaderCircle, RotateCcw, X } from 'lucide-react';
import { TooltipProvider } from '@/components/ui/tooltip';
import { TransportControls, formatTime } from '@/features/transport/TransportControls';
import { ArrangementView } from '@/features/arrangement/ArrangementView';
import { createDomains } from '@/state/domains';
import { createWebTransport } from './transport';
import { readScore } from './model';
import { renderScore } from './sandbox';
import type { WebRender } from './worker';
import tune from '../../examples/v0.2-tune.ts?raw';
import beat from '../../examples/v0.2-beat.ts?raw';
import nocturne from '../../examples/v0.2-nocturne.ts?raw';
import routed from '../../examples/v0.3-routing.ts?raw';
import tone from '../../examples/v0-tone.ts?raw';
import blueHour from '../launch/blue-hour.ts?raw';
import './studio.css';

const examples = { 'Minor Steps': tune, 'Two-Bar Beat': beat, Nocturne: nocturne, 'Parallel Drums': routed, 'Pure Tone': tone, 'Blue Hour': blueHour };
type Draft = { name: string; source: string };
const demo = new URLSearchParams(location.search).get('score') === 'blue-hour';
const initial = demo
  ? { name: 'Blue Hour', source: blueHour }
  : { name: 'Minor Steps', source: tune };
const storageKey = 'audiocode.web.draft.v1';
function restore(): Draft | null {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? 'null');
    if (typeof saved?.name === 'string' && typeof saved.source === 'string') return saved;
  } catch { /* Storage is optional. */ }
  return null;
}
function download(name: string, blob: Blob) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 5000);
}
const domains = createDomains();
let generation = 0;
let job: AbortController | undefined;
let rerun: () => Promise<void>;
const { transport, load } = createWebTransport(domains, () => rerun());

function Overview({ result }: { result: WebRender }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const position = useSyncExternalStore(transport.subscribe, transport.getSnapshot).position;
  const duration = result.frames / result.sampleRate;
  useEffect(() => {
    const host = canvas.current!;
    function draw() {
      const width = Math.max(1, Math.floor(host.clientWidth * devicePixelRatio));
      const height = host.height = Math.round(50 * devicePixelRatio);
      host.width = width;
      const ctx = host.getContext('2d')!;
      ctx.fillStyle = getComputedStyle(host).color;
      const step = Math.max(2, Math.round(3 * devicePixelRatio));
      for (let x = 0; x < width; x += step) {
        let peak = 0;
        for (let i = Math.floor(x * result.frames / width); i < Math.min(result.frames, (x + step) * result.frames / width); i++)
          peak = Math.max(peak, Math.abs(result.master[0][i]!), Math.abs(result.master[1][i]!));
        const extent = Math.max(1, Math.min(1, Math.sqrt(peak * 2)) * height);
        ctx.fillRect(x, (height - extent) / 2, step * 0.62, extent);
      }
    }
    const observer = new ResizeObserver(draw);
    observer.observe(host);
    return () => observer.disconnect();
  }, [result]);
  return <div className="overview">
    <canvas ref={canvas} aria-hidden="true"/>
    <i style={{width: position / duration * 100 + '%'}}/>
    <input type="range" min="0" max={duration} step="0.001" value={position} aria-label="Seek master audio"
      onChange={event => void transport.seek(+event.currentTarget.value)}/>
  </div>;
}

function Studio() {
  const [saved, setSaved] = useState(restore);
  const [draft, setDraft] = useState<Draft>(initial);
  const [active, setActive] = useState<{draft: Draft; result: WebRender}>();
  const [busy, setBusy] = useState(true);
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState('');
  const [inMemory, setInMemory] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const mix = useSyncExternalStore(domains.mixView.subscribe, domains.mixView.getSnapshot);
  const model = useSyncExternalStore(domains.arrangement.subscribe, domains.arrangement.getSnapshot);
  const grid = model.status === 'ready' && model.value.grid?.status === 'ready' ? model.value.grid.value.bars[0] : null;
  const tempo = grid?.beats[1] && grid.beats[0] ? 60 * 48000 * 4 / (grid.beats[1].frame - grid.beats[0].frame) / grid.denominator : null;
  const result = active?.result;
  const stale = active?.draft.source !== draft.source;
  const hasMix = mix.status === 'ready';
  const example = Object.entries(examples).find(([name, source]) => name === draft.name && source === draft.source)?.[0];
  const diagnostics = <>
    {!!error && <p className="diagnostic" role="alert">{error}</p>}
    {result?.diagnostics.map(d => <p className="diagnostic" role="alert" key={d.code}>{d.message}. WAV export disabled.</p>)}
  </>;
  function cancel() {
    job?.abort();
    setBusy(false);
  }
  async function run(next: Draft) {
    job?.abort();
    const current = job = new AbortController();
    setBusy(true);
    setError('');
    try {
      const result = await renderScore(next.source, current.signal);
      if (current.signal.aborted) return;
      const score = readScore(result, next.name, ++generation);
      load(score);
      setActive({draft: next, result});
    } catch (reason) {
      if (!current.signal.aborted) {
        setError(reason instanceof Error ? reason.message : String(reason));
        setEditing(!demo);
      }
    } finally {
      if (job === current) setBusy(false);
    }
  }
  rerun = () => run(draft);
  useEffect(() => {
    void run(initial);
    const key = (event: KeyboardEvent) => {
      if (event.code !== 'Space' || event.defaultPrevented || event.metaKey || event.altKey || event.ctrlKey ||
          (event.target instanceof Element && event.target.closest('button,input,textarea,select,a,summary,[role="slider"],[role="tab"]'))) return;
      event.preventDefault();
      if (!event.repeat) transport.getSnapshot().playing ? transport.pause() : void transport.play();
    };
    document.addEventListener('keydown', key);
    return () => { document.removeEventListener('keydown', key); job?.abort(); void transport.destroy(); };
  }, []);
  function edit(next: Draft) {
    cancel();
    setError('');
    setDraft(next);
    setSaved(next);
    try { localStorage.setItem(storageKey, JSON.stringify(next)); setInMemory(false); }
    catch { setInMemory(true); }
  }
  function choose(name: string) {
    const next = Object.hasOwn(examples, name) ? {name, source: examples[name as keyof typeof examples]} : saved;
    if (!next) return;
    cancel();
    setDraft(next);
    if (name === 'saved') { setEditing(true); setError(''); }
    else void run(next);
  }
  return <TooltipProvider><div className="companion-frame studio">
    <header className="app-chrome">
      {demo ? <a href="../" className="brand"><AudioLines/><strong>AudioCode</strong></a>
          : <div className="brand"><AudioLines/><strong>AudioCode</strong><span>Web companion</span></div>}
      <div className="studio-actions">
        {demo ? <a className="back" href="../">Back to prompt</a> : <>
        <button title="Open a single-file TypeScript score" onClick={() => file.current?.click()}><FolderOpen/>Open<span> .ts</span></button>
        <input ref={file} type="file" accept=".ts" hidden onChange={async event => {
          const picked = event.target.files?.[0];
          event.target.value = '';
          if (!picked) return;
          if (picked.size > 131072) { setError('Choose a TypeScript file under 128 KiB.'); return; }
          try { edit({name: picked.name, source: await picked.text()}); setEditing(true); }
          catch { setError('Could not read the selected file.'); }
        }}/>
        <button aria-pressed={editing} onClick={() => setEditing(!editing)}><CodeXml/>Score</button>
        </>}
        {demo && <button aria-pressed={editing} onClick={() => setEditing(!editing)}><CodeXml/>Score</button>}
        <button className="export" aria-label="Export WAV" disabled={!result?.wav.length || stale || busy || !!error}
          title="Download the authored mix as a 24-bit WAV"
          onClick={() => result && download(draft.name.replace(/\.ts$/, '') + '.wav', new Blob([result.wav], {type:'audio/wav'}))}>
          <Download/><span>Export </span>WAV
        </button>
      </div>
    </header>
    <div className="web-workspace">
      <main data-project-hash={result?.projectHash} data-pcm-hash={result?.pcmHash} className={'companion-main' + (hasMix ? '' : ' master-only')}>
        <div className="score-head">
          {demo ? <div className="score-choice"><h1>{draft.name}</h1></div> : <label className="score-choice">
            <h1>{draft.name}</h1><ChevronDown/>
            <select aria-label="Choose score" value={example ?? 'saved'} onChange={e => choose(e.target.value)}>
              {Object.keys(examples).map(name => <option key={name}>{name}</option>)}
              {saved && <option value="saved">Saved draft · {saved.name}</option>}
            </select>
          </label>}
          {result && <div className="song-facts">
            {tempo && <span>{Number(tempo.toFixed(1))} BPM</span>}{grid && <span>{grid.numerator}/{grid.denominator}</span>}
            <span>{formatTime(result.frames / result.sampleRate)}</span>
          </div>}
        </div>
        <div className="render-line" role="status">
          {busy ? <><LoaderCircle className="spinner"/>Rendering in this browser <button onClick={cancel}>Cancel</button></>
            : stale || error ? <>{active ? 'Listening to the last render of ' + active.draft.name : 'No audio rendered'}
              <button onClick={() => void run(draft)}>{demo ? 'Retry' : 'Render score'}</button></>
            : <><i/>Ready · {hasMix ? 'Listening mix is temporary' : 'Master playback'}</>}
        </div>
        {!editing && diagnostics}
        <TransportControls domains={domains} transport={transport} fixedMode>
          {result && <Overview result={result}/>}
          {!!mix.desired.length && <button className="reset" onClick={transport.resetMix}><RotateCcw/>Reset mix</button>}
        </TransportControls>
        {active ? <ArrangementView domains={domains} transport={transport} retry={() => void run(draft)}/>
          : <div className="web-empty">{busy ? 'Preparing the companion…' : 'Render a score to listen.'}</div>}
        <footer className="companion-footer">
          <span>{result ? '48 kHz · Stereo · ' + (result.peak.truePeak.value ? result.peak.truePeak.value.value.toFixed(2) + ' dBTP' : 'Silence') : 'AudioCode Web'}</span>
          <span>{!demo && 'Rust / WebAssembly '}<a href="./THIRD_PARTY_NOTICES.txt" target="_blank" rel="noreferrer">Licenses</a></span>
        </footer>
      </main>
      {editing && <aside className="score-panel" aria-label="TypeScript score">
        <div className="editor-head"><strong>TypeScript score</strong>
          <button title="Download TypeScript" onClick={() => download('audiocode.project.ts', new Blob([draft.source], {type:'text/plain'}))}><FileDown/>Save .ts</button>
          <button aria-label="Close score" onClick={() => setEditing(false)}><X/></button>
        </div>
        {demo ? <pre className="score-source" tabIndex={0}><code>{draft.source}</code></pre> : <textarea value={draft.source} aria-label="Score source" spellCheck={false} autoCapitalize="off" autoCorrect="off"
          onChange={event => edit({...draft, source:event.target.value})}
          onKeyDown={event => {
            if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') { event.preventDefault(); void run(draft); }
          }}/>}
        {diagnostics}
        {!demo && <div className="editor-bottom">
          <p>One TypeScript file · Synthesized audio up to 60 s. Use the local package for samples and clips.</p>
          <div><small>{example ? 'Example score' : inMemory ? 'Draft in memory' : 'Draft saved in this browser'}</small>
            <button className="export" aria-label={busy ? 'Cancel rendering' : 'Render edited score'} onClick={() => busy ? cancel() : void run(draft)}>{busy ? 'Cancel' : 'Render score'}</button>
          </div>
        </div>}
      </aside>}
    </div>
  </div></TooltipProvider>;
}
createRoot(document.getElementById('root')!).render(<Studio/>);
