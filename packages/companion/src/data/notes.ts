import {timeWindows} from './viewport';
import {createWaveformData} from './waveforms';
import type { Arrangement, Coordinate, PartLane } from './arrangement';
import type { Domains } from '../state/domains';
export interface Note {
  readonly sourceId:string; readonly occurrenceId:string; readonly instrumentId:string;
  readonly midi:number; readonly frequencyHz:number; readonly velocity:number;
  readonly onsetFrame:number; readonly gateEndFrame:number; readonly sectionCutFrame:number|null;
  readonly onsetBeats:Coordinate; readonly gateEndBeats:Coordinate; readonly onsetBars:Coordinate;
}
export interface NoteView {readonly projectPath:string;readonly revision:string;readonly generation:number;readonly lane:string;readonly start:number;readonly end:number;readonly sampleRate:number;readonly notes:readonly Note[];readonly unavailableSources:readonly string[]}
export interface LanePreviewState {readonly views:readonly NoteView[];readonly errors:Readonly<Record<string,string>>}
export type NoteState={readonly status:'idle'|'loading'}|{readonly status:'error';readonly message:string}|{readonly status:'ready';readonly value:NoteView};
const record=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const integer=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0;
const text=(v:unknown):v is string=>typeof v==='string'&&v.length>0&&v.length<=4096;
const coordinate=(v:unknown):v is Coordinate=>record(v)&&typeof v.numerator==='string'&&/^-?\d{1,20}$/.test(v.numerator)&&typeof v.denominator==='string'&&/^\d{1,20}$/.test(v.denominator)&&BigInt(v.denominator)>0n;
const invalid=()=>Error('The server returned invalid effective-note metadata.');
export function noteEnd(note:Note):number{return Math.min(note.gateEndFrame,note.sectionCutFrame??Infinity);}
export function projectNotes(view:NoteView,start:number,end:number):NoteView {
  if(view.start===start&&view.end===end)return view;
  return {...view,start,end,notes:view.notes.filter(note=>note.onsetFrame<end&&noteEnd(note)>start)};
}
export function noteViewport(model:Arrangement,saved?:{start:number;end:number}):{start:number;end:number}{
  const width=Math.min(model.durationFrames,model.sampleRate*Math.max(1,saved&&saved.end>saved.start?(saved.end-saved.start)/model.sampleRate:model.durationFrames/model.sampleRate));
  const start=Math.max(0,Math.min(model.durationFrames-width,Math.round(saved?.start??0)));
  return {start,end:Math.min(model.durationFrames,start+Math.round(width))};
}
export function validateNotePage(value:unknown,model:Arrangement,sourceId:string|readonly string[],start:number,end:number,offset:number):{notes:readonly Note[];nextOffset:number|null}{
  const batch=typeof sourceId!=='string',requested=batch?sourceId:[sourceId];
  if(requested.length<1||requested.length>64||new Set(requested).size!==requested.length)throw invalid();
  if(!record(value)||value.version!=='companion-notes-v1'||value.projectHash!==model.projectHash||(batch?(value.sourceId!==undefined||!Array.isArray(value.sourceIds)||value.sourceIds.length!==requested.length||value.sourceIds.some((id,index)=>id!==requested[index])):(value.sourceId!==sourceId||value.sourceIds!==undefined))||value.sampleRate!==model.sampleRate||value.startFrame!==start||value.endFrame!==end||value.offset!==offset||!Array.isArray(value.notes)||value.notes.length>2048||(value.nextOffset!==null&&(!integer(value.nextOffset)||value.nextOffset!==offset+value.notes.length||value.nextOffset<=offset||value.nextOffset>65536)))throw invalid();
  const ids=new Set<string>();
  const notes=value.notes.map(raw=>{
    const actualSource=batch&&record(raw)?raw.sourceId:sourceId;
    if(!record(raw)||typeof actualSource!=='string'||!requested.includes(actualSource)||(raw.sourceId!==undefined&&raw.sourceId!==actualSource)||!text(raw.occurrenceId)||ids.has(JSON.stringify([actualSource,raw.occurrenceId]))||!text(raw.instrumentId)||typeof raw.midi!=='number'||!Number.isInteger(raw.midi)||raw.midi<0||raw.midi>127||typeof raw.frequencyHz!=='number'||!Number.isFinite(raw.frequencyHz)||raw.frequencyHz<=0||typeof raw.velocity!=='number'||!Number.isFinite(raw.velocity)||raw.velocity<0||raw.velocity>1||!integer(raw.onsetFrame)||!integer(raw.gateEndFrame)||raw.gateEndFrame<=raw.onsetFrame||(raw.sectionCutFrame!==null&&!integer(raw.sectionCutFrame))||!coordinate(raw.onsetBeats)||!coordinate(raw.gateEndBeats)||!coordinate(raw.onsetBars))throw invalid();
    ids.add(JSON.stringify([actualSource,raw.occurrenceId]));
    const note={...raw,sourceId:actualSource,onsetBeats:Object.freeze({...raw.onsetBeats}),gateEndBeats:Object.freeze({...raw.gateEndBeats}),onsetBars:Object.freeze({...raw.onsetBars})} as unknown as Note;
    if(note.onsetFrame>=end||noteEnd(note)<=start||noteEnd(note)<=note.onsetFrame)throw invalid();
    return Object.freeze(note);
  });
  return {notes:Object.freeze(notes),nextOffset:value.nextOffset as number|null};
}
// A return and its input lanes can contain the same pattern. Cache complete
// native results by source, including empty sources, so scrolling between them
// does not parse and expand the project again for each routing alias.
interface NoteCoverage {
  readonly start: number;
  readonly end: number;
  readonly sources: ReadonlyMap<string, readonly Note[]>;
  readonly count: number;
}
function createNoteCache() {
  const entries: NoteCoverage[] = [];
  let count = 0;
  return {
    read(source: string, start: number, end: number) {
      for (const entry of entries) {
        if (entry.start > start || entry.end < end) continue;
        const notes = entry.sources.get(source);
        if (notes) return notes;
      }
    },
    remember(entry: NoteCoverage) {
      entries.push(entry);
      count += entry.count;
      while (entries.length > 48 || count > 16384) count -= entries.shift()!.count;
    },
    clear() { entries.length = 0; count = 0; },
  };
}
class NoteCoverageError extends Error {}
const noteLimit = () => new NoteCoverageError('More than 16384 notes in this viewport. Zoom in to inspect this part.');

