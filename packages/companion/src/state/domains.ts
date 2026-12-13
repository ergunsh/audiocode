import type {WaveformState} from '../data/waveforms';
import {emptyMix,type MixView} from './mix-controller';
import type {RemovedMixTarget} from '../data/mix';
import type { ArrangementState } from "../data/arrangement";
import type { NoteState, LanePreviewState } from '../data/notes';
import type { DevState, WorkspaceState } from '../data/contract';
import { store } from './store';
export interface Preferences {
  readonly listeningPolicies?: Readonly<Record<string, "responsive" | "stable">>;
  readonly sidebarOpen: boolean;
  readonly sidebarWidth?:number;
  readonly sidebarHeight?:number;
  readonly projects: Readonly<Record<string, Readonly<{ selection: string | null; start: number; end: number }>>>;
}
function listeningPolicies(value: unknown): NonNullable<Preferences['listeningPolicies']> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.freeze(Object.fromEntries(Object.entries(value).filter(([path, policy]) => path.length > 0 && path.length <= 4096 && (policy === 'responsive' || policy === 'stable')).slice(-32)));
}
// View preferences are bounded, untrusted storage; never restore audio or mix state.
function projectPreferences(value:unknown):Preferences['projects'] {
  if(!value||typeof value!=='object'||Array.isArray(value))return Object.freeze({});
  const rows=Object.entries(value).filter(([path,row])=>{
    if(!path||path.length>4096||!row||typeof row!=='object')return false;
    const v=row as Record<string,unknown>;
    return (v.selection===null||typeof v.selection==='string'&&v.selection.length<=2048)
      &&typeof v.start==='number'&&Number.isSafeInteger(v.start)&&v.start>=0
      &&typeof v.end==='number'&&Number.isSafeInteger(v.end)&&v.end>v.start;
  }).slice(-32).map(([path,row])=>[path,Object.freeze({selection:row.selection,start:row.start,end:row.end})]);
  return Object.freeze(Object.fromEntries(rows));
}
export interface ListeningState {
  readonly session: string;
  readonly project: string;
  readonly listener: string;
  readonly generation: number;
  readonly mixHash?:string;readonly projectHash?:string;readonly takeId?:string;readonly removedMixTargets?:readonly RemovedMixTarget[];
  readonly adjustments: Readonly<Record<string, Readonly<{trimDb: number; mute: boolean; solo: boolean}>>>;
}
const dimension=(value:unknown,min:number,max:number,fallback:number)=>typeof value==='number'&&Number.isFinite(value)?Math.round(Math.max(min,Math.min(max,value))):fallback;
export function createDomains(storage?: Pick<Storage, 'getItem' | 'setItem'>) {
  let initial: Preferences = { sidebarOpen: true, sidebarWidth:220, sidebarHeight:120, projects: {}, listeningPolicies: {} };
  try {
    const raw=storage?.getItem('audiocode.companion.preferences.v1');
    const saved: unknown = raw&&raw.length<=262144?JSON.parse(raw):null;
    if (saved && typeof saved === 'object' && 'sidebarOpen' in saved && typeof saved.sidebarOpen === 'boolean') {
      initial = {...initial, sidebarWidth:dimension('sidebarWidth' in saved?saved.sidebarWidth:null,160,480,220),sidebarHeight:dimension('sidebarHeight' in saved?saved.sidebarHeight:null,80,320,120), listeningPolicies:listeningPolicies('listeningPolicies' in saved?saved.listeningPolicies:null), sidebarOpen: saved.sidebarOpen,projects:projectPreferences('projects' in saved?saved.projects:null)};
    }
  } catch { /* Storage may be denied; preferences remain usable in memory. */ }
  let initializedWorkspacePresentation=false;
  const openedViews = new Map<string,number>();
  const preferences = store<Preferences>(Object.freeze(initial));
  const authored = store<DevState | null>(null);
  const arrangement = store<ArrangementState>({status:'idle'});
  const notes = store<NoteState>({status:'idle'});
  const canvasOverview=store(false);
  const previewLanes=store<readonly string[]>([]);
  const waveforms=store<WaveformState>({views:[],errors:{}});
  const notePreviews=store<LanePreviewState>({views:[],errors:{}});
  const workspace = store<WorkspaceState | null>(null);
  const listening = store<ListeningState | null>(null);
  const mixView=store<MixView>(emptyMix);
  return {
    preferences, authored, listening, workspace, arrangement, notes, canvasOverview, previewLanes, notePreviews, waveforms, mixView,
    setPreferences(patch: Partial<Preferences>) {
      const next = Object.freeze({...preferences.getSnapshot(), ...patch,...(patch.sidebarWidth!==undefined?{sidebarWidth:dimension(patch.sidebarWidth,160,480,220)}:{}),...(patch.sidebarHeight!==undefined?{sidebarHeight:dimension(patch.sidebarHeight,80,320,120)}:{}),...(patch.listeningPolicies?{listeningPolicies:listeningPolicies(patch.listeningPolicies)}:{}),...(patch.projects?{projects:projectPreferences(patch.projects)}:{})});
      preferences.set(next);
      try { storage?.setItem('audiocode.companion.preferences.v1', JSON.stringify(next)); } catch { /* In-memory fallback. */ }
    },
    initializeProjectView(path: string, durationFrames: number) {
      const extent=openedViews.get(path);
      openedViews.set(path,durationFrames);
      if(openedViews.size>32)openedViews.delete(openedViews.keys().next().value!);
      const current=preferences.getSnapshot();
      const last=current.projects[path];
      if(extent!==undefined&&(durationFrames===extent||last?.start!==0||last.end!==extent))return;
      this.setPreferences({projects:{...current.projects,[path]:{selection:current.projects[path]?.selection??null,start:0,end:durationFrames}}});
    },
    acceptWorkspace(value: WorkspaceState) {
      if(!initializedWorkspacePresentation&&value.entries.length){
        initializedWorkspacePresentation=true;
        if(!value.songId&&value.entries.length===1)this.setPreferences({sidebarOpen:false});
      }
      // Workspace polls describe authored/catalog state, not the audio clock.
      // Preserve referential identity when the bounded validated snapshot agrees.
      if (JSON.stringify(workspace.getSnapshot()) !== JSON.stringify(value)) workspace.set(value);
    },
    acceptAuthored(value: DevState) {
      const old = authored.getSnapshot();
      if (!old || old.projectPath !== value.projectPath || old.revision !== value.revision || old.generation !== value.generation || old.buildStatus !== value.buildStatus
        || old.incoming !== value.incoming || JSON.stringify(old.canvas) !== JSON.stringify(value.canvas)) authored.set(value);
    },
    // Only acknowledged backend state enters this domain; UI cannot mutate it optimistically.
    acknowledgeListening(value: ListeningState) { listening.set(Object.freeze({...value, adjustments:Object.freeze({...value.adjustments})})); },
    endSession() { listening.set(null); },
  };
}
export type Domains = ReturnType<typeof createDomains>;
