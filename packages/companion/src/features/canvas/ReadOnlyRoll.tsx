import {useLayoutEffect,useMemo,useRef,useState,type CSSProperties,type ReactNode} from 'react';
import {noteEnd} from '@/data/notes';
import type {MusicalGrid} from '@/data/grid';
import {beatLines} from '@/music/beat-grid';
import {hitNote,noteGeometry,notePainter,pitchName,type RollView} from '@/music/notes';
import type {Transport} from '@/transport/scheduler.js';
import {LoopSurface} from '../transport/LoopSelection';
import {PitchKeyboard,RollTools} from './RollTools';
import {usePitchRange} from './usePitchRange';
import {useScoreZoom} from './useScoreZoom';

function markers(grid:MusicalGrid|undefined,view:RollView,width:number){
  const {start,end,sampleRate}=view;
  if(!grid){
    const count=Math.max(1,Math.floor(width/85));
    return Array.from({length:count},(_,i)=>{
      const frame=start+(end-start)*i/count;
      return {frame,strong:true,label:Number((frame/sampleRate).toFixed(2))+' s'};
    });
  }
  let previous=-Infinity;
  return beatLines(grid,start,end,width,12).map(line=>{
    const visible=line.x-previous>=44&&width-line.x>=34;
    if(visible)previous=line.x;
    return {frame:line.frame,strong:line.strong,label:visible?(line.bar+1)+'.'+line.beat:''};
  });
}

