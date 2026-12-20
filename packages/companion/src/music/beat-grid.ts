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
// Subdivide each native beat independently. A zoomed window may start
// inside a beat whose onset is outside the viewport.
export function subdivisionLines(grid:MusicalGrid,start:number,end:number,width:number){
 const lines:number[]=[];
 if(end<=start||width<=0)return lines;
 const scale=width/(end-start);
 for(const bar of grid.bars){
   if(bar.endFrame<=start||bar.startFrame>=end)continue;
   for(const [index,beat] of bar.beats.entries()){
     const next=bar.beats[index+1]?.frame??bar.endFrame;
     if(next<=start||beat.frame>=end)continue;
     const pixels=(next-beat.frame)*scale;
     const divisions=pixels>=64?4:pixels>=32?2:1;
     for(let step=1;step<divisions;step++){
       const x=(beat.frame-start)*scale+step*pixels/divisions;
       if(x>=0&&x<width)lines.push(x);
     }
   }
 }
 return lines;
}

export function paintBeatGrid(ctx:CanvasRenderingContext2D,grid:MusicalGrid,start:number,end:number,width:number,height:number,left=0){
 const opacity=ctx.globalAlpha;
 ctx.save();
 ctx.globalAlpha=opacity*.28;
 ctx.lineWidth=1;
 ctx.beginPath();
 for(const x of subdivisionLines(grid,start,end,width)){
   const column=Math.floor(left+x)+.5;
   ctx.moveTo(column,0);ctx.lineTo(column,height);
 }
 ctx.stroke();
 for(const line of beatLines(grid,start,end,width)){
  ctx.globalAlpha=opacity*(line.strong?1:.55);
  const column=Math.floor(left+line.x)+.5;
  ctx.beginPath();ctx.moveTo(column,0);ctx.lineTo(column,height);ctx.stroke();
 }
 ctx.restore();
}
