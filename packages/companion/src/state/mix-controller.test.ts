import {afterEach,expect,test,vi} from 'vitest';
import {createDomains} from './domains';
import {startMixController} from './mix-controller';
import {playbackProfiles,validateState} from '../data/contract';
import type {MixAdjustment,MixReply} from '../data/mix';
import type {Transport} from '../transport/scheduler.js';
const hash='sha256:'+'a'.repeat(64);
const source=validateState({protocol:'excerpt-player-v23',projectPath:'/song.ts',projectHash:hash,revision:'revision-1',generation:1,durationSeconds:12,sampleRate:48000,channels:2,initialPlaybackMode:'interactive',playbackProfiles,buildStatus:'ready',renderStatus:'idle',semanticNoop:false,buildError:null});
const reply=(generation=0,adjustments:readonly MixAdjustment[]=[]):MixReply=>({revision:source.revision,projectHash:hash,takeId:hash,mixState:{generation,hash,graphIdentity:null,adjustments},removedMixTargets:[],applied:null});
const target={kind:'bus' as const,id:'main'};
function fixture(firstReadError?:Error){
  vi.useFakeTimers();const domains=createDomains();domains.acceptAuthored(source);
  const readMix=vi.fn(async()=>reply()),requests:{generation:number;adjustments:readonly MixAdjustment[];resolve(value:MixReply):void;reject(error:Error):void}[]=[];
  const transport={getSnapshot:()=>({ready:true,mode:'interactive',requestedMode:'interactive',revision:source.revision}),subscribe:()=>()=>{},readMix,
    applyMix:(generation:number,adjustments:readonly MixAdjustment[])=>new Promise<MixReply>((resolve,reject)=>requests.push({generation,adjustments,resolve,reject}))} as unknown as Transport;
  if(firstReadError)readMix.mockRejectedValueOnce(firstReadError);
  const owner=startMixController(domains,transport,{session:'session',listener:'listener'});return {domains,owner,requests,readMix};
}
afterEach(()=>vi.useRealTimers());
test('switching a whole solo group is atomic and keeps unrelated trims and mutes',async()=>{
  const f=fixture();await vi.advanceTimersByTimeAsync(0);
  const bass={kind:'bus' as const,id:'bass'},keys={kind:'bus' as const,id:'keys'};
  f.owner.update(target,{mute:true});
  f.owner.update(bass,{trimDb:-4});
  f.owner.setSolos([keys,bass]);
  await vi.advanceTimersByTimeAsync(1);
  expect(f.requests).toHaveLength(1);
  expect(f.requests[0]!.adjustments).toEqual([
    {...target,mute:true,trimDb:0,solo:false},{...bass,mute:false,trimDb:-4,solo:true},{...keys,mute:false,trimDb:0,solo:true},
  ]);
  f.owner.setSolos([bass]);
  f.owner.setSolos([keys]);
  f.requests[0]!.resolve(reply(1,f.requests[0]!.adjustments));await vi.advanceTimersByTimeAsync(1);
  expect(f.requests).toHaveLength(2);
  expect(f.requests[1]!.adjustments.filter(row=>row.solo).map(row=>row.id)).toEqual(['keys']);
  f.requests[1]!.resolve(reply(2,f.requests[1]!.adjustments));await vi.advanceTimersByTimeAsync(1);
  f.owner.setSolos([]);await vi.advanceTimersByTimeAsync(1);
  expect(f.requests[2]!.adjustments).toEqual([
    {...target,mute:true,trimDb:0,solo:false},{...bass,mute:false,trimDb:-4,solo:false},
  ]);
  f.owner.destroy();
});
test('rapid gestures coalesce and only acknowledged snapshots enter the listening domain',async()=>{
  const f=fixture();await vi.advanceTimersByTimeAsync(0);const authored=f.domains.authored.getSnapshot(),preferences=f.domains.preferences.getSnapshot();
  for(let i=1;i<=20;i++)f.owner.update(target,{trimDb:-i*.5});
  expect(f.requests).toHaveLength(0);expect(f.domains.listening.getSnapshot()!.generation).toBe(0);
  await vi.advanceTimersByTimeAsync(50);expect(f.requests).toHaveLength(1);expect(f.requests[0]!.adjustments[0]!.trimDb).toBe(-10);
  f.owner.update(target,{mute:true});f.requests[0]!.resolve(reply(1,f.requests[0]!.adjustments));await vi.advanceTimersByTimeAsync(1);
  expect(f.requests).toHaveLength(2);expect(f.requests[1]!.generation).toBe(1);expect(f.requests[1]!.adjustments[0]!.mute).toBe(true);
  expect(Object.values(f.domains.listening.getSnapshot()!.adjustments)[0]!.mute).toBe(false);
  f.requests[1]!.resolve(reply(2,f.requests[1]!.adjustments));await vi.advanceTimersByTimeAsync(0);
  expect(f.domains.mixView.getSnapshot().status).toBe('ready');expect(f.domains.listening.getSnapshot()!.generation).toBe(2);
  expect(f.domains.authored.getSnapshot()).toBe(authored);expect(f.domains.preferences.getSnapshot()).toBe(preferences);
  f.owner.reset();await vi.advanceTimersByTimeAsync(0);expect(f.requests[2]!.adjustments).toEqual([]);expect(f.domains.listening.getSnapshot()!.generation).toBe(2);
  f.requests[2]!.resolve(reply(3));await vi.advanceTimersByTimeAsync(0);expect(f.domains.listening.getSnapshot()!.adjustments).toEqual({});f.owner.destroy();
});
test('uncertain updates retain acknowledged truth, explicit refresh recovers, and late teardown replies are ignored',async()=>{
  const f=fixture();await vi.advanceTimersByTimeAsync(0);f.owner.update(target,{mute:true});await vi.advanceTimersByTimeAsync(50);
  f.requests[0]!.reject(Error('Connection interrupted'));await vi.advanceTimersByTimeAsync(0);
  expect(f.domains.mixView.getSnapshot().status).toBe('error');expect(f.domains.listening.getSnapshot()!.generation).toBe(0);
  f.readMix.mockResolvedValue(reply(1,[{...target,trimDb:0,mute:true,solo:false}]));f.owner.refresh();await vi.advanceTimersByTimeAsync(0);
  expect(f.domains.listening.getSnapshot()!.generation).toBe(1);
  f.owner.update(target,{solo:true});await vi.advanceTimersByTimeAsync(50);f.owner.destroy();f.requests[1]!.resolve(reply(2,f.requests[1]!.adjustments));await vi.advanceTimersByTimeAsync(0);
  expect(f.domains.listening.getSnapshot()).toBeNull();expect(f.domains.mixView.getSnapshot().status).toBe('idle');
});

