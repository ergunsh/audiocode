import type {PlaybackMode} from '../../../sdk/src/dev/playback';
import type {MixAdjustment,MixReply} from '../data/mix';
import type {DevState} from '../data/contract';
export type {PlaybackMode};
export type ListeningPolicy = 'responsive' | 'stable';
export interface LoopRange { readonly start: number; readonly end: number }
export interface ChannelLevels {
  readonly revision: string;
  readonly takeId: string;
  db(key: string): number;
}
export interface TransportSnapshot {
  readonly status: Readonly<{ kind: string; label: string; detail: string }>;
  readonly playing: boolean;
  readonly position: number;
  readonly duration: number;
  readonly revision: string | null;
  readonly requestedRevision: string | null;
  readonly projectPath: string;
  readonly buildStatus: string;
  readonly mode: PlaybackMode;
  readonly requestedMode: PlaybackMode;
  readonly liveBufferSeconds?: number;
  readonly processingLeadSeconds?: number;
  readonly liveOverload?: boolean;
  readonly liveLimit?: string;
  readonly listeningPolicy?: ListeningPolicy;
  readonly loop: LoopRange | null;
  readonly ready: boolean;
  readonly sampleRate: number;
  readonly clientId: string;
  readonly transportEpoch: number;
  readonly takeId: string | null;
}
export interface Transport {
  readonly ready: Promise<void>;
  getSnapshot(): TransportSnapshot;
  subscribe(listener: () => void): () => void;
  currentTime(): number;
  channelLevels?(): ChannelLevels | null;
  peaks?(end: number): Float32Array;
  play(): Promise<void>;
  listenRendered?(): Promise<void>;
  retryLive?(): Promise<void>;
  pause(): void;
  seek(position: number): Promise<void>;
  replay(): Promise<void>;
  selectListeningPolicy?(policy: ListeningPolicy): boolean;
  setLoop(range: LoopRange | null, options?: {playFromStart: boolean}): void;
  setMix?(target:Pick<MixAdjustment,'kind'|'id'>,patch:Partial<Pick<MixAdjustment,'trimDb'|'mute'|'solo'>>):void;
  setSolos?(targets:readonly Pick<MixAdjustment,'kind'|'id'>[]):void;
  resetMix?():void;
  refreshMix?():void;
  readMix?():Promise<MixReply>;
  applyMix?(expectedGeneration:number,adjustments:readonly MixAdjustment[]):Promise<MixReply>;
  rebuild(): Promise<void>;
  destroy(): Promise<void>;
}
export function createTransport(options?: {
  listeningPolicyForProject?: (path: string) => ListeningPolicy;
  mixPending?: () => boolean;
  basePath?: string;
  validateState?: (value: unknown) => DevState;
  validateMix?: (value:unknown,expected:{revision:string;projectHash:string})=>MixReply;
}): Transport;