function createNoteWindow(model: Arrangement, start: number, end: number, basePath: string,
  request: AbortController, cache: ReturnType<typeof createNoteCache>) {
  const {signal} = request;
  const nodes = new Map(model.parts.nodes.map(node => [node.key, node]));
  const sources = (lane: PartLane) => [...new Set(lane.sources)].map(id => nodes.get(id)!);
  const resident = (id: string) => cache.read(id, start, end);

  async function readPage(ids: string[], from: number, to: number, offset: number) {
    const source = ids.length === 1 ? {sourceId: ids[0]!} : {sourceIds: ids};
    // A dense combined page can reach the byte limit before the note limit.
    let limit = ids.length === 1 ? 2048 : 1024;
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      const query = {...source, startFrame: from, endFrame: to, offset, limit};
      const response = await fetch(`${basePath}/api/metadata/notes`, {
        method: 'POST', credentials: 'same-origin', signal,
        headers: {'Content-Type': 'application/json'}, body: JSON.stringify({revision: model.revision, query}),
      });
      const body = await response.json();
      signal.throwIfAborted();
      if (response.ok) {
        if (!record(body) || body.projectHash !== model.projectHash || body.revision !== model.revision || !record(body.data)) throw invalid();
        const page = validateNotePage(body.data, model, ids.length === 1 ? ids[0]! : ids, from, to, offset);
        if (page.notes.length > limit) throw invalid();
        return page;
      }
      const message = body.error?.message ?? 'Effective notes are unavailable.';
      if (body.error?.code === 'NOTE_DATA_UNAVAILABLE') throw new NoteCoverageError(message);
      if (body.error?.code !== 'RESOURCE_LIMIT') throw Error(message);
      if (attempt === 3) throw new NoteCoverageError(message);
      if (message === 'companion response exceeds 1 MiB') {
        limit /= 2;
        continue;
      }
      await new Promise<void>((resolve, reject) => {
        const abort = () => { clearTimeout(timer); reject(new DOMException('Aborted', 'AbortError')); };
        const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, 150 * 2 ** attempt);
        signal.addEventListener('abort', abort, {once: true});
        if (signal.aborted) abort();
      });
    }
  }

  async function fetchSources(patterns: string[], budget: number) {
    const fetched = new Map(patterns.map(id => [id, [] as Note[]]));
    const seen = new Set<string>();
    for (let index = 0; index < patterns.length; index += 64) {
      const ids = patterns.slice(index, index + 64);
      for (const window of timeWindows(start, end, model.sampleRate)) {
        const windowIds = new Set<string>();
        let offset: number | null = 0;
        do {
          const page = await readPage(ids, window.start, window.end, offset);
          for (const note of page.notes) {
            const id = JSON.stringify([note.sourceId, note.occurrenceId]);
            if (windowIds.has(id)) throw invalid();
            windowIds.add(id);
            if (seen.has(id)) continue; // An ongoing gate can cross time windows.
            if (seen.size >= budget) throw noteLimit();
            seen.add(id);
            fetched.get(note.sourceId)!.push(note);
          }
          offset = page.nextOffset;
        } while (offset !== null);
      }
    }
    signal.throwIfAborted();
    if (fetched.size) cache.remember({start, end, sources: fetched, count: seen.size});
    return fetched;
  }

  async function view(lane: PartLane): Promise<NoteView> {
    const all = sources(lane);
    if (all.length > 4096) throw Error('This part exceeds the 4096-source inventory limit.');
    const notes: Note[] = [], unavailableSources: string[] = [], missing: string[] = [];
    for (const source of all) {
      if (source.kind !== 'pattern') { unavailableSources.push(source.id); continue; }
      const cached = resident(source.id);
      if (!cached) { missing.push(source.id); continue; }
      for (const note of cached) {
        if (note.onsetFrame < end && noteEnd(note) > start) notes.push(note);
      }
      if (notes.length > 16384) throw noteLimit();
    }
    if (missing.length) {
      const fetched = await fetchSources(missing, 16384 - notes.length);
      for (const entries of fetched.values()) notes.push(...entries);
    }
    notes.sort((a,b) => a.onsetFrame - b.onsetFrame || a.midi - b.midi || a.occurrenceId.localeCompare(b.occurrenceId));
    return Object.freeze({projectPath: model.projectPath, revision: model.revision, generation: model.generation,
      lane: lane.key, start, end, sampleRate: model.sampleRate, notes: Object.freeze(notes),
      unavailableSources: Object.freeze(unavailableSources)});
  }

  // Group adjacent visible lanes only. The selected lane always goes first.
  // Cache only complete coverage and leave large lanes to their own pages.
  let combine = true;
  async function preview(lanes: readonly PartLane[], first: number, beforeFetch: () => void) {
    const lane = lanes[first]!;
    if (lane.sources.length > 4096) return view(lane);
    const missing = (part: PartLane) => sources(part).filter(s => s.kind === 'pattern' && !resident(s.id)).map(s => s.id);
    const patterns = new Set(missing(lane));
    if (!patterns.size) return view(lane);
    beforeFetch();
    const initial = patterns.size;
    for (let i = first + 1; combine && i < lanes.length && patterns.size < 64; i++) {
      if (lanes[i]!.sources.length > 4096) break;
      const next = missing(lanes[i]!);
      if (patterns.size + next.filter(id => !patterns.has(id)).length > 64) break;
      for (const id of next) patterns.add(id);
    }
    if (patterns.size > initial) {
      try { await fetchSources([...patterns], 16384); }
      catch (error) {
        signal.throwIfAborted();
        if (!(error instanceof NoteCoverageError)) throw error;
        // A combined limit or unavailable sibling must not hide a valid lane.
        combine = false;
      }
    }
    return view(lane);
  }
  return {view, preview};
}
export function startNoteLoader(domains:Domains,basePath:string){
  let closed=false,key='',controller:AbortController|undefined;
  const waveforms=createWaveformData(domains,basePath);
  // Keep completed lanes across scrolling, with fixed entry/note bounds. A
  // viewport change must not repeatedly kill and restart the native parser.
  const cache=createNoteCache();let cacheIdentity='',runId=0,running=0,previewQueued=false;
  async function load(force=false){
    const ticket={id:0};
    try{await loadCurrent(force,ticket);}finally{if(ticket.id&&running===ticket.id){running=0;if(previewQueued&&!closed){previewQueued=false;key='';void load();}}}
  }
  async function loadCurrent(force:boolean,ticket:{id:number}){
    if(closed)return;
    const arrangement=domains.arrangement.getSnapshot();
    if(arrangement.status!=='ready'){controller?.abort();waveforms.reset();key='';domains.notes.set({status:'idle'});domains.notePreviews.set({views:[],errors:{}});return;}
    const model=arrangement.value,saved=domains.preferences.getSnapshot().projects[model.projectPath];
    const lane=model.parts.lanes.find(l=>l.key===saved?.selection)??model.parts.lanes[0];
    if(!lane){controller?.abort();key='';waveforms.clear();domains.notes.set({status:'idle'});domains.notePreviews.set({views:[],errors:{}});return;}
    const {start,end}=noteViewport(model,domains.canvasOverview.getSnapshot()?undefined:saved);
    const identity=JSON.stringify([model.projectPath,model.projectHash,model.revision,model.generation,model.sampleRate]);
    const changed=force||identity!==cacheIdentity;
    if(changed){cache.clear();cacheIdentity=identity;}
    const previewKeys=[...new Set(domains.previewLanes.getSnapshot())].slice(0,48);
    const nextKey=JSON.stringify([model.projectPath,model.projectHash,model.revision,model.generation,model.sampleRate,lane.key,start,end,previewKeys]);
    if(!force&&key===nextKey)return;ticket.id=++runId;running=ticket.id;previewQueued=false;key=nextKey;controller?.abort();const request=new AbortController();controller=request;
    const oldNotes=domains.notes.getSnapshot(),oldPreviews=domains.notePreviews.getSnapshot();
    if(changed||oldNotes.status!=='ready'||oldNotes.value.lane!==lane.key)domains.notes.set({status:'loading'});
    if(changed)domains.notePreviews.set({views:[],errors:{}});
    domains.waveforms.set({views:[],errors:{}});
    try{
      const matches=(view:NoteView,key:string)=>view.projectPath===model.projectPath&&view.revision===model.revision&&view.generation===model.generation&&view.sampleRate===model.sampleRate&&view.lane===key&&view.start===start&&view.end===end;
      const viewport = createNoteWindow(model, start, end, basePath, request, cache);
      const selected=!changed&&oldNotes.status==='ready'&&matches(oldNotes.value,lane.key)
        ? oldNotes.value : await viewport.view(lane);
      request.signal.throwIfAborted();
      if(closed||controller!==request)return;
      domains.notes.set({status:'ready',value:selected});
      const views:NoteView[]=[],errors:Record<string,string>={};let count=0;
      let publishedViews=0,publishedErrors=0;
      const publish=()=>{
        if(views.length===publishedViews&&Object.keys(errors).length===publishedErrors)return;
        publishedViews=views.length;publishedErrors=Object.keys(errors).length;
        domains.notePreviews.set({views:Object.freeze([...views]),errors:Object.freeze({...errors})});
      };
      const previews = previewKeys.map(key => model.parts.lanes.find(item => item.key === key))
        .filter((item): item is PartLane => !!item);
      for(const [index, previewLane] of previews.entries()){
        if(previewQueued)break;
        const key = previewLane.key;
        try{
          const cached=matches(selected,key)?selected:(!changed?oldPreviews.views.find(view=>matches(view,key)):undefined);
          const value=cached??await viewport.preview(previews, index, () => {
            if (changed || !oldPreviews.views.length) publish();
          });
          request.signal.throwIfAborted();
          if(count+value.notes.length>16384)throw Error('Visible lane previews exceed 16384 notes. Zoom in for previews.');
          if(previewQueued)break;count+=value.notes.length;views.push(value);
        }catch(error){request.signal.throwIfAborted();errors[key]=error instanceof Error?error.message:String(error);}
        if(closed||controller!==request)return;
      }
      publish();

    }catch(error){if(!closed&&!request.signal.aborted&&controller===request)domains.notes.set({status:'error',message:error instanceof Error?error.message:String(error)});}
    if(!closed&&!request.signal.aborted&&controller===request&&!previewQueued){
      const lanes=[lane,...previewKeys.filter(key=>key!==lane.key).map(key=>model.parts.lanes.find(item=>item.key===key)).filter((item):item is PartLane=>!!item)];
      await waveforms.load(model,lanes,start,end,request,force).catch(()=>{});
    }
  }
  const subscriptions=[domains.arrangement.subscribe(()=>void load()),domains.preferences.subscribe(()=>void load()),domains.canvasOverview.subscribe(()=>void load()),domains.previewLanes.subscribe(()=>{if(running)previewQueued=true;else void load();})];void load();
  return {refresh:()=>void load(true),destroy:()=>{closed=true;cache.clear();controller?.abort();waveforms.destroy();subscriptions.forEach(unsubscribe=>unsubscribe());domains.notes.set({status:'idle'});domains.notePreviews.set({views:[],errors:{}});}};
}
