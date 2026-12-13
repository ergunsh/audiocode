import {expect,test} from 'vitest';
import {adjacentBoundary,nearestBoundary,pointerFrame,snappedLoop,timelineBoundaries} from './timeline';
import type {MusicalGrid} from '../data/grid';
for(const rate of [44100,48000,96000])test(`native frame selection preserves ties, reverse direction and partial final bars at ${rate}`,()=>{
 // 120 BPM 4/4 then 180 BPM 3/4; final playback cuts the third bar.
 const grid:MusicalGrid={bars:[{startFrame:0,endFrame:2*rate},{startFrame:2*rate,endFrame:3*rate},{startFrame:3*rate,endFrame:4*rate}].map((span,index)=>({...span,bar:index,numerator:index===0?4:3,denominator:4,startBeats:{numerator:String(index===0?0:index===1?4:7),denominator:'1'},endBeats:{numerator:String(index===0?4:index===1?7:10),denominator:'1'},beats:[]}))};
 const bounds=timelineBoundaries(grid,3*rate+1);
 expect(bounds).toEqual([0,2*rate,3*rate,3*rate+1]);
 expect(nearestBoundary(bounds,rate)).toBe(0);
 expect(snappedLoop(bounds,rate,2.8*rate)).toEqual({start:0,end:3*rate});
 expect(snappedLoop(bounds,2.8*rate,rate)).toEqual({start:0,end:3*rate});
 expect(snappedLoop(bounds,2.1*rate,2.2*rate)).toEqual({start:2*rate,end:3*rate});
 expect(snappedLoop(bounds,2.2*rate,2.1*rate)).toEqual({start:0,end:2*rate});
 expect(snappedLoop(bounds,3*rate+1,4*rate)).toEqual({start:3*rate,end:3*rate+1});
 expect(snappedLoop(bounds,0,-1)).toEqual({start:0,end:2*rate});
 expect(adjacentBoundary(bounds,2.5*rate,-1)).toBe(2*rate);
 expect(adjacentBoundary(bounds,2.5*rate,1)).toBe(3*rate);
 expect(pointerFrame(-10,100,{start:rate,end:3*rate})).toBe(rate);
 expect(pointerFrame(50,100,{start:rate,end:3*rate})).toBe(2*rate);
 expect(pointerFrame(110,100,{start:rate,end:3*rate})).toBe(3*rate);
});
