import { AudioCodeError } from '../units.js';

export type MixKind = 'bus' | 'pattern' | 'clip' | 'graph';
export interface MixAdjustment { readonly kind:MixKind; readonly id:string; readonly trimDb:number; readonly mute:boolean; readonly solo:boolean }
export interface NativeMixState { readonly generation:number; readonly hash:string; readonly graphIdentity:string|null; readonly adjustments:readonly MixAdjustment[] }
export interface RemovedMixTarget { readonly kind:MixKind; readonly id:string; readonly reason:'missing'|'incompatible' }
export interface NativeMixApplied {
  readonly projectHash:string; readonly mixHash:string; readonly mixGeneration:number;
  readonly applicationFrame:number; readonly processingFrame:number; readonly transitionFrames:number;
  /** Conservative full-route bound, not an exact audible onset. */
  readonly downstreamLatencyFrames:number; readonly takeId:string; readonly mixState:NativeMixState;
}
export const mixKey = (target:Pick<MixAdjustment,'kind'|'id'>):string => JSON.stringify([target.kind,target.id]);
const record=(v:unknown):v is Record<string,unknown>=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const kind=(v:unknown):v is MixKind=>v==='bus'||v==='pattern'||v==='clip'||v==='graph';
const id=(v:unknown):v is string=>typeof v==='string'&&v.length>0&&v.length<=128&&/^[A-Za-z][A-Za-z0-9_.-]*$/.test(v);
export const mixHashValid=(v:unknown):v is string=>typeof v==='string'&&/^sha256:[0-9a-f]{64}$/.test(v);
export function validateAdjustments(value:unknown,code='INVALID_MIX'):readonly MixAdjustment[] {
  const fail=():never=>{throw new AudioCodeError(code,'mix requires at most 64 unique typed targets, finite trim in [-24,12] dB, mute and solo');};
  if(!Array.isArray(value)||value.length>64)return fail();
  const seen=new Set<string>();
  return Object.freeze(value.map(item=>{
    if(!record(item)||Object.keys(item).length!==5||!kind(item.kind)||!id(item.id)||typeof item.trimDb!=='number'||!Number.isFinite(item.trimDb)||item.trimDb< -24||item.trimDb>12||typeof item.mute!=='boolean'||typeof item.solo!=='boolean')return fail();
    const result:MixAdjustment=Object.freeze({kind:item.kind,id:item.id,trimDb:item.trimDb===0?0:item.trimDb,mute:item.mute,solo:item.solo});
    const key=mixKey(result);if(seen.has(key))return fail();seen.add(key);return result;
  }));
}
export function validateMixState(value:unknown):NativeMixState {
  if(!record(value)||!Number.isSafeInteger(value.generation)||Number(value.generation)<0||!mixHashValid(value.hash)||(value.graphIdentity!==null&&!mixHashValid(value.graphIdentity)))throw new AudioCodeError('INVALID_SESSION_FRAME','native mix state identity is invalid');
  const adjustments=validateAdjustments(value.adjustments,'INVALID_SESSION_FRAME');
  if(adjustments.some(item=>item.trimDb===0&&!item.mute&&!item.solo))throw new AudioCodeError('INVALID_SESSION_FRAME','native mix state is not normalized');
  return Object.freeze({generation:Number(value.generation),hash:value.hash,graphIdentity:value.graphIdentity as string|null,adjustments});
}
export function validateRemovedMixTargets(value:unknown):readonly RemovedMixTarget[] {
  if(!Array.isArray(value)||value.length>64)throw new AudioCodeError('INVALID_SESSION_FRAME','native removed mix targets are invalid');
  const seen=new Set<string>();
  return Object.freeze(value.map(item=>{
    if(!record(item)||!kind(item.kind)||!id(item.id)||!['missing','incompatible'].includes(String(item.reason)))throw new AudioCodeError('INVALID_SESSION_FRAME','native removed mix target is invalid');
    const result:RemovedMixTarget=Object.freeze({kind:item.kind,id:item.id,reason:item.reason as RemovedMixTarget['reason']});
    const key=mixKey(result);if(seen.has(key))throw new AudioCodeError('INVALID_SESSION_FRAME','duplicate removed mix target');seen.add(key);return result;
  }));
}
export function sameAdjustments(a:readonly MixAdjustment[],b:readonly MixAdjustment[]):boolean {
  const entries=new Map(a.map(item=>[mixKey(item),item]));
  return a.length===b.length&&b.every(item=>{const other=entries.get(mixKey(item));return other!==undefined&&other.mute===item.mute&&other.solo===item.solo&&Math.abs(other.trimDb-item.trimDb)<=2*Number.EPSILON*Math.max(1,Math.abs(item.trimDb));});
}
