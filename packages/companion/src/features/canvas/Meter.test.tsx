import {act,render} from '@testing-library/react';
import {afterEach,expect,test,vi} from 'vitest';
import {store} from '@/state/store';
import type {NoteView} from '@/data/notes';
import type {Transport,TransportSnapshot} from '@/transport/scheduler.js';
import {Meter} from './Meter';

afterEach(()=>{vi.useRealTimers();vi.unstubAllGlobals();});

function player(){
  vi.useFakeTimers();
  let resize:(width:number)=>void;
  const disconnect=vi.fn();
  vi.stubGlobal('ResizeObserver',class {
    constructor(callback:(rows:unknown[])=>void){
      resize=width=>callback([{contentRect:{width}}]);
    }
    observe(){resize(400);}
    disconnect=disconnect;
  });
  const playback=store({revision:'r1',takeId:'one',position:1,ready:true,playing:true} as TransportSnapshot);
  const peaks=vi.fn(()=>new Float32Array(200));
  const transport={...playback,peaks,currentTime:()=>playback.getSnapshot().position} as unknown as Transport;
  const lanes=['melody','bass'];
  const meter=(views:NoteView[])=><Meter transport={transport} views={views} lanes={lanes} end={20} passage={false}/>;
  const view=render(meter([]));
  const visible=()=>Array.from(view.container.querySelectorAll('.meter>svg path'),(path,i)=>path.getAttribute('opacity')==='1'?i:-1).filter(i=>i>=0);
  return {playback,peaks,visible,view,resize:(width:number)=>resize(width),disconnect,
    update:(views:NoteView[])=>view.rerender(meter(views))};
}

test('the meter redraws at the next visible pixel and follows resizes while paused',()=>{
  const {playback,view,resize,disconnect}=player();
  const needle=view.container.querySelector<HTMLElement>('.needle')!;
  const fill=view.container.querySelector<HTMLElement>('.meter-played')!;
  expect(needle.style.transform).toBe('translateX(20px)');
  expect(fill.style.clipPath).toBe('inset(0 380px 0 0)');
  const writes=vi.spyOn(needle.style,'transform','set');
  act(()=>{playback.set({...playback.getSnapshot(),position:1.01});vi.advanceTimersByTime(35);});
  expect(writes).not.toHaveBeenCalled();
  act(()=>{playback.set({...playback.getSnapshot(),position:1.04});vi.advanceTimersByTime(35);});
  expect(needle.style.transform).toBe('translateX(21px)');
  act(()=>playback.set({...playback.getSnapshot(),position:10,playing:false}));
  act(()=>resize(500));
  expect(needle.style.transform).toBe('translateX(250px)');
  expect(fill.style.clipPath).toBe('inset(0 250px 0 0)');
  disconnect.mockClear();
  view.unmount();
  expect(disconnect).toHaveBeenCalledOnce();
});
function lane(revision:string,lane:string,bin:number):NoteView{
  const beat={numerator:'1',denominator:'1'};
  return {revision,lane,projectPath:'/song.ts',generation:1,start:0,end:960000,sampleRate:48000,unavailableSources:[],
    notes:[{onsetFrame:bin*4800,gateEndFrame:bin*4800+500,velocity:1,sectionCutFrame:null,sourceId:lane,
      occurrenceId:lane+'0',instrumentId:'piano',midi:69,frequencyHz:440,onsetBars:beat,onsetBeats:beat,gateEndBeats:beat}]};
}

test('the score survives empty and partial reloads and switches only with the audible revision',()=>{
  const {update,visible,playback,peaks}=player();
  update([lane('r1','melody',1),lane('r1','bass',180)]);
  expect(visible()).toEqual([1,180]);
  peaks.mockClear();
  update([]);act(()=>vi.advanceTimersByTime(1600));
  expect(visible()).toEqual([1,180]);
  const next=[lane('r2','melody',30),lane('r2','bass',92)];
  update(next.slice(0,1));expect(visible()).toEqual([1,180]);
  update(next);expect(visible()).toEqual([1,180]);
  act(()=>playback.set({...playback.getSnapshot(),revision:'r2',takeId:'two'}));
  expect(visible()).toEqual([30,92]);
  expect(peaks).not.toHaveBeenCalled();
});

test('audio-only peaks stay visible after PCM eviction and never carry into the next take',()=>{
  const {visible,playback,peaks}=player();
  const at=(i:number)=>{const bins=new Float32Array(200);bins[i]=.4;return bins;};
  peaks.mockImplementationOnce(()=>at(4)).mockImplementationOnce(()=>at(90));
  act(()=>vi.advanceTimersByTime(2000));
  expect(visible()).toEqual([4,90]);
  act(()=>playback.set({...playback.getSnapshot(),takeId:'two'}));
  expect(visible()).toEqual([]);
});