// Render actual frame boundaries, including pickups, long notes, tempo changes
// and section cuts. Only an authored editing control has a writable value.
export function ReadOnlyRoll({view,grid,transport,title,heading,selected,inspect,overlay,disabled=false}:{
  view:RollView;grid?:MusicalGrid;transport:Transport;title:string;heading?:ReactNode;
  selected?:number;inspect?:(index:number)=>void;overlay?:ReactNode;disabled?:boolean;
}){
  const [expanded,expand]=useState(false);
  const pitches=usePitchRange(view.notes,expanded);
  const {rows}=pitches;
  const timeline=useScoreZoom(0);
  const {zoom,viewport,follow}=timeline;
  const {start,end,sampleRate,revision,notes}=view;
  const [size,resize]=useState({width:0,height:0});
  const {width,height}=size;
  const layer=useRef<HTMLCanvasElement>(null),activity=useRef<HTMLCanvasElement>(null);
  const cursor=useRef<HTMLDivElement>(null);
  const current=selected===undefined?undefined:notes[selected];
  const percent=(frame:number)=>(frame-start)/(end-start)*100+'%';
  const lines=useMemo(()=>markers(grid,view,width),[grid,view,width]);
  const boxes=useMemo(()=>noteGeometry(view,width,height,rows),[view,width,height,rows]);
  const names=useMemo(()=>[...new Set(notes.map(note=>note.midi))].sort((a,b)=>a-b),[notes]);
  const description=notes.length+(notes.length===1?' note':' notes')+', MIDI '+names[0]+' to '+names.at(-1)+', '+names.map(pitchName).join(', ');
  useLayoutEffect(()=>{
    const canvas=layer.current!;
    function measure(){
      const {width,height}=canvas.getBoundingClientRect();
      resize(old=>old.width===width&&old.height===height?old:{width,height});
    }
    measure();
    if(typeof ResizeObserver==='undefined')return;
    const observer=new ResizeObserver(measure);
    observer.observe(canvas);
    return ()=>observer.disconnect();
  },[]);
  useLayoutEffect(()=>{
    if(!width||!height)return;
    const scheme=matchMedia('(prefers-color-scheme: dark)');
    const host=viewport.current!,head=cursor.current!;
    let last='',playing=transport.getSnapshot().playing;
    let previousFrame:number|undefined;
    let paint:ReturnType<typeof notePainter>;
    function tick(){
      const state=transport.getSnapshot();
      const frame=state.position*sampleRate;
      const visible=state.revision===revision&&frame>=start&&frame<end;
      head.hidden=!visible;
      if(state.playing&&!playing)follow.current=true;
      playing=state.playing;
      if(visible){
        const x=(frame-start)/(end-start)*width;
        head.style.left=x+'px';
        if(follow.current&&frame!==previousFrame&&(x<host.scrollLeft||x>=host.scrollLeft+host.clientWidth)){
          host.scrollLeft=Math.floor(x/host.clientWidth)*host.clientWidth;
        }
        previousFrame=frame;
      }
      const sounding=visible&&playing?boxes.filter(({index})=>{
        const note=notes[index]!;
        return note.onsetFrame<=frame&&frame<noteEnd(note);
      }):[];
      const key=sounding.map(box=>box.index).join(',');
      if(last===key)return;
      last=key;
      paint?.(sounding,undefined,true);
    }
    function draw(){
      notePainter(layer.current!,view,width,height)?.(boxes,selected);
      paint=notePainter(activity.current!,view,width,height);
      last='redraw';
      tick();
    }
    draw();
    scheme.addEventListener('change',draw);
    const unsubscribe=transport.subscribe(tick);
    return ()=>{unsubscribe();scheme.removeEventListener('change',draw);};
  },[transport,revision,view,notes,boxes,width,height,start,end,sampleRate,selected,viewport,follow]);
  const loop={transport,revision,from:start,to:end,rate:sampleRate,disabled};
  const field=<>
    {rows.map(midi=><div key={midi} className="score-row" data-sharp={pitchName(midi).includes('♯')}
      data-selected={current?.midi===midi}/>)}
    {lines.map(line=><i key={line.frame} className="native-beat" data-strong={line.strong} style={{left:percent(line.frame)}}/>)}
    <canvas ref={layer} role="img" aria-label={description} onClick={event=>{
      if(disabled||!inspect)return;
      const rect=event.currentTarget.getBoundingClientRect();
      const index=hitNote(boxes,event.clientX-rect.left,event.clientY-rect.top);
      if(index!==null)inspect(index);
    }}/>
    <canvas ref={activity} className="note-activity" aria-hidden="true"/>
  </>;
  const labels=lines.filter(line=>line.label);
  if(!labels.length||labels[0]!.frame>start)labels.unshift({frame:start,label:'',strong:false});
  return <section className="module score-preview native-roll" data-expanded={expanded}
    aria-label={title} onKeyDown={pitches.keyDown}>
    <header className="module-heading">
      {heading??<h2>{title}</h2>}
      <RollTools pitches={pitches} expanded={expanded} expand={expand} timeline={timeline}/>
    </header>
    <div className="score-body" ref={pitches.body} style={{'--rows':rows.length} as CSSProperties}>
      <PitchKeyboard pitches={pitches} selected={current?.midi}
        corner={grid?'Bar':'Time'}/>
      <div className="score-window" ref={viewport} onTouchMove={()=>{follow.current=false;}}>
        <div className="score-track" style={{width:zoom*100+'%'}}>
          <LoopSurface {...loop} className="score-ruler">
            {labels.map(({frame,label,strong},index)=><button type="button" key={frame}
              data-strong={strong} aria-label={'Seek to '+(label||'start of view')} disabled={disabled}
              style={{left:percent(frame),width:percent(start+(labels[index+1]?.frame??end)-frame)}}
              onClick={event=>{
                const {left,width}=event.currentTarget.parentElement!.getBoundingClientRect();
                const target=event.detail&&width?start+(end-start)*Math.max(0,Math.min(1,(event.clientX-left)/width)):frame;
                const time=target/sampleRate;
                const {loop}=transport.getSnapshot();
                if(loop&&(time<loop.start||time>=loop.end))transport.setLoop(null);
                follow.current=true;
                void transport.seek(time);
              }}>{label}</button>)}
          </LoopSurface>
          {overlay?<div className="score-grid">{field}{overlay}</div>:
            <LoopSurface {...loop} className="score-grid piano-roll">{field}</LoopSurface>}
          <div className="score-playhead" hidden ref={cursor}/>
        </div>
      </div>
    </div>
  </section>;
}
