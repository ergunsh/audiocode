import {expect, test} from 'vitest';
import {followLoop,type SongClock} from './loop';

function clock(...names:string[]):SongClock {
  const point={numerator:'0',denominator:'1'};
  return {revision:names.join(),sampleRate:100,end:names.length,
    sections:names.map((id,i)=>({kind:'section',ordinal:i,id,startFrame:i*100,endFrame:(i+1)*100,startBars:point,endBars:point}))};
}
test('whole score and repeated sections follow their new extent',()=>{
  const a=clock('A','A','B'),b=clock('A','C','A','B');
  expect(followLoop(a,b,{start:0,end:3})).toEqual({start:0,end:4});
  expect(followLoop(b,a,{start:0,end:4})).toEqual({start:0,end:3});
  expect(followLoop(a,b,{start:1,end:2})).toEqual({start:2,end:3});
  expect(followLoop(b,a,{start:1,end:2})).toBeNull();
  expect(followLoop(a,b,{start:.2,end:1.9})).toEqual({start:.2,end:1.9});
  expect(followLoop(b,a,{start:2.1,end:3.1})).toBeNull();
});
