import {createContext,memo,useContext,useMemo,useEffect,useLayoutEffect,useState,useSyncExternalStore,type ReactNode} from 'react';
import {Repeat2,X} from 'lucide-react';
import {noteActivity,useAudioPeaks} from './songPeaks';
import type {GridBar} from '@/data/grid';
import type {CanvasLayout,CanvasView} from '../../../../sdk/src/canvas';
import type {Arrangement} from '@/data/arrangement';
import {noteEnd,type LanePreviewState,type Note} from '@/data/notes';
import {songName} from '@/data/song';
import type {Domains} from '@/state/domains';
import type {Transport} from '@/transport/scheduler.js';
import {useSignals,type Signal} from './signals';
import {WaveformLoop,loopHint,type WaveformControl} from './WaveformLoop';
import {LoopSurface,visibleLoop} from '../transport/LoopSelection';
import './visuals.css';

function noteLane(model:Arrangement,id:string) {
  const direct=model.parts.lanes.find(l=>l.key===JSON.stringify(['bus',id]));
  return direct??model.parts.lanes.find(l=>l.sources.includes(JSON.stringify(['pattern',id])));
}

export function visualLanes(layout:CanvasLayout|undefined,model:Arrangement|undefined,all:string[]){
  const keys=new Set<string>();
  let overview=false;
  function visit(node:CanvasLayout){
    if(typeof node==='string'||!model)return;
    if('children' in node)node.children.forEach(visit);
    if(node.type==='Arrangement')overview=true;
    if(node.type==='PianoRoll'){
      const lane=noteLane(model,node.source);
      if(lane)keys.add(lane.key);
    }
  }
  if(layout)visit(layout);
  // Give explicitly requested piano rolls priority within the preview limit.
  if(overview&&model)for(const lane of model.parts.lanes)if(lane.noteData==='available')keys.add(lane.key);
  return [...new Set([...keys,...all])].slice(0,32);
}

type Inputs={
  model?:Arrangement;layout?:CanvasLayout;transport:Transport;base:string;
  notes:LanePreviewState;ready:boolean;domains:Domains;waveform:WaveformControl;
};
const Context=createContext<(Inputs & {
  signals:ReturnType<typeof useSignals>;start:number;end:number;stop:number;bar?:number;
})|null>(null);

export function VisualProvider(props:Inputs & {children:ReactNode;signals?:ReturnType<typeof useSignals>}){
  const {model,layout,base,ready,transport,children}=props;
  const {passage}=props.waveform;
  const rate=model?.sampleRate??48000;
  // A local loop keeps the original passage in view across all time plots.
  const start=Math.round((passage?.start??0)*rate);
  const end=Math.min(model?.durationFrames??0,passage?Math.round(passage.end*rate):Infinity);
  const grid=model?.grid;
  const bar=grid?.status==='ready'?grid.value.bars.find(b=>b.startFrame<=start&&b.endFrame>start):undefined;
  const stop=Math.min(end,bar?.endFrame??Infinity,start+rate*3);
  const hasNotes=useMemo(()=>!!visualLanes(layout,model,[]).length,[layout,model]);
  // Keep the scrubber complete and crop the roll locally, independently of
  // the saved zoom of the full Arrangement.
  const {canvasOverview}=props.domains;
  useEffect(()=>{
    if(!hasNotes)return;
    canvasOverview.set(true);
    return ()=>canvasOverview.set(false);
  },[canvasOverview,hasNotes]);
  const signals=useSignals(base,model,layout,start,stop,ready&&!props.signals);
  return <Context.Provider value={{...props,signals:props.signals??signals,start,end,stop,bar:bar&&bar.bar+1}}>{children}</Context.Provider>;
}

const length=(n:number)=>Number(n.toFixed(2))+' s';
function Frame({title,detail,busy,action,children}:{title:string;detail?:string;busy?:boolean;action?:ReactNode;children:ReactNode}){
  return <figure className="visual" aria-busy={busy}>
    <figcaption><strong title={title}>{title}</strong>{detail&&<span title={detail}>{detail}</span>}{action}</figcaption>
    {children}
  </figure>;
}

function Cursor({transport,from,to,rate}:{transport:Transport;from:number;to:number;rate:number}){
  const now=useSyncExternalStore(transport.subscribe,()=>transport.getSnapshot().position)*rate;
  return now>=from&&now<to?<i className="visual-cursor" style={{transform:'translateX('+(now-from)*100/(to-from)+'%)'}}/>:null;
}

