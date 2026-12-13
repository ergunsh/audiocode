import {afterEach,expect,test,vi} from 'vitest';
import {useAudition,useVariations,partValues} from './audition';
import {act,renderHook} from '@testing-library/react';
import {songName} from '@/data/song';
import type {Control} from '../../../../sdk/src/canvas';
import type {DevState} from '@/data/contract';

afterEach(()=>{vi.useRealTimers();vi.unstubAllGlobals();});

function previewSession(){
  vi.useFakeTimers();
  const pending:Array<{body:{values:{feel:number};generation:number};finish:(response:unknown)=>void}>=[];
  vi.stubGlobal('fetch',vi.fn((_url:string,options:RequestInit)=>new Promise(resolve=>{
    pending.push({body:JSON.parse(String(options.body)),finish:resolve});
  })));
  const state=(generation:number,feel:number):DevState=>({generation,buildStatus:'ready',
    protocol:'excerpt-player-v22',projectPath:'/song.ts',projectHash:'hash',revision:'r'+generation,
    durationSeconds:20,sampleRate:48000,channels:2,initialPlaybackMode:'interactive',
    renderStatus:'idle',semanticNoop:false,buildError:null,canvas:{
    session:'session',sourceHash:'identity',kept:{},initial:{feel:0},values:{feel},
    controls:[{id:'mood',label:'Mood',title:'Mood',type:'Choice',key:'feel',options:['Air','Ground','Fire']}],
  }});
  const hook=renderHook(({source,active})=>useAudition('',source,active),{initialProps:{source:state(1,0),active:true}});
  const advance=()=>act(async()=>{await vi.advanceTimersByTimeAsync(200);});
  const edit=(feel:number)=>act(()=>hook.result.current.change({feel}));
  return {...hook,pending,state,advance,edit};
}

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
  edit(2);await advance();
  expect(pending).toHaveLength(1);
  rerender({source,active:true});await advance();
  expect(pending).toHaveLength(2);
  expect(pending[1]!.body).toMatchObject({generation:2,values:{feel:2}});
  const latest=state(3,2);
  rerender({source:latest,active:true}); // This time the event beats HTTP.
  expect(result.current.ready).toBe(false);
  await act(async()=>pending[1]!.finish({ok:true,json:async()=>latest}));
  expect(result.current.ready).toBe(true);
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
  const kick:Control={id:'k',kind:'bus',label:'Kick',title:'Length',type:'Decay',
    axis:{key:'length',low:'Short',high:'Long',unit:'ms',values:[40,100,150]}};
  const initial={length:100,bass:800,hats:'0000000000000000'};
  const draft={length:150,bass:1600,hats:'1000100010001000'};
  const {result}=renderHook(()=>useVariations(initial));
  act(()=>result.current.change(draft));
  act(()=>result.current.compare({number:0,group:kick.id,values:{...draft,...partValues(kick,initial)}}));
  expect(result.current.target).toEqual({...draft,length:100});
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
