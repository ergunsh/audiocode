import {afterEach,expect,test,vi} from 'vitest';
import {useAudition,useVariations} from './audition';
import {act,renderHook} from '@testing-library/react';
import {songName} from '@/data/song';
import {playbackProfiles,type DevState} from '@/data/contract';

afterEach(()=>{vi.useRealTimers();vi.unstubAllGlobals();});

function previewSession(continuous=false){
  vi.useFakeTimers();
  const pending:Array<{body:{values:{feel:number};generation:number};finish:(response:unknown)=>void}>=[];
  vi.stubGlobal('fetch',vi.fn((_url:string,options:RequestInit)=>new Promise(resolve=>{
    pending.push({body:JSON.parse(String(options.body)),finish:resolve});
  })));
  const state=(generation:number,feel:number):DevState=>({generation,buildStatus:'ready',
    protocol:'excerpt-player-v23',projectPath:'/song.ts',projectHash:'hash',revision:'r'+generation,
    durationSeconds:20,sampleRate:48000,channels:2,initialPlaybackMode:'interactive',playbackProfiles,
    renderStatus:'idle',semanticNoop:false,buildError:null,canvas:{
    session:'session',sourceHash:'identity',kept:{},initial:{feel:0},values:{feel},
    controls:[continuous
      ? {id:'mood',label:'Mood',title:'Mood',type:'Slider',axis:{key:'feel',values:[0,1,2],unit:'%',low:'Air',high:'Fire'}}
      : {id:'mood',label:'Mood',title:'Mood',type:'Choice',key:'feel',options:['Air','Ground','Fire']}],
  }});
  const initialProps:{source:DevState;active:boolean;recovering?:boolean}={source:state(1,0),active:true};
  const hook=renderHook(({source,active,recovering})=>useAudition('',source,active,recovering),{initialProps});
  const advance=()=>act(async()=>{await vi.advanceTimersByTimeAsync(200);});
  const edit=(feel:number)=>act(()=>hook.result.current.change({feel}));
  return {...hook,pending,state,advance,edit};
}

test('a refused preview allows Undo without marking the rejected sound as heard or saveable',async()=>{
  const {result,rerender,pending,state,advance,edit}=previewSession();
  edit(1);await advance();
  const refused=state(2,1);
  await act(async()=>pending[0]!.finish({ok:true,json:async()=>refused}));
  rerender({source:refused,active:false,recovering:true});
  expect(result.current.applied.feel).toBe(0);
  expect(result.current.ready).toBe(false);
  await act(async()=>result.current.save());
  expect(pending).toHaveLength(1);
  act(()=>result.current.undo());await advance();
  expect(pending[1]!.body).toMatchObject({generation:2,values:{feel:0}});
  const restored=state(3,0);
  await act(async()=>pending[1]!.finish({ok:true,json:async()=>restored}));
  rerender({source:restored,active:true});
  expect(result.current.ready).toBe(true);
});

test('continuous controls combine nearby edits and dispatch even while the gesture continues',async()=>{
  const {result,pending,edit,state,rerender}=previewSession(true);
  const tick=(ms:number)=>act(async()=>{await vi.advanceTimersByTimeAsync(ms);});
  edit(1);await tick(2);edit(2);
  expect(result.current.target.feel).toBe(2);
  expect(result.current.ready).toBe(false);
  await tick(2);edit(1);await tick(2);edit(2);await tick(1);
  expect(pending).toHaveLength(0);
  await tick(1);
  expect(pending).toHaveLength(1);
  expect(pending[0]!.body.values.feel).toBe(2);
  edit(1);await tick(100);
  const applied=state(2,2);
  await act(async()=>pending[0]!.finish({ok:true,json:async()=>applied}));
  rerender({source:applied,active:true});
  await tick(0);
  expect(pending[1]!.body).toMatchObject({generation:2,values:{feel:1}});
});

test('a quick adjustment back to the original skips the preview entirely',async()=>{
  const {result,pending,edit,advance}=previewSession(true);
  edit(1);edit(0);await advance();
  expect(pending).toHaveLength(0);
  expect(result.current.ready).toBe(true);
  act(()=>result.current.undo());
  await act(async()=>{await vi.advanceTimersByTimeAsync(0);});
  expect(pending[0]!.body.values.feel).toBe(1);
});

test('rapid gestures wait for both the authored event and playback, then send just the latest values',async()=>{
  const {result,rerender,pending,state,advance,edit}=previewSession();
  edit(1);await act(async()=>{await vi.advanceTimersByTimeAsync(0);});
  expect(pending).toHaveLength(1);
  edit(2);edit(0);
  const source=state(2,1);
  await act(async()=>pending[0]!.finish({ok:true,json:async()=>source}));
  await advance();
  expect(result.current.ready).toBe(false); // Undo back to the old snapshot while its replacement is coming.
  expect(pending).toHaveLength(1);
  rerender({source,active:false});
  expect(result.current.applied.feel).toBe(0);
  edit(2);await advance();
  expect(pending).toHaveLength(1);
  rerender({source,active:true});await advance();
  expect(result.current.applied.feel).toBe(1);
  expect(pending).toHaveLength(2);
  expect(pending[1]!.body).toMatchObject({generation:2,values:{feel:2}});
  const latest=state(3,2);
  rerender({source:latest,active:true}); // This time the event beats HTTP.
  expect(result.current.ready).toBe(false);
  await act(async()=>pending[1]!.finish({ok:true,json:async()=>latest}));
  expect(result.current.ready).toBe(true);
  expect(result.current.applied.feel).toBe(2);
});

test('a failed old gesture cannot block the next one, but a current error stays visible',async()=>{
  const {result,pending,advance,edit}=previewSession();
  const refused={ok:false,json:async()=>({error:{message:'Bad setting'}})};
  edit(1);await advance();edit(2);
  await act(async()=>pending[0]!.finish(refused));await advance();
  expect(result.current.failure).toBe('');
  expect(pending[1]!.body.values.feel).toBe(2);
  await act(async()=>pending[1]!.finish(refused));await advance();
  expect(result.current.failure).toBe('Bad setting');
  expect(pending).toHaveLength(2);
});

test('comparison keeps the draft intact and an edit forks a variation in one undoable step',()=>{
  const initial={length:100,bass:800,hats:'0000000000000000'};
  const draft={length:150,bass:1600,hats:'1000100010001000'};
  const {result}=renderHook(()=>useVariations(initial));
  act(()=>result.current.change(draft));
  act(()=>result.current.compare({number:0,values:initial}));
  expect(result.current.target).toEqual(initial);
  act(()=>result.current.compare());
  expect(result.current.target).toEqual(draft);
  act(()=>result.current.compare({number:1,values:initial}));
  expect(result.current.draft).toEqual(draft);
  act(()=>result.current.change({length:40}));
  expect(result.current.target).toEqual({...initial,length:40});
  act(()=>result.current.undo());
  expect(result.current.target).toEqual(draft);
  act(()=>result.current.redo());
  expect(result.current.target).toEqual({...initial,length:40});
});
test('song links conceal file extensions, paths and placeholder filenames',()=>{
  expect(songName('/tmp/dark-blue.project.ts')).toBe('Dark Blue');
  expect(songName('my_demo.ts')).toBe('My Demo');
  expect(songName('audiocode.project.ts')).toBe('Untitled song');
  expect(songName('project.ts')).toBe('Untitled song');
});
