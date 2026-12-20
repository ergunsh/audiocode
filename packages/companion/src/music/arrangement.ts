import {paintBeatGrid} from './beat-grid';
import {musicContext,token} from './canvas';
import type {WaveformView} from '../data/waveforms';
import {paintWaveformBins,waveformEnvelope} from './waveforms';
import type {NoteView} from '../data/notes';
import {noteSpan} from './notes';
import type {MusicalGrid} from '../data/grid';
import type { Arrangement, PartLane } from '../data/arrangement';
export const ROW_HEIGHT=44, LABEL_WIDTH=240, VIEW_HEIGHT=352;
export interface Region {readonly start:number;readonly end:number}
export interface GeometryRow {readonly lane:PartLane;readonly id:string;readonly regions:readonly Region[]}
// Presentation hints from authored labels only; these colors never classify
// native instruments, alter routing, or replace exact source identities.
export function laneTone(row:GeometryRow):'music'|'percussion'|'texture'|'return' {
  if(row.lane.role==='return')return 'return';
  if(/(?:^|[-_])(kick|hats?|snare|brush(?:es)?|clap|shaker|drums?|percussion)(?:[-_]|$)/i.test(row.id))return 'percussion';
  if(/(?:^|[-_])(air|breath|noise|texture)(?:[-_]|$)/i.test(row.id))return 'texture';
  return 'music';
}
export function arrangementGeometry(model:Arrangement):readonly GeometryRow[] {
  const nodes=new Map(model.parts.nodes.map(n=>[n.key,n]));
  const sources=new Map<string,Region[]>();
  for(const span of model.spans){if(span.kind==='section')continue;const key=JSON.stringify([span.kind,span.id]);const list=sources.get(key)??[];list.push({start:span.startFrame,end:span.endFrame});sources.set(key,list);}
  if(model.graphExtentFromPreparedPlan)for(const node of model.parts.nodes)if(node.kind==='graph')sources.set(node.key,[{start:0,end:model.durationFrames}]);
  let references=0;
  return model.parts.lanes.map(lane=>{
    const all:Region[]=[];
    for(const source of lane.sources)for(const span of sources.get(source)??[]){if(++references>262144)throw Error('Arrangement geometry exceeds the 262144-region view limit.');all.push(span);}
    all.sort((a,b)=>a.start-b.start||a.end-b.end);
    const merged:Region[]=[];
    for(const span of all){const last=merged.at(-1);if(last&&span.start<=last.end)merged[merged.length-1]={start:last.start,end:Math.max(last.end,span.end)};else merged.push(span);}
    const node=nodes.get(lane.key)!;
    const id=node.kind==='graph'&&node.rootId&&node.rootOrigins?.some(origin=>origin.kind==='authored')?node.rootId:node.id;
    return {lane,id,regions:merged};
  });
}
export interface RowLayout {readonly offsets:readonly number[]}
export function rowLayout(count:number,height:number,expanded:ReadonlySet<number>):RowLayout {
 const offsets=[0];for(let index=0;index<count;index++)offsets.push(offsets[index]!+height*(expanded.has(index)?3:1));
 return {offsets};
}
export function rowBounds(index:number,height=ROW_HEIGHT,layout?:RowLayout){return {top:layout?.offsets[index]??index*height,height:layout?layout.offsets[index+1]!-layout.offsets[index]!:height};}
function rowAt(position:number,count:number,height:number,layout?:RowLayout):number {
 if(!layout)return Math.floor(position/height);
 let lo=0,hi=count;while(lo<hi){const mid=(lo+hi)>>>1;if(layout.offsets[mid+1]!<=position)lo=mid+1;else hi=mid;}return lo;
}
export function visibleRows(scroll:number,height:number,count:number,rowHeight=ROW_HEIGHT,layout?:RowLayout):{first:number;last:number} {
 return {first:Math.max(0,rowAt(scroll,count,rowHeight,layout)-1),last:Math.min(count,rowAt(Math.max(scroll,scroll+height-1e-7),count,rowHeight,layout)+2)};
}
export function hitRow(y:number,scroll:number,count:number,rowHeight=ROW_HEIGHT,layout?:RowLayout):number|null {
 if(y+scroll<0)return null;const index=rowAt(y+scroll,count,rowHeight,layout);return index>=0&&index<count?index:null;
}
function setup(canvas:HTMLCanvasElement,width:number,height:number):CanvasRenderingContext2D|null {
  const scale=Math.min(devicePixelRatio||1,2);
  const pixelWidth=Math.min(4096,Math.ceil(width*scale)),pixelHeight=Math.min(1024,Math.ceil(height*scale));if(canvas.width!==pixelWidth)canvas.width=pixelWidth;if(canvas.height!==pixelHeight)canvas.height=pixelHeight;
  const ctx=musicContext(canvas);ctx?.setTransform(canvas.width/Math.max(1,width),0,0,canvas.height/Math.max(1,height),0,0);return ctx;
}

