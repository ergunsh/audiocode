import {noteEnd,type NoteView} from '../data/notes';
import {musicContext,token} from './canvas';

export type RollView=Pick<NoteView,'start'|'end'|'notes'|'sampleRate'|'revision'>;
export interface NoteBox {readonly index:number;readonly x:number;readonly y:number;readonly width:number;readonly height:number}
export function pitchName(midi:number):string{return `${['C','C♯','D','D♯','E','F','F♯','G','G♯','A','A♯','B'][midi%12]}${Math.floor(midi/12)-1}`;}

export function noteGeometry(view:RollView,width:number,height:number,rows:readonly number[]):NoteBox[]{
  const positions=new Map(rows.map((midi,i)=>[midi,i]));
  const rowHeight=height/rows.length,span=view.end-view.start;
  const boxes:NoteBox[]=[];
  view.notes.forEach((note,index)=>{
    const row=positions.get(note.midi);
    if(row===undefined)return;
    const x=Math.max(0,note.onsetFrame-view.start)/span*width;
    const end=Math.min(span,noteEnd(note)-view.start)/span*width;
    const padding=rowHeight>=5?1:0;
    boxes.push({index,x,y:row*rowHeight+padding,width:Math.max(1,end-x),height:Math.max(1,rowHeight-2*padding)});
  });
  return boxes;
}

export function hitNote(boxes:readonly NoteBox[],x:number,y:number):number|null{
  for(let i=boxes.length-1;i>=0;i--){const b=boxes[i]!;if(x>=b.x&&x<=b.x+b.width&&y>=b.y&&y<=b.y+b.height)return b.index;}return null;
}

// A native view can contain 16,384 events. Cache the static layer and only
// repaint sounding notes when the set of active occurrences changes.
export function notePainter(canvas:HTMLCanvasElement,view:RollView,width:number,height:number){
  const scale=Math.min(devicePixelRatio||1,2);
  canvas.width=Math.min(8192,Math.ceil(width*scale));
  canvas.height=Math.ceil(height*scale);
  const ctx=musicContext(canvas);
  if(!ctx)return;
  ctx.setTransform(canvas.width/width,0,0,canvas.height/height,0,0);
  ctx.font="500 10px ACMono, 'IBM Plex Mono', monospace";
  ctx.textAlign='center';
  ctx.textBaseline='middle';
  const ink=token(canvas,'--ink'),paper=token(canvas,'--paper'),fill=token(canvas,'--note');
  return (boxes:readonly NoteBox[],selected?:number,active=false)=>{
    ctx.clearRect(0,0,width,height);
    for(const box of boxes){
      ctx.fillStyle=box.index===selected||active?ink:fill;
      ctx.beginPath();
      ctx.roundRect(box.x,box.y,box.width,box.height,Math.min(3,box.width/4));
      ctx.fill();
      if(box.height<10||box.width<23)continue;
      const name=pitchName(view.notes[box.index]!.midi);
      if(box.width<name.length*6+3)continue;
      ctx.fillStyle=paper;
      ctx.fillText(name,box.x+box.width/2,box.y+box.height/2);
    }
  };
}