// The editor owns the row. Only the interactive overlay needs the current
// score, which is briefly unavailable when a Canvas edit changes revision.
export function StepRuler({title,count,step}:{title:string;count:number;step:number}) {
  const input=useContext(Context);
  if(!input)return null;
  const {model,transport,waveform}=input;
  return <div className="step-ruler" aria-busy={!model}>
    {Array.from({length:count},(_,i)=><i key={i} aria-hidden="true"
      data-now={model&&i===Math.floor(step*count/16)||undefined}>{i+1}</i>)}
    {model?<BarLoop key={model.revision} title={title} count={count} model={model} transport={transport} control={waveform}/>
      :<span className="wave-hint" aria-hidden="true">{loopHint(waveform.selection)}</span>}
  </div>;
}

function BarLoop({model,transport,control,title,count}:{
  model:Arrangement;transport:Transport;control:WaveformControl;title:string;count:number;
}){
  const rate=model.sampleRate;
  const grid=model.grid?.status==='ready'?model.grid.value.bars:undefined;
  const current=useSyncExternalStore(transport.subscribe,()=>{
    const frame=transport.getSnapshot().position*rate;
    return grid?.find(b=>frame>=b.startFrame&&frame<b.endFrame)??null;
  });
  // Keep the bar under the pointer even if playback advances during the drag.
  const [held,hold]=useState<typeof current>();
  const bar=held===undefined?current:held;
  const from=bar?.startFrame??0,to=Math.min(bar?.endFrame??Infinity,model.durationFrames);
  const boundaries=Array.from({length:count+1},(_,i)=>from+Math.round(i*(to-from)/count));
  return <div onGotPointerCapture={()=>hold(current)} onLostPointerCapture={()=>hold(undefined)}>
    <WaveformLoop key={JSON.stringify([from,to])} control={control} title={title}
      from={from} to={to} rate={rate} boundaries={boundaries}/>
  </div>;
}

function sectionBars(bars:readonly GridBar[],start:number,end:number) {
  const first=bars.find(b=>b.endFrame>start);
  const last=bars.find(b=>b.endFrame>=end);
  if(!first||!last)return null;
  return first===last?String(first.bar+1):(first.bar+1)+'–'+(last.bar+1);
}

function SectionWaveform({model,transport,notes,end,bars}:{
  model:Arrangement;transport:Transport;notes:LanePreviewState;end:number;bars:readonly GridBar[];
}) {
  const seconds=end/model.sampleRate;
  const audio=useAudioPeaks(transport,seconds,true);
  const score=useMemo(()=>noteActivity(notes.views.filter(v=>
    v.projectPath===model.projectPath && v.revision===model.revision && v.generation===model.generation &&
    v.sampleRate===model.sampleRate && v.start===0 && v.end>=end
  ),seconds),[model,notes,seconds,end]);
  const peaks=audio.some(Boolean)?audio:score;
  const loop=useSyncExternalStore(transport.subscribe,()=>transport.getSnapshot().loop);
  const paths=useMemo(()=>{
    const lines=['',''];
    const top=Math.max(.001,...peaks);
    peaks.forEach((v,i)=>{
      const time=(i+.5)*seconds/peaks.length;
      const selected=!loop||(time>=loop.start&&time<loop.end);
      const h=Math.max(.7,48*v/top);
      lines[selected?1:0]+='M'+(i+.5)+' '+(50-h)+'v'+2*h;
    });
    return lines;
  },[peaks,loop,seconds]);
  return <svg className="section-waveform" viewBox={'0 0 '+peaks.length+' 100'} preserveAspectRatio="none"
    role="img" aria-label={peaks===audio?'Song waveform':'Song note activity'}>
    {bars.length<=128 && <path stroke="var(--line)" vectorEffect="non-scaling-stroke"
      d={bars.slice(1).map(bar=>'M'+bar.startFrame/end*peaks.length+' 0v100').join('')}/>}
    <path d={paths[0]} stroke="var(--dim)" opacity=".55"/>
    <path d={paths[1]} stroke="var(--signal)"/>
  </svg>;
}

