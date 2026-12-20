import {noteEnd,type Note,type NoteView} from '../data/notes';
import {musicContext,token} from './canvas';

export type RollView=Pick<NoteView,'start'|'end'|'notes'|'sampleRate'|'revision'>;
export interface NoteBox {readonly index:number;readonly x:number;readonly y:number;readonly width:number;readonly height:number}
export function pitchName(midi:number):string{return `${['C','C♯','D','D♯','E','F','F♯','G','G♯','A','A♯','B'][midi%12]}${Math.floor(midi/12)-1}`;}

// Never remove note rows to make room for text. Prefer the selected key,
// sounding pitches and octave boundaries when labels would overlap.
export function pitchLabels(rows:readonly number[],height:number,used:readonly number[],selected?:number){
  if(!height||height>=rows.length*10)return undefined;
  const labels=new Set<number>(),indices:number[]=[];
  const spacing=10*rows.length/height;
  for(const midi of [selected,...used,...rows.filter(m=>m%12===0),...rows]){
    if(midi===undefined)continue;
    const index=rows.indexOf(midi);
    if(index<0||indices.some(i=>Math.abs(index-i)<spacing))continue;
    indices.push(index);
    labels.add(midi);
  }
  return labels;
}

// The miniature track and detail roll share exact, half-open frame bounds.
export function noteSpan(note:Note,view:RollView,width:number){
  const start=Math.max(view.start,note.onsetFrame),end=Math.min(view.end,noteEnd(note));
  if(end<=start)return null;
  const x=(start-view.start)/(view.end-view.start)*width;
  const right=(end-view.start)/(view.end-view.start)*width;
  return {start,end,x,width:Math.min(width-x,Math.max(1,right-x))};
}

export function noteGeometry(view:RollView,width:number,height:number,rows:readonly number[],maxHeight=Infinity):NoteBox[]{
  const positions=new Map(rows.map((midi,i)=>[midi,i]));
  const rowHeight=height/rows.length;
  const body=Math.min(maxHeight,Math.max(1,rowHeight>=5?rowHeight-2:rowHeight));
  const boxes:NoteBox[]=[];
  view.notes.forEach((note,index)=>{
    const row=positions.get(note.midi);
    if(row===undefined)return;
    const span=noteSpan(note,view,width);
    if(!span)return;
    boxes.push({index,x:span.x,y:row*rowHeight+(rowHeight-body)/2,width:span.width,height:body});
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
  ctx.textAlign='center';
  ctx.textBaseline='middle';
  const ink=token(canvas,'--ink'),paper=token(canvas,'--paper'),fill=token(canvas,'--note');
  return (boxes:readonly NoteBox[],selected?:number,active=false)=>{
    ctx.clearRect(0,0,width,height);
    ctx.font=`500 ${(boxes[0]?.height??0)<10?9:10}px ACMono, 'IBM Plex Mono', monospace`;
    for(const box of boxes){
      ctx.fillStyle=box.index===selected||active?ink:fill;
      ctx.beginPath();
      ctx.roundRect(box.x,box.y,box.width,box.height,Math.min(3,box.width/4));
      ctx.fill();
      if(box.height<8||box.width<23)continue;
      const name=pitchName(view.notes[box.index]!.midi);
      if(box.width<name.length*6+3)continue;
      ctx.fillStyle=paper;
      ctx.fillText(name,box.x+box.width/2,box.y+box.height/2);
    }
  };
}

// A clipped sustain has no new attack at the left edge of the window.
export function velocityPoints(view:RollView,boxes:readonly NoteBox[],width:number,height:number){
  const points:{index:number;x:number;y:number}[]=[];
  for(const {index,x} of boxes){
    const note=view.notes[index]!;
    if(note.onsetFrame<view.start)continue;
    // Keep the entire dot visible and clickable at either edge.
    points.push({index,x:Math.max(4,Math.min(width-4,x)),y:4+(1-note.velocity)*(height-8)});
  }
  return points;
}

export function hitVelocity(points:ReturnType<typeof velocityPoints>,x:number,y:number){
  let nearest:number|null=null,distance=36;
  for(const point of points){
    const d=(x-point.x)**2+(y-point.y)**2;
    if(d<=distance){nearest=point.index;distance=d;}
  }
  return nearest;
}

export function paintVelocity(canvas:HTMLCanvasElement,points:ReturnType<typeof velocityPoints>,width:number,height:number,highlight?:number){
  const scale=Math.min(devicePixelRatio||1,2);
  const w=Math.min(8192,Math.ceil(width*scale)),h=Math.ceil(height*scale);
  if(canvas.width!==w)canvas.width=w;
  if(canvas.height!==h)canvas.height=h;
  const ctx=musicContext(canvas);
  if(!ctx)return;
  ctx.setTransform(w/width,0,0,h/height,0,0);
  ctx.clearRect(0,0,width,height);
  const fill=token(canvas,'--note'),ink=token(canvas,'--ink'),paper=token(canvas,'--paper');
  // Draw stems first so stacked chord velocities remain distinguishable.
  ctx.fillStyle=fill;
  ctx.globalAlpha=.7;
  for(const {x,y} of points)ctx.fillRect(x-.75,y,1.5,height-y);
  ctx.globalAlpha=1;
  ctx.strokeStyle=paper;
  const dot=(x:number,y:number,r:number)=>{
    ctx.beginPath();
    ctx.arc(x,y,r,0,2*Math.PI);
    ctx.fill();
    ctx.stroke();
  };
  for(const {x,y} of points)dot(x,y,3);
  const point=highlight===undefined?undefined:points.find(p=>p.index===highlight);
  if(point){
    ctx.fillStyle=ink;
    ctx.fillRect(point.x-.75,point.y,1.5,height-point.y);
    dot(point.x,point.y,3.5);
  }
}
