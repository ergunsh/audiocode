import type {MusicalGrid} from '../data/grid';
export interface FrameRange {readonly start:number;readonly end:number}
/** Only native boundaries, plus the actual playback endpoint (including a partial bar). */
export function timelineBoundaries(grid:MusicalGrid,duration:number):readonly number[]{
 return [...new Set([0,duration,...grid.bars.flatMap(bar=>[bar.startFrame,bar.endFrame]).map(frame=>Math.max(0,Math.min(duration,frame)))])].sort((a,b)=>a-b);
}
export function nearestBoundary(boundaries:readonly number[],frame:number):number{
 let lo=0,hi=boundaries.length-1;
 while(lo<hi){const mid=(lo+hi)>>>1;if(boundaries[mid]!<frame)lo=mid+1;else hi=mid;}
 if(lo===0)return 0;
 return frame-boundaries[lo-1]!<=boundaries[lo]!-frame?lo-1:lo;
}
export function snappedLoop(boundaries:readonly number[],anchor:number,focus:number):FrameRange{
 let a=nearestBoundary(boundaries,anchor),b=nearestBoundary(boundaries,focus);
 if(a===b){const direction=focus<anchor?-1:1;b=Math.max(0,Math.min(boundaries.length-1,a+direction));if(a===b)a=Math.max(0,Math.min(boundaries.length-1,a-direction));}
 return {start:boundaries[Math.min(a,b)]!,end:boundaries[Math.max(a,b)]!};
}
export function adjacentBoundary(boundaries:readonly number[],frame:number,direction:number):number{
 const nearest=nearestBoundary(boundaries,frame),value=boundaries[nearest]!;
 const index=direction>0?(value>frame?nearest:nearest+1):(value<frame?nearest:nearest-1);
 return boundaries[Math.max(0,Math.min(boundaries.length-1,index))]!;
}
export function pointerFrame(x:number,width:number,range:FrameRange):number{
 return Math.round(range.start+Math.max(0,Math.min(1,x/Math.max(1,width)))*(range.end-range.start));
}