export function paintArrangement(canvas:HTMLCanvasElement,rows:readonly GeometryRow[],duration:number,width:number,scroll:number,selected:string,grid?:MusicalGrid,range:Region={start:0,end:duration},previews:readonly NoteView[]=[],waveforms:readonly WaveformView[]=[],rowHeight=ROW_HEIGHT,layout?:RowLayout,viewHeight=VIEW_HEIGHT):void {
  const ctx=setup(canvas,width,viewHeight);if(!ctx)return;
  const colors={background:token(canvas,'--timeline'),grid:token(canvas,'--grid'),focus:token(canvas,'--primary')};
  const palette=Object.fromEntries(['music','percussion','texture','return'].map(tone=>[tone,{ink:token(canvas,`--${tone}`),fill:token(canvas,`--${tone}-fill`),selected:token(canvas,`--${tone}-selected`)}]));
  ctx.fillStyle=colors.background;ctx.fillRect(0,0,width,viewHeight);
  ctx.strokeStyle=colors.grid;ctx.lineWidth=1;
  const selectedIndex=rows.findIndex(row=>row.lane.key===selected);
  if(selectedIndex>=0){
    const bounds=rowBounds(selectedIndex,rowHeight,layout);
    ctx.fillStyle=palette[laneTone(rows[selectedIndex]!)]!.selected;
    ctx.globalAlpha=.35;
    ctx.fillRect(0,bounds.top-scroll,width,bounds.height);
    ctx.globalAlpha=1;
  }
  const visible=visibleRows(scroll,viewHeight,rows.length,rowHeight,layout);
  for(let index=visible.first;index<visible.last;index++){
    const bounds=rowBounds(index,rowHeight,layout),height=bounds.height;
    const row=rows[index]!,y=bounds.top-scroll,color=palette[laneTone(row)]!;
    const focused=index===selectedIndex;
    ctx.fillStyle=focused?color.selected:color.fill;
    ctx.strokeStyle=focused?colors.focus:colors.grid;
    for(const region of row.regions){
      const start=Math.max(0,(region.start-range.start)/(range.end-range.start)*width);
      const end=Math.min(width,(region.end-range.start)/(range.end-range.start)*width);
      if(end<=start)continue;
      // Preserve timing at the left edge, even for one-pixel events.
      const inset=Math.min(.5,(end-start)/4);
      ctx.beginPath();
      ctx.roundRect(start+inset,y+5.5,end-start-2*inset,height-11,5);
      ctx.fill();
      ctx.globalAlpha=focused ? .45 : 1;
      ctx.stroke();
      ctx.globalAlpha=1;
    }
  }
  // Translucent foreground blends into the actual fill beneath each line,
  // retaining lane hue instead of cutting opaque neutral stripes through it.
  ctx.save();ctx.strokeStyle=token(canvas,'--foreground');ctx.globalAlpha=.065;
  ctx.lineWidth=1;ctx.beginPath();
  for(let index=visible.first;index<visible.last;index++){
    const bounds=rowBounds(index,rowHeight,layout),y=bounds.top-scroll;
    ctx.moveTo(0,y+.5);ctx.lineTo(width,y+.5);
    if(index===rows.length-1){ctx.moveTo(0,y+bounds.height-.5);ctx.lineTo(width,y+bounds.height-.5);}
  }
  ctx.stroke();
  if(grid)paintBeatGrid(ctx,grid,range.start,range.end,width,viewHeight);
  ctx.restore();
  for(let index=visible.first;index<visible.last;index++){
    const bounds=rowBounds(index,rowHeight,layout),height=bounds.height;
    const row=rows[index]!,y=bounds.top-scroll,ink=index===selectedIndex?colors.focus:palette[laneTone(row)]!.ink;
    const wave=waveforms.find(view=>view.lane===row.lane.key);
    if(wave){ctx.fillStyle=ink;ctx.save();ctx.globalAlpha=.7;paintWaveformBins(ctx,waveformEnvelope(wave.sources),width,y+8,height-16,wave.sources[0]);ctx.restore();}
    const preview=previews.find(view=>view.lane===row.lane.key);
    if(!preview)continue;
    const strikes=singlePitchDrums(row,preview);
    if(row.lane.noteData==='available'&&!strikes){
      ctx.save();ctx.strokeStyle=token(canvas,'--foreground');ctx.lineWidth=1;
      for(const guide of lanePitchGuides(preview,height)){
        ctx.globalAlpha=guide.midi%12===0?.085:.035;
        ctx.beginPath();ctx.moveTo(0,y+guide.y+.5);ctx.lineTo(width,y+guide.y+.5);ctx.stroke();
      }
      ctx.restore();
    }
    ctx.fillStyle=ink;
    for(const note of laneBoxes(preview,width,height,strikes)){
      if(strikes){
        ctx.globalAlpha=.55;
        ctx.fillRect(note.x,y+note.y,note.width,note.height);
        ctx.globalAlpha=1;
        ctx.fillRect(note.x,y+height/2-9,Math.min(note.width,3),18);
      }else{
        ctx.beginPath();
        ctx.roundRect(note.x,y+note.y,note.width,note.height,Math.min(1.5,note.width/4));
        ctx.fill();
      }
    }
  }
}

