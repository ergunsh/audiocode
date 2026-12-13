import type {MusicalGrid} from '../data/grid';
export interface BeatLine {readonly x:number;readonly frame:number;readonly bar:number;readonly beat:number;readonly strong:boolean}
/** Native beat positions, with screen-space decimation only; never invent equal-time beats. */
export function beatLines(grid:MusicalGrid,start:number,end:number,width:number,minBeatPixels=10):readonly BeatLine[]{
 if(end<=start||width<=0)return [];
 const result:BeatLine[]=[];let previousBar=-Infinity;
 for(const bar of grid.bars){
  if(bar.endFrame<=start||bar.startFrame>=end)continue;
  const x=(bar.startFrame-start)/(end-start)*width;
  if(x>=0&&x-previousBar>=8){result.push({x,frame:bar.startFrame,bar:bar.bar,beat:1,strong:true});previousBar=x;}
  for(let i=1;i<bar.beats.length;i++){
   const beat=bar.beats[i]!,next=bar.beats[i+1]?.frame??bar.endFrame,prior=bar.beats[i-1]!.frame;
   if(beat.frame<start||beat.frame>=end||Math.min(beat.frame-prior,next-beat.frame)/(end-start)*width<minBeatPixels)continue;
   result.push({x:(beat.frame-start)/(end-start)*width,frame:beat.frame,bar:bar.bar,beat:beat.beat,strong:false});
  }
 }
 return result;
}
export function paintBeatGrid(ctx:CanvasRenderingContext2D,grid:MusicalGrid,start:number,end:number,width:number,height:number,left=0){
 const opacity=ctx.globalAlpha;
 ctx.save();
 for(const line of beatLines(grid,start,end,width)){
  ctx.globalAlpha=opacity*(line.strong?1:.55);ctx.lineWidth=line.strong?1.5:1;
  ctx.beginPath();ctx.moveTo(left+line.x,0);ctx.lineTo(left+line.x,height);ctx.stroke();
 }
 ctx.restore();
}