function Sections({model,transport,ready,title,notes}:Inputs & {title:string}){
  if(!model)return <Frame title={title} busy><div className="visual-sections"/></Frame>;
  const {loop,duration}=transport.getSnapshot();
  const sections=model.spans.filter(s=>s.kind==='section'&&s.endFrame>s.startFrame);
  const rate=model.sampleRate;
  const end=sections.reduce((last,s)=>Math.max(last,s.endFrame),0)||model.durationFrames;
  const bars=model.grid?.status==='ready'?model.grid.value.bars.filter(b=>b.startFrame<end):[];
  const selected=loop&&sections.find(s=>Math.round(loop.start*rate)===s.startFrame&&Math.round(loop.end*rate)===s.endFrame);
  const exitLoop=()=>transport.setLoop(null);
  const whole=!loop||(loop.start===0&&Math.round(loop.end*rate)===end);
  return <Frame title={title} detail={bars.length?bars.length+(bars.length===1?' bar':' bars'):length(end/rate)}>
    {sections.length>0&&sections.length<=128?<div className="section-overview" onKeyDown={event=>{
      if(event.key==='Escape'&&loop&&ready&&!event.defaultPrevented){
        event.preventDefault();
        exitLoop();
      }
    }}>
      <LoopSurface className="visual-sections" transport={transport}
        revision={model.revision} from={0} to={end} rate={rate} disabled={!ready}>
        {sections.map(s=>{
          const start=s.startFrame/rate,stop=Math.min(duration,s.endFrame/rate);
          const label=songName(s.id);
          const range=sectionBars(bars,s.startFrame,s.endFrame);
          const chosen=selected===s;
          return <button type="button" key={s.ordinal} title={label+' · '+length(start)+' – '+length(stop)}
            aria-label={'Loop '+label+' at '+length(start)} disabled={!ready||stop<=start}
            style={{left:s.startFrame/end*100+'%',width:(s.endFrame-s.startFrame)/end*100+'%'}} aria-pressed={chosen}
            onClick={()=>{
              if(chosen)return exitLoop();
              transport.setLoop({start,end:stop});
              void transport.seek(start);
            }}><span>{label}</span>{range&&<small>{range}</small>}</button>;
        })}
        <SectionWaveform model={model} transport={transport} notes={notes} bars={bars} end={end}/>
        <Cursor transport={transport} from={0} to={end} rate={rate}/>
      </LoopSurface>
      <div className="section-info">
        <div role="status">{loop&&<Repeat2/>}{whole?'Whole song · '+length(end/rate):
          (selected?songName(selected.id):'Selection')+' · '+Number(loop.start.toFixed(2))+'–'+length(loop.end)}</div>
        {loop&&<button type="button" aria-keyshortcuts="Escape" disabled={!ready} onClick={exitLoop}>
          <X/>Exit loop<kbd aria-hidden="true">Esc</kbd>
        </button>}
      </div>
    </div>:<div className="visual-sections"><p>{sections.length?'Open Arrangement to see all sections':'No named sections'}</p></div>}
  </Frame>;
}

const NotePlot=memo(function NotePlot({notes,from,to}:{notes:Note[];from:number;to:number}){
  const low=Math.min(...notes.map(n=>n.midi)),high=Math.max(...notes.map(n=>n.midi));
  const rows=Math.max(9,high-low+3),step=120/rows;
  const offset=(high+low+rows)/2;
  const x=(t:number)=>Math.max(0,Math.min(1,(t-from)/(to-from)))*1000;
  return <svg viewBox="0 0 1000 120" preserveAspectRatio="none" role="img" aria-label={notes.length+' notes, MIDI '+low+' to '+high}>
    {notes.map(n=><rect key={JSON.stringify([n.sourceId,n.occurrenceId])} rx="2" x={x(n.onsetFrame)}
      width={Math.max(2,x(noteEnd(n))-x(n.onsetFrame)-1)} y={(offset-n.midi-.4)*step}
      height={Math.max(1.5,.8*step)} opacity={.55+n.velocity*.45}/>)}
  </svg>;
});

function Roll({id,title}:{id:string;title:string}){
  const {model,notes,transport,start,end,ready,waveform}=useContext(Context)!;
  const lane=model&&noteLane(model,id);
  const view=lane&&notes.views.find(v=>v.lane===lane.key&&v.revision===model.revision&&v.generation===model.generation);
  const list=useMemo(()=>{
    const pattern=lane?.key!==JSON.stringify(['bus',id]);
    return view?.notes.filter(n=>(!pattern||n.sourceId===id)&&n.onsetFrame<end&&noteEnd(n)>start);
  },[lane,view,id,start,end]);
  const pending=!model||!!lane&&!notes.errors[lane.key]&&(!view||view.start>start||view.end<end);
  const issue=!lane?'Check the source ID':notes.errors[lane.key]?'Notes unavailable':
    !list?.length?'No notes in this passage':list.length>2048?'Choose a shorter passage in Preview':null;
  return <Frame title={title} detail={songName(id)} busy={pending}>
    <div className="visual-plot roll-plot">
      {pending?null:issue?<p>{issue}</p>:<><NotePlot notes={list!} from={start} to={end}/>
        {ready&&model&&end>start&&<WaveformLoop key={JSON.stringify([model.revision,start,end])} control={waveform} title={title}
          from={start} to={end} rate={model.sampleRate}/>}
        <Cursor transport={transport} from={start} to={end} rate={model!.sampleRate}/></>}
    </div>
  </Frame>;
}

type Plot='Waveform'|'Spectrum'|'Envelope';
function maximum(data:Signal,type:Plot) {
  return type==='Envelope'?Math.max(...data.rms):Math.max(...data.max,-Math.min(...data.min));
}

