import {validProgressUpdate, type SongProgress} from '../../../sdk/src/progress';
// Shared Canvas schema is pure data validation with no Node dependencies.
import {validHistory, validSnapshot, type CanvasHistoryItem, type CanvasSnapshot} from '../../../sdk/src/canvas';
import {playbackProfiles} from '../../../sdk/src/dev/playback';
export {playbackProfiles};
export interface DevState {
  readonly songTitle?: string;
  readonly takeNote?: string;
  readonly take?: number;
  readonly previous?: boolean;
  readonly comparing?: boolean;
  readonly canvasHistory?: readonly CanvasHistoryItem[];
  readonly historyId?: string;
  readonly incoming?: string;
  readonly canvas?: CanvasSnapshot;
  readonly protocol: 'excerpt-player-v23';
  readonly projectPath: string;
  readonly projectHash: string;
  readonly revision: string;
  readonly generation: number;
  readonly durationSeconds: number;
  readonly sampleRate: number;
  readonly channels: 2;
  readonly initialPlaybackMode: 'interactive';
  readonly playbackProfiles: typeof playbackProfiles;
  readonly buildStatus: 'building' | 'ready' | 'error';
  readonly renderStatus: 'idle' | 'rendering' | 'error';
  readonly semanticNoop: boolean;
  readonly buildError: Readonly<{code: string; message: string}> | null;
}
const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
export function validateState(value: unknown): DevState {
  if (!record(value)
    || ![value.songTitle,value.takeNote,value.incoming].every(s=>s===undefined || typeof s==='string' && s.length<=128)
    || (value.take!==undefined && (!Number.isSafeInteger(value.take)||Number(value.take)<1))
    || !validHistory(value.canvasHistory,value.historyId) || (value.historyId!==undefined && value.comparing!==true)
    || ![value.comparing,value.previous].every(s=>s===undefined || typeof s==='boolean')
    || (value.canvas !== undefined && !validSnapshot(value.canvas)) || value.protocol !== 'excerpt-player-v23' || value.channels !== 2
    || !['projectPath','projectHash','revision'].every(k => typeof value[k] === 'string')
    || !Number.isSafeInteger(value.generation) || Number(value.generation) < 0
    || ![44100,48000,96000].includes(Number(value.sampleRate))
    || typeof value.durationSeconds !== 'number' || !Number.isFinite(value.durationSeconds) || value.durationSeconds <= 0
    || value.initialPlaybackMode !== 'interactive'
    || !record(value.playbackProfiles) || Object.keys(value.playbackProfiles).length !== 2
    || value.playbackProfiles.interactive !== playbackProfiles.interactive
    || value.playbackProfiles.offline !== playbackProfiles.offline
    || !['building','ready','error'].includes(String(value.buildStatus))
    || !['idle','rendering','error'].includes(String(value.renderStatus))
    || typeof value.semanticNoop !== 'boolean'
    || !(value.buildError === null || record(value.buildError) && typeof value.buildError.code === 'string' && typeof value.buildError.message === 'string')) {
    throw new Error('The dev server returned an invalid project snapshot. Reload the matching package.');
  }
  return Object.freeze({...value, playbackProfiles, buildError: value.buildError ? Object.freeze({...value.buildError}) : null}) as unknown as DevState;
}

export interface WorkspaceState {
  readonly protocol:'workspace-v1';
  readonly session:string;
  readonly root:string;
  readonly entries: readonly Readonly<{id:string;path:string;filename:string;folder:string;status:'candidate'|'error';error?:Readonly<{code:string;message:string}>}>[];
  readonly songId?:string|null;
  readonly progress?:SongProgress;
  readonly selected:string|null;
  readonly generation:number;
  readonly status:'empty'|'building'|'ready'|'error';
  readonly error:Readonly<{code:string;message:string}>|null;
  readonly catalogError:Readonly<{code:string;message:string}>|null;
  readonly basePath:string|null;
}
export function validateWorkspace(value:unknown):WorkspaceState {
  if(!record(value)||value.protocol!=='workspace-v1'||typeof value.session!=='string'||typeof value.root!=='string'||!Array.isArray(value.entries)||value.entries.length>512
    ||!value.entries.every(entry=>record(entry)&&['id','path','filename','folder'].every(k=>typeof entry[k]==='string')&&/^[a-f0-9]{32}$/.test(String(entry.id)))
    ||!(value.songId==null||typeof value.songId==='string'&&/^[a-f0-9]{32}$/.test(value.songId))
    ||!(value.selected===null||typeof value.selected==='string')||!Number.isSafeInteger(value.generation)
    ||!['empty','building','ready','error'].includes(String(value.status))
    ||!(value.basePath===null||typeof value.basePath==='string'&&/^\/api\/listeners\/[a-zA-Z0-9_-]{16,64}\/[a-f0-9]{32}$/.test(value.basePath))) throw Error('Invalid workspace snapshot');
  for(const error of [value.error,value.catalogError])if(error!==null&&(!record(error)||typeof error.code!=='string'||typeof error.message!=='string'))throw Error('Invalid workspace error');
  // Optional presentation data must never block the playback connection.
  const activity=value.progress;
  const expiresAt=record(activity)?activity.expiresAt:undefined;
  const progress=typeof expiresAt==='number'&&Number.isSafeInteger(expiresAt)&&validProgressUpdate(activity)
    ? Object.freeze({...activity,expiresAt}) : undefined;
  // Keep server resource telemetry out of authored/catalog state. Audio worker
  // counts can change between otherwise identical workspace polls.
  return Object.freeze({protocol:value.protocol,session:value.session,root:value.root,
    ...(progress&&{progress}),...(value.songId&&{songId:value.songId}),selected:value.selected,generation:value.generation,status:value.status,
    error:value.error,catalogError:value.catalogError,basePath:value.basePath,
    entries:Object.freeze(value.entries.map(entry=>Object.freeze({...entry})))}) as unknown as WorkspaceState;
}
