import {expect,test} from 'vitest';
import {validateAdjustments,validateMixReply} from './mix';
const hash='sha256:'+'a'.repeat(64),take='sha256:'+'b'.repeat(64);
const adjustment={kind:'bus' as const,id:'return',trimDb:-6,mute:false,solo:true};
const expected={revision:'revision-1',projectHash:hash};
const reply={ok:true,...expected,takeId:take,mixState:{generation:3,hash,graphIdentity:null,adjustments:[adjustment]},removedMixTargets:[],applied:null};
test('mix boundary copies immutable typed state and refuses stale, duplicate, unnormalized or inconsistent responses',()=>{
  const valid=validateMixReply(reply,expected);
  expect(Object.isFrozen(valid.mixState.adjustments[0])).toBe(true);expect(Object.isFrozen(valid.removedMixTargets)).toBe(true);
  for(const invalid of [null,{...reply,revision:'old'},{...reply,takeId:'unknown'},{...reply,mixState:{...reply.mixState,generation:-1}},
    {...reply,mixState:{...reply.mixState,adjustments:[adjustment,adjustment]}},
    {...reply,mixState:{...reply.mixState,adjustments:[{...adjustment,trimDb:0,solo:false}]}},
    {...reply,removedMixTargets:[{kind:'bus',id:'return',reason:'missing'}]},
    {...reply,removedMixTargets:[{kind:'bus',id:'old',reason:'incompatible'}]},
    {...reply,applied:{projectHash:hash,mixGeneration:3,mixHash:hash,takeId:take,applicationFrame:100,processingFrame:99,transitionFrames:144,downstreamLatencyFrames:0}}])expect(()=>validateMixReply(invalid,expected)).toThrow();
  expect(()=>validateMixReply(reply,{...expected,generation:4})).toThrow();
  expect(()=>validateMixReply(reply,{...expected,adjustments:[{...adjustment,mute:true}]})).toThrow();
  expect(()=>validateMixReply(reply,{...expected,generation:3,adjustments:[adjustment]})).toThrow('acknowledgement is missing');
  expect(validateMixReply(reply,{...expected,adjustments:[adjustment]}).mixState.generation).toBe(3);
});
test('outgoing mix snapshots stay bounded and detached from later gesture mutations',()=>{
  const mutable={...adjustment};const snapshot=validateAdjustments([mutable]);mutable.trimDb=-3;expect(snapshot[0]!.trimDb).toBe(-6);
  for(const invalid of [Array(65).fill(adjustment),[{...adjustment,trimDb:NaN}],[{...adjustment,trimDb:13}],[{...adjustment,id:'../route'}],[{...adjustment,mute:1}]])expect(()=>validateAdjustments(invalid)).toThrow();
});