export const SignalPlot=memo(function SignalPlot({data,type}:{data:Signal;type:Plot}){
  const peak=Math.max(1e-6,maximum(data,type));
  const y=(x:number)=>60-56*x/peak;
  const line=type==='Waveform'?data.max.map((x,i)=>'M'+(4*i+2)+' '+y(x)+'V'+y(data.min[i]!)).join(''):
    type==='Envelope'?'M0 120 '+data.rms.map((x,i)=>'L'+(4*i+2)+' '+(120-116*x/peak)).join('')+' L1024 120Z':
    data.spectrum.map((db,i)=>'M'+(16*i+8)+' 120V'+(-db*120/90)).join('');
  return <svg viewBox="0 0 1024 120" preserveAspectRatio="none" role="img"
    aria-label={type==='Spectrum'?'Peak spectrum from 20 Hz to 20 kHz':type==='Envelope'?'Stereo RMS amplitude':'Stereo sample peaks'}>
    <path d={line} className={'signal-'+type.toLowerCase()}/>
  </svg>;
});

export function Visual({view}:{view:CanvasView}){
  const input=useContext(Context)!;
  const title=view.title??(view.type==='PianoRoll'?'Notes':view.type);
  if(view.type==='Arrangement')return <Sections {...input} title={title}/>;
  if(view.type==='PianoRoll')return <Roll id={view.source} title={title}/>;
  const source=view.source??'master';
  const loop=input.waveform.passage;
  return <AudioPlot key={JSON.stringify([input.base,view.type,source,loop?.start,loop?.end])}
    title={title} source={source} type={view.type}/>;
}

function AudioPlot({type,source,title}:{type:Plot;source:string;title:string}){
  const {model,transport,signals,start,stop,bar,ready,waveform}=useContext(Context)!;
  const data=model&&signals?.get(source);
  // Keep the last shape in its own slot during a revision. The old reading
  // is never exposed as a current measurement or used to draw a playhead.
  const detail=model?songName(source)+' · '+(bar?'Bar '+bar:length(start/model.sampleRate)):undefined;
  const duration=model?length((stop-start)/model.sampleRate):'';
  const [last,setLast]=useState<{data:Signal;detail?:string;duration:string}>();
  useLayoutEffect(()=>{
    if(data!==undefined)setLast(typeof data==='string'?undefined:{data,detail,duration});
  },[data,detail,duration]);
  const pending=data===undefined;
  const shape=pending?last?.data:data;
  const spectrum=type==='Spectrum';
  const peak=data&&typeof data!=='string'?maximum(data,type):null;
  const level=peak===null?'':peak===0?'Silent':(20*Math.log10(peak)).toFixed(1)+' dBFS '+(type==='Envelope'?'RMS':'peak');
  const interactive=!spectrum&&ready&&model&&stop>start&&peak!==null;
  const selection=!spectrum&&model&&visibleLoop(waveform.selection,start,stop,model.sampleRate)?waveform.selection:undefined;
  const whole=!!(model&&selection&&Math.round(selection.start*model.sampleRate)===start
    &&Math.round(selection.end*model.sampleRate)===stop);
  const action=!spectrum&&<button type="button" className="wave-loop" disabled={!interactive}
    aria-label={'Loop '+title} aria-pressed={whole} title={whole?'Restore previous passage':'Loop the full plot in the mix'}
    onClick={()=>{
      if(!interactive)return;
      if(whole)waveform.restore();
      else waveform.select({start:start/model.sampleRate,end:stop/model.sampleRate});
    }}><Repeat2/>Loop</button>;
  return <Frame title={title} detail={detail??last?.detail} busy={pending} action={action}>
    <div className="visual-plot" aria-hidden={pending}>
      {typeof shape==='string'?<p>{shape}</p>:shape&&<SignalPlot type={type} data={shape}/>}
      {interactive&&<WaveformLoop key={model.revision} control={waveform} title={title}
        from={start} to={stop} rate={model.sampleRate}/>}
      {!spectrum&&model&&data&&typeof data!=='string'&&<Cursor transport={transport} from={start} to={stop} rate={model.sampleRate}/>}
    </div>
    <div className="visual-scale">{spectrum?<><span>20 Hz</span><span>200</span><span>2k</span><span>20 kHz</span></>:<>
      <span>0 s</span>
      {selection&&!whole?<button type="button" className="wave-restore" title="Restore previous passage"
        disabled={!interactive} aria-label={'Restore previous passage for '+title} onClick={waveform.restore}>
        {length(selection.end-selection.start)} loop ×</button>:<span>{level}</span>}
      <span>{duration||last?.duration}</span>
    </>}</div>
  </Frame>;
}