interface LaneNote {readonly x:number;readonly y:number;readonly width:number;readonly start:number;readonly end:number}
export interface ActiveNoteBox extends LaneNote {readonly height:number}
export function playheadPainter(canvas:HTMLCanvasElement,width:number,notes:readonly ActiveNoteBox[]=[],viewHeight=VIEW_HEIGHT) {
  const ctx=setup(canvas,width,viewHeight);
  ctx?.clearRect(0,0,width,viewHeight);
  let previous=-1,previousActive='';
  return (fraction:number|null,frame:number|null=null)=>{
    if(!ctx)return;
    const x=fraction===null?-1:Math.round(fraction*width);
    const active=frame===null?[]:notes.filter(note=>note.start<=frame&&frame<note.end);
    const key=active.map(note=>note.x+','+note.y+','+note.width).join(';');
    if(x===previous&&key===previousActive)return;
    previous=x;previousActive=key;
    ctx.clearRect(0,0,width,viewHeight);
    ctx.fillStyle=token(canvas,'--foreground');
    for(const note of active)ctx.fillRect(note.x,note.y,note.width,note.height);
    if(x<0||x>width)return;
    ctx.strokeStyle=token(canvas,'--primary');ctx.lineWidth=1.5;
    ctx.beginPath();ctx.moveTo(x,0);ctx.lineTo(x,viewHeight);ctx.stroke();
  };
}

/** Same effective occurrences and section cuts as the selected piano roll. */
function lanePitchRange(view:NoteView){
 let low=60,high=72;
 if(view.notes.length){low=Math.min(...view.notes.map(note=>note.midi));high=Math.max(...view.notes.map(note=>note.midi));
  const padding=Math.max(0,Math.ceil((12-(high-low))/2));low=Math.max(0,low-padding);high=Math.min(127,high+padding);
 }
 return {low,high};
}
export function lanePitchGuides(view:NoteView,rowHeight=ROW_HEIGHT):readonly {midi:number;y:number}[]{
 const {low,high}=lanePitchRange(view),spacing=(rowHeight-26)/Math.max(1,high-low);
 const stride=Math.max(1,Math.ceil(5/spacing)),guides=[];
 for(let midi=low;midi<=high;midi++)if(midi%stride===0||midi%12===0)guides.push({midi,y:14+(high-midi)*spacing});
 return guides;
}
export function laneNoteGeometry(view:NoteView,width:number,rowHeight=ROW_HEIGHT):readonly LaneNote[]{
 const {low,high}=lanePitchRange(view);
 const spacing=(rowHeight-26)/Math.max(1,high-low);
 const notes:LaneNote[]=[];
 for(const note of view.notes){
   const span=noteSpan(note,view,width);
   if(span)notes.push({...span,y:14+(high-note.midi)*spacing});
 }
 return notes;
}

function singlePitchDrums(row:GeometryRow,view:NoteView){
 return laneTone(row)==='percussion'&&view.notes.every(note=>note.midi===view.notes[0]!.midi);
}

function laneBoxes(view:NoteView,width:number,rowHeight:number,strikes:boolean):ActiveNoteBox[]{
 const height=strikes?6:rowHeight>=80?4:2;
 return laneNoteGeometry(view,width,rowHeight).map(note=>({
   ...note,height,y:(strikes?rowHeight/2:note.y)-height/2,
 }));
}

export function laneActivityGeometry(rows:readonly GeometryRow[],previews:readonly NoteView[],width:number,scroll:number,rowHeight=ROW_HEIGHT,layout?:RowLayout,viewHeight=VIEW_HEIGHT):readonly ActiveNoteBox[]{
 const visible=visibleRows(scroll,viewHeight,rows.length,rowHeight,layout),result:ActiveNoteBox[]=[];
 for(let index=visible.first;index<visible.last;index++){
   const view=previews.find(view=>view.lane===rows[index]!.lane.key);if(!view)continue;
   const bounds=rowBounds(index,rowHeight,layout);
   for(const note of laneBoxes(view,width,bounds.height,singlePitchDrums(rows[index]!,view)))result.push({...note,y:note.y+bounds.top-scroll});
 }
 return result;
}
