export type MixKind='bus'|'pattern'|'clip'|'graph';
export interface MixAdjustment {readonly kind:MixKind;readonly id:string;readonly trimDb:number;readonly mute:boolean;readonly solo:boolean}
export interface MixSnapshot {readonly generation:number;readonly hash:string;readonly graphIdentity:string|null;readonly adjustments:readonly MixAdjustment[]}
export interface RemovedMixTarget {readonly kind:MixKind;readonly id:string;readonly reason:'missing'|'incompatible'}
export interface MixReply {
  readonly revision:string;readonly projectHash:string;readonly mixState:MixSnapshot;readonly takeId:string;
  readonly removedMixTargets:readonly RemovedMixTarget[];
  readonly applied:null|Readonly<{applicationFrame:number;processingFrame:number;transitionFrames:number;downstreamLatencyFrames:number;mixGeneration:number;mixHash:string;takeId:string}>;
}
const object=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value);
const hash=(value:unknown):value is string=>typeof value==='string'&&/^sha256:[a-f0-9]{64}$/.test(value);
const integer=(value:unknown):value is number=>Number.isSafeInteger(value)&&Number(value)>=0;
const target=(value:Record<string,unknown>)=>['bus','pattern','clip','graph'].includes(String(value.kind))&&typeof value.id==='string'&&value.id.length<=128&&/^[A-Za-z][A-Za-z0-9_.-]*$/.test(value.id);
export const mixKey=(value:Pick<MixAdjustment,'kind'|'id'>)=>JSON.stringify([value.kind,value.id]);
export function validateAdjustments(value:unknown):readonly MixAdjustment[] {
  if(!Array.isArray(value)||value.length>64)throw Error('Invalid mix target count');
  const seen=new Set<string>();
  return Object.freeze(value.map(row=>{
    if(!object(row)||!target(row)||typeof row.trimDb!=='number'||!Number.isFinite(row.trimDb)||row.trimDb< -24||row.trimDb>12||typeof row.mute!=='boolean'||typeof row.solo!=='boolean')throw Error('Invalid mix adjustment');
    const item=Object.freeze({kind:row.kind as MixKind,id:row.id as string,trimDb:row.trimDb===0?0:row.trimDb,mute:row.mute,solo:row.solo});
    const key=mixKey(item);if(seen.has(key))throw Error('Duplicate mix target');seen.add(key);return item;
  }));
}
export function validateMixReply(value:unknown,expected:{revision:string;projectHash:string;generation?:number;adjustments?:readonly MixAdjustment[]}):MixReply {
  if(!object(value)||value.ok!==true||value.revision!==expected.revision||value.projectHash!==expected.projectHash||!hash(value.takeId)||!object(value.mixState))throw Error('Mix response identity mismatch');
  const state=value.mixState;
  if(!integer(state.generation)||!hash(state.hash)||(state.graphIdentity!==null&&!hash(state.graphIdentity)))throw Error('Invalid acknowledged mix identity');
  const adjustments=validateAdjustments(state.adjustments);
  if(adjustments.some(row=>row.trimDb===0&&!row.mute&&!row.solo))throw Error('Mix response is not normalized');
  if(expected.generation!==undefined&&state.generation!==expected.generation)throw Error('Mix acknowledgement generation mismatch');
  if(expected.adjustments){
    const requested=validateAdjustments(expected.adjustments).filter(item=>item.trimDb!==0||item.mute||item.solo);
    if(requested.length!==adjustments.length||requested.some(item=>!adjustments.some(row=>mixKey(row)===mixKey(item)&&row.mute===item.mute&&row.solo===item.solo&&Math.abs(row.trimDb-item.trimDb)<=2*Number.EPSILON*Math.max(1,Math.abs(item.trimDb)))))throw Error('Mix acknowledgement differs from requested controls');
  }
  if(!Array.isArray(value.removedMixTargets)||value.removedMixTargets.length>64)throw Error('Invalid removed mix targets');
  const seen=new Set<string>();
  const removedMixTargets=Object.freeze(value.removedMixTargets.map(row=>{
    if(!object(row)||!target(row)||(row.reason!=='missing'&&row.reason!=='incompatible')||(row.reason==='incompatible'&&row.kind!=='graph'))throw Error('Invalid removed mix target');
    const item=Object.freeze({kind:row.kind as MixKind,id:row.id as string,reason:row.reason});
    const key=mixKey(item);if(seen.has(key)||adjustments.some(item=>mixKey(item)===key))throw Error('Inconsistent removed mix target');seen.add(key);return item;
  }));
  if(expected.generation!==undefined&&value.applied===null)throw Error('Mix application acknowledgement is missing');
  let applied:MixReply['applied']=null;
  if(value.applied!==null){
    const row=value.applied;
    if(!object(row)||row.projectHash!==expected.projectHash||row.mixGeneration!==state.generation||row.mixHash!==state.hash||row.takeId!==value.takeId
      ||!integer(row.applicationFrame)||!integer(row.processingFrame)||!integer(row.transitionFrames)||!integer(row.downstreamLatencyFrames)
      ||row.processingFrame<row.applicationFrame||row.processingFrame>row.applicationFrame+row.downstreamLatencyFrames)throw Error('Invalid mix application boundary');
    applied=Object.freeze({applicationFrame:row.applicationFrame,processingFrame:row.processingFrame,transitionFrames:row.transitionFrames,downstreamLatencyFrames:row.downstreamLatencyFrames,mixGeneration:state.generation,mixHash:state.hash,takeId:value.takeId});
  }
  return Object.freeze({revision:expected.revision,projectHash:expected.projectHash,takeId:value.takeId,
    mixState:Object.freeze({generation:state.generation,hash:state.hash,graphIdentity:state.graphIdentity as string|null,adjustments}),removedMixTargets,applied});
}
