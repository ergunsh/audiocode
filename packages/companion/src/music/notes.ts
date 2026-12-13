import type {MusicalGrid} from '../data/grid';
import {paintBeatGrid} from './beat-grid';
import {noteEnd,type NoteView} from '../data/notes';
import {musicContext,token} from './canvas';
export const NOTE_HEIGHT=122,KEY_WIDTH=42;
export interface NoteBox {readonly index:number;readonly x:number;readonly y:number;readonly width:number;readonly height:number}
export function pitchName(midi:number):string{return `${['C','C♯','D','D♯','E','F','F♯','G','G♯','A','A♯','B'][midi%12]}${Math.floor(midi/12)-1}`;}
export function noteGeometry(view:NoteView,width:number):{boxes:readonly NoteBox[];low:number;high:number;rowHeight:number}{
  let low=60,high=72;
  if(view.notes.length){low=Math.max(0,Math.min(...view.notes.map(note=>note.midi))-2);high=Math.min(127,Math.max(...view.notes.map(note=>note.midi))+2);}
  const rowHeight=NOTE_HEIGHT/(high-low+1),span=view.end-view.start,area=Math.max(1,width-KEY_WIDTH);
  return {low,high,rowHeight,boxes:view.notes.map((note,index)=>{
    const x=KEY_WIDTH+Math.max(0,note.onsetFrame-view.start)/span*area;
    const end=KEY_WIDTH+Math.min(span,noteEnd(note)-view.start)/span*area;
    return {index,x,y:(high-note.midi)*rowHeight+1,width:Math.max(1,end-x),height:Math.max(1,rowHeight-2)};
  })};
}
export function hitNote(boxes:readonly NoteBox[],x:number,y:number):number|null{
  for(let i=boxes.length-1;i>=0;i--){const b=boxes[i]!;if(x>=b.x&&x<=b.x+b.width&&y>=b.y&&y<=b.y+b.height)return b.index;}return null;
}
function context(canvas:HTMLCanvasElement,width:number){const scale=Math.min(devicePixelRatio||1,2);const pixelWidth=Math.min(4096,Math.ceil(width*scale)),pixelHeight=Math.ceil(NOTE_HEIGHT*scale);if(canvas.width!==pixelWidth)canvas.width=pixelWidth;if(canvas.height!==pixelHeight)canvas.height=pixelHeight;const ctx=musicContext(canvas);ctx?.setTransform(canvas.width/Math.max(1,width),0,0,scale,0,0);return ctx;}
export function paintNotes(canvas:HTMLCanvasElement,view:NoteView,width:number,selected:number,grid?:MusicalGrid){
  const ctx=context(canvas,width);if(!ctx)return;const geometry=noteGeometry(view,width);
  ctx.fillStyle=token(canvas,'--timeline');ctx.fillRect(0,0,width,NOTE_HEIGHT);ctx.strokeStyle=token(canvas,'--grid');ctx.lineWidth=1;
  if(grid)paintBeatGrid(ctx,grid,view.start,view.end,width-KEY_WIDTH,NOTE_HEIGHT,KEY_WIDTH);
  ctx.font="10px ACMono, 'IBM Plex Mono', monospace";
  const pitches=new Set(view.notes.map(note=>note.midi));
  let lastLabel=Number.POSITIVE_INFINITY;
  for(let pitch=geometry.low;pitch<=geometry.high;pitch++){
    const y=(geometry.high-pitch)*geometry.rowHeight;
    ctx.strokeStyle=token(canvas,'--grid');ctx.beginPath();ctx.moveTo(0,y);ctx.lineTo(width,y);ctx.stroke();
    if(geometry.rowHeight>=13||((pitches.has(pitch)||pitch%12===0)&&lastLabel-y>=11)){
      ctx.fillStyle=token(canvas,'--muted-foreground');
      ctx.fillText(pitchName(pitch),8,Math.min(NOTE_HEIGHT-2,Math.max(10,y+geometry.rowHeight/2+3)));
      lastLabel=y;
    }
  }
  const fill=token(canvas,'--music'),accent=token(canvas,'--primary');
  for(const box of geometry.boxes){ctx.fillStyle=box.index===selected?accent:fill;ctx.globalAlpha=.35+.6*view.notes[box.index]!.velocity;ctx.fillRect(box.x,box.y,box.width,box.height);}
  ctx.globalAlpha=1;
}
export function noteActivityPainter(canvas:HTMLCanvasElement,view:NoteView,width:number){
  const ctx=context(canvas,width),geometry=noteGeometry(view,width),color=token(canvas,'--primary');let last='';
  return(frame:number|null)=>{
    if(!ctx)return;const x=frame===null?-1:Math.round(KEY_WIDTH+(frame-view.start)/(view.end-view.start)*(width-KEY_WIDTH));
    const active=frame===null?[]:geometry.boxes.filter(box=>{const note=view.notes[box.index]!;return note.onsetFrame<=frame&&noteEnd(note)>frame;});
    const signature=`${x}:${active.map(box=>box.index).join(',')}`;if(signature===last)return;last=signature;
    ctx.clearRect(0,0,width,NOTE_HEIGHT);ctx.strokeStyle=color;ctx.fillStyle=color;ctx.globalAlpha=.35;
    for(const box of active)ctx.fillRect(box.x,box.y,box.width,box.height);ctx.globalAlpha=1;
    if(x>=KEY_WIDTH&&x<=width){ctx.beginPath();ctx.moveTo(x,0);ctx.lineTo(x,NOTE_HEIGHT);ctx.stroke();}
  };
}
