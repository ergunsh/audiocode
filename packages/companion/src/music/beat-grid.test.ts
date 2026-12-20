import {expect,test} from 'vitest';
import {beatLines,subdivisionLines} from './beat-grid';
import type {MusicalGrid} from '../data/grid';
test('four-four beats use native nonuniform frames and decimate only at distant zoom',()=>{
 const grid:MusicalGrid={bars:[{bar:0,startFrame:0,endFrame:480,numerator:4,denominator:4,startBeats:{numerator:'0',denominator:'1'},endBeats:{numerator:'4',denominator:'1'},beats:[0,120,200,340].map((frame,index)=>({frame,beat:index+1,quarterBeats:{numerator:String(index),denominator:'1'}}))}]};
 expect(beatLines(grid,0,480,480).map(({x,beat,strong})=>({x,beat,strong}))).toEqual([{x:0,beat:1,strong:true},{x:120,beat:2,strong:false},{x:200,beat:3,strong:false},{x:340,beat:4,strong:false}]);
 expect(subdivisionLines(grid,0,480,20)).toEqual([]);
 expect(subdivisionLines(grid,130,220,90)).toEqual([10,30,50]);
 expect(subdivisionLines(grid,120,200,40)).toEqual([20]);
 expect(beatLines(grid,0,480,20)).toHaveLength(1);
 expect(beatLines(grid,130,350,220).map(line=>line.frame)).toEqual([200,340]);
});
