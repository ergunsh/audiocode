import { afterEach, expect, test, vi } from 'vitest';
import { startArrangementLoader, validateParts, validateTimeline } from './arrangement';
import { createDomains } from '../state/domains';
import { playbackProfiles, validateState } from './contract';

const hash='hash';
const parts={version:'companion-parts-v1',projectHash:hash,nodes:[{key:'["pattern","p"]',kind:'pattern',id:'p',origins:[{kind:'authored',authoredId:'p'}],audiblePath:true,directToMaster:true}],edges:[],lanes:[{key:'["pattern","p"]',role:'part',sources:['["pattern","p"]'],noteData:'available'}]};
const timeline={version:'companion-timeline-v1',projectHash:hash,sampleRate:48000,offset:0,startFrame:0,endFrame:48000,spans:[],nextOffset:null,graphExtentFromPreparedPlan:false};
const state=(revision:string,generation:number)=>validateState({protocol:'excerpt-player-v23',projectPath:'/song.ts',projectHash:hash,revision,generation,durationSeconds:1,sampleRate:48000,channels:2,initialPlaybackMode:'interactive',playbackProfiles,buildStatus:'ready',renderStatus:'idle',semanticNoop:false,buildError:null});
afterEach(()=>vi.unstubAllGlobals());
test('metadata boundary rejects stale identity, unbounded pages and dangling routes',()=>{
  expect(validateParts(parts,hash).lanes).toHaveLength(1);
  expect(()=>validateParts(parts,'stale')).toThrow();
  expect(()=>validateParts({...parts,edges:[{from:'missing',to:parts.nodes[0]!.key,role:'send'}]},hash)).toThrow();
  expect(()=>validateParts({...parts,nodes:[{...parts.nodes[0],key:'incorrect'}]},hash)).toThrow();
  expect(()=>validateTimeline({...timeline,nextOffset:0},hash,48000,0,48000)).toThrow();
  expect(()=>validateTimeline({...timeline,spans:Array(513).fill({})},hash,48000,0,48000)).toThrow();
});
test('one session loader rejects late obsolete responses and reprojects semantic no-op generations',async()=>{
  const domains=createDomains();domains.acceptAuthored(state('old',1));
  const pending:{revision:string;kind:string;signal:AbortSignal;resolve:(value:unknown)=>void}[]=[];
  vi.stubGlobal('fetch',vi.fn((url:string,options:RequestInit)=>new Promise(resolve=>pending.push({revision:JSON.parse(String(options.body)).revision,kind:url.split('/').at(-1)!,signal:options.signal as AbortSignal,resolve}))));
  const loader=startArrangementLoader(domains,'/owned');
  expect(pending).toHaveLength(1);
  domains.acceptAuthored(state('new',2));expect(pending[0]!.signal.aborted).toBe(true);
  const reply=(index:number,data:unknown)=>pending[index]!.resolve({ok:true,json:async()=>({revision:pending[index]!.revision,projectHash:hash,data})});
  reply(1,{parts});await vi.waitFor(()=>expect(pending).toHaveLength(3));
  reply(2,timeline);await vi.waitFor(()=>expect(pending).toHaveLength(4));
  reply(3,{version:'companion-grid-v1',projectHash:hash,sampleRate:48000,startFrame:0,endFrame:48000,bars:[{bar:0,startFrame:0,endFrame:96000,startBeats:{numerator:'0',denominator:'1'},endBeats:{numerator:'4',denominator:'1'},numerator:4,denominator:4,beats:[0,1,2,3].map(i=>({beat:i+1,frame:i*24000,quarterBeats:{numerator:String(i),denominator:'1'}}))}]});
  await vi.waitFor(()=>expect(domains.arrangement.getSnapshot().status).toBe('ready'));
  const ready=domains.arrangement.getSnapshot();expect(ready.status==='ready'&&ready.value.revision).toBe('new');
  // A transport can deliver a late response even after its fetch was aborted.
  reply(0,{parts});await new Promise(resolve=>setTimeout(resolve,0));
  expect(domains.arrangement.getSnapshot()).toBe(ready);
  domains.acceptAuthored({...state('new',3),buildStatus:'building'});expect(domains.arrangement.getSnapshot()).toBe(ready);
  domains.acceptAuthored({...state('new',3),buildStatus:'error'});expect(domains.arrangement.getSnapshot()).toBe(ready);
  domains.acceptAuthored(state('new',3));expect(domains.arrangement.getSnapshot().status).toBe('loading');
  const count=pending.length;domains.acceptAuthored(state('new',3));expect(pending).toHaveLength(count);
  loader.destroy();expect(domains.arrangement.getSnapshot().status).toBe('idle');
  expect(pending.at(-1)!.signal.aborted).toBe(true);
});

test('the project snapshot requires matching live and rendered playback profiles',()=>{
  const ready=state('current',1);
  expect(ready.playbackProfiles).toEqual({interactive:'interactive-audition-v3',offline:'offline-master-v1'});
  for(const incompatible of [
    {protocol:'excerpt-player-v22'},
    {initialPlaybackMode:'offline'},
    {playbackProfiles:{interactive:playbackProfiles.interactive}},
    {playbackProfiles:{...playbackProfiles,offline:'unsupported'}},
    {playbackProfiles:{...playbackProfiles,other:'unsupported'}},
  ]) expect(()=>validateState({...ready,...incompatible})).toThrow(/invalid project snapshot/);
});

test('Canvas projection waits for playback and drops superseded edits',async()=>{
  vi.useFakeTimers();
  const domains=createDomains();
  const source=(revision:string,generation:number)=>({...state(revision,generation),
    canvas:{session:'session'} as NonNullable<ReturnType<typeof state>['canvas']>});
  domains.acceptAuthored(source('second',2));
  let revision='first';
  const listeners=new Set<()=>void>();
  const transport={
    getSnapshot:()=>({revision,playing:true} as import('../transport/scheduler.js').TransportSnapshot),
    subscribe(fn:()=>void){listeners.add(fn);return ()=>{listeners.delete(fn);};},
  };
  const fetch=vi.fn((_url:string,_options:RequestInit)=>new Promise(()=>{}));
  vi.stubGlobal('fetch',fetch);
  const loader=startArrangementLoader(domains,'/owned',transport);
  try{
    await vi.advanceTimersByTimeAsync(200);
    expect(fetch).not.toHaveBeenCalled();
    revision='second';listeners.forEach(fn=>fn());
    await vi.advanceTimersByTimeAsync(90);
    domains.acceptAuthored(source('third',3));
    revision='third';listeners.forEach(fn=>fn());
    await vi.advanceTimersByTimeAsync(180);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetch.mock.calls[0]![1].body)).revision).toBe('third');
    expect(listeners.size).toBe(0);
  }finally{loader.destroy();vi.useRealTimers();}
});
