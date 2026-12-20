import {act,renderHook} from '@testing-library/react';
import {expect,test,vi} from 'vitest';
import type {Arrangement} from '@/data/arrangement';
import {readSignal,useSignals} from './signals';

test('Canvas plots reject stale identity, the wrong sound or range and malformed series',()=>{
  const model={projectHash:'hash',revision:'take1'} as Arrangement;
  const query={kind:'bus',source:'keys',startFrame:0,endFrame:24000};
  const data={...query,min:Array(256).fill(-.2),max:Array(256).fill(.25),
    rms:Array(256).fill(.1),spectrum:Array(64).fill(-50)};
  const body={ok:true,revision:model.revision,projectHash:model.projectHash,data};
  expect(readSignal(body,model,query).rms).toEqual(data.rms);
  for(const patch of [{ok:false},{revision:'take2'},{projectHash:'other'}]){
    expect(()=>readSignal({...body,...patch},model,query)).toThrow();
  }
  for(const patch of [{kind:'pattern'},{source:'kick'},{endFrame:36000},{startFrame:1},
    {min:[0]},{rms:Array(256).fill(NaN)},{spectrum:Array(64).fill(10)}]){
    expect(()=>readSignal({...body,data:{...data,...patch}},model,query)).toThrow();
  }
});

test('a busy waveform reader retries once and drops the retry if the plot disappears',async()=>{
  vi.useFakeTimers();
  const model={projectHash:'hash',revision:'a',sampleRate:48000,parts:{nodes:[]}} as unknown as Arrangement;
  const layout={type:'Waveform'} as const;
  const request=vi.fn(async()=>({ok:false,json:async()=>({error:{code:'NATIVE_SESSION_CLOSED'}})}));
  vi.stubGlobal('fetch',request);
  try{
    const open=()=>renderHook(()=>useSignals('/song',model,layout,0,48000,true));
    const advance=(ms:number)=>act(async()=>{await vi.advanceTimersByTimeAsync(ms);});
    const first=open();
    await advance(1000);
    expect(request).toHaveBeenCalledTimes(2);
    expect(first.result.current?.get('master')).toBe('Sound unavailable');
    first.unmount();
    const next=open();
    await advance(200);
    next.unmount();
    await advance(1000);
    expect(request).toHaveBeenCalledTimes(3);
  }finally{vi.unstubAllGlobals();vi.useRealTimers();}
});

test('following reads the next bar after the current one and reuses both until the score changes',async()=>{
  vi.useFakeTimers();
  const model={projectHash:'hash',revision:'a',sampleRate:100,parts:{nodes:[]}} as unknown as Arrangement;
  const layout={type:'Waveform'} as const;
  const starts:number[]=[];
  vi.stubGlobal('fetch',async(_url:string,options:RequestInit)=>{
    const {query,revision}=JSON.parse(String(options.body));
    starts.push(query.startFrame);
    return {ok:true,json:async()=>({ok:true,revision,projectHash:'hash',data:{
      ...query,min:Array(256).fill(-.1),max:Array(256).fill(query.startFrame/1000),
      rms:Array(256).fill(.1),spectrum:Array(64).fill(-20),
    }})};
  });
  try{
    const view=renderHook(({score,start,next})=>useSignals('/song',score,layout,start,start+200,true,
      {start:next,end:next+200}),{initialProps:{score:model,start:0,next:200}});
    await act(async()=>{await vi.advanceTimersByTimeAsync(200);});
    expect(starts).toEqual([0,200]);
    view.rerender({score:model,start:200,next:0});
    expect(view.result.current?.get('master')).toMatchObject({max:Array(256).fill(.2)});
    await act(async()=>{await vi.advanceTimersByTimeAsync(200);});
    expect(starts).toEqual([0,200]);
    view.rerender({score:{...model,revision:'b'},start:200,next:0});
    expect(view.result.current).toBeUndefined();
    await act(async()=>{await vi.advanceTimersByTimeAsync(200);});
    expect(starts).toEqual([0,200,200,0]);
    view.unmount();
  }finally{vi.unstubAllGlobals();vi.useRealTimers();}
});

test('a slow inspected bar is read in order without crossing the three-second scope limit',async()=>{
  vi.useFakeTimers();
  const model={projectHash:'hash',revision:'a',sampleRate:100,parts:{nodes:[]}} as unknown as Arrangement;
  const layout={type:'Waveform'} as const;
  const ranges:number[][]=[];
  const request=vi.fn(async(_url:string,options:RequestInit)=>{
    const {query,revision}=JSON.parse(String(options.body));
    ranges.push([query.startFrame,query.endFrame]);
    const level=ranges.length/4;
    return {ok:true,json:async()=>({ok:true,revision,projectHash:'hash',data:{
      ...query,min:Array(256).fill(-level),max:Array(256).fill(level),
      rms:Array(256).fill(level/2),spectrum:Array(64).fill(-20),
    }})};
  });
  vi.stubGlobal('fetch',request);
  try{
    const view=renderHook(()=>useSignals('/song',model,layout,400,801,true));
    await act(async()=>{await vi.advanceTimersByTimeAsync(200);});
    expect(ranges).toEqual([[400,600],[600,801]]);
    const data=view.result.current?.get('master');
    if(!data||typeof data==='string')throw Error('Missing inspected bar');
    expect(data.max).toHaveLength(512);
    expect([data.max[0],data.max[256],data.rms[0],data.rms[256]]).toEqual([.25,.5,.125,.25]);
    view.unmount();
  }finally{vi.unstubAllGlobals();vi.useRealTimers();}
});
