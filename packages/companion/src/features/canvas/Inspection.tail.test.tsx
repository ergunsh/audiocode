import {renderHook} from '@testing-library/react';
import {test, expect} from 'vitest';
import type {Arrangement} from '@/data/arrangement';
import type {Transport} from '@/transport/scheduler.js';
import {useInspection} from './Inspection';

const rate = 48000;
const edge = (bar:number) => Math.round(bar*240*rate/112);
const songEnd = edge(45);
const renderedEnd = songEnd + 25260;
const model = {
  sampleRate:rate, durationFrames:renderedEnd,
  spans:[{id:'song',kind:'section',startFrame:0,endFrame:songEnd}],
  grid:{status:'ready',value:{bars:Array.from({length:46},(_,bar)=>({
    bar,startFrame:edge(bar),endFrame:Math.min(edge(bar+1),renderedEnd),
  }))}},
} as unknown as Arrangement;
const transport = {subscribe:()=>()=>{},getSnapshot:()=>({position:0})} as unknown as Transport;

test('a 45-bar arrangement with a release tail still has 45 inspectable musical bars',()=>{
  const {result}=renderHook(()=>useInspection(model,{start:edge(44)/rate,end:songEnd/rate},transport));
  expect(result.current.index).toBe(44);
  expect(result.current.end).toBe(songEnd);
  expect(result.current.total).toBe(45);
  expect(result.current.count).toBe(45);
});

test('scores without sections keep the entire render grid',()=>{
  const {result}=renderHook(()=>useInspection({...model,spans:[]},null,transport));
  expect(result.current.count).toBe(46);
});