test('invalid saves retain acknowledged mix and suspend gestures until a valid build',async()=>{
  const f=fixture();await vi.advanceTimersByTimeAsync(0);
  f.owner.update(target,{trimDb:-.5});await vi.advanceTimersByTimeAsync(50);
  const accepted=reply(1,f.requests[0]!.adjustments);f.requests[0]!.resolve(accepted);await vi.advanceTimersByTimeAsync(0);
  const listening=f.domains.listening.getSnapshot();
  for(const buildStatus of ['building','error'] as const){
    f.domains.acceptAuthored({...source,generation:2,buildStatus});
    expect(f.domains.mixView.getSnapshot()).toMatchObject({status:'suspended',accepted,desired:accepted.mixState.adjustments});
    expect(f.domains.listening.getSnapshot()).toBe(listening);
    f.owner.update(target,{trimDb:-3});f.owner.reset();await vi.advanceTimersByTimeAsync(100);
    expect(f.requests).toHaveLength(1);
  }
  f.readMix.mockResolvedValue(accepted);f.domains.acceptAuthored({...source,generation:3});await vi.advanceTimersByTimeAsync(0);
  expect(f.domains.mixView.getSnapshot()).toMatchObject({status:'ready',accepted,desired:accepted.mixState.adjustments});f.owner.destroy();
});

test('a confirmed stale mix read retries without replacing acknowledged listening truth',async()=>{
  const f=fixture(Object.assign(Error('mix must address the current ready revision'),{code:'STALE_MIX'}));
  await vi.advanceTimersByTimeAsync(0);expect(f.domains.mixView.getSnapshot().status).toBe('loading');expect(f.domains.listening.getSnapshot()).toBeNull();
  await vi.advanceTimersByTimeAsync(100);expect(f.readMix).toHaveBeenCalledTimes(2);expect(f.domains.mixView.getSnapshot().status).toBe('ready');expect(f.domains.listening.getSnapshot()!.generation).toBe(0);f.owner.destroy();
});

test('initial native preparation starts immediately and a detached controller ignores its receipt',async()=>{
  const f=fixture();expect(f.readMix).toHaveBeenCalledTimes(1);
  expect(f.domains.mixView.getSnapshot().status).toBe('loading');
  f.owner.destroy();await vi.advanceTimersByTimeAsync(0);
  expect(f.domains.listening.getSnapshot()).toBeNull();expect(f.domains.mixView.getSnapshot().status).toBe('idle');
});
