import {createContext,memo,useContext,useMemo,useEffect,useLayoutEffect,useState,useSyncExternalStore,type ReactNode} from 'react';
import {Repeat2} from 'lucide-react';
import type {CanvasLayout,CanvasView} from '../../../../sdk/src/canvas';
import type {Arrangement} from '@/data/arrangement';
import {noteEnd,type LanePreviewState,type Note} from '@/data/notes';
import {songName} from '@/data/song';
import type {Domains} from '@/state/domains';
import type {Transport} from '@/transport/scheduler.js';
import {useSignals,type Signal} from './signals';
import {WaveformLoop,type WaveformControl} from './WaveformLoop';
import './visuals.css';

function noteLane(model:Arrangement,id:string) {
  const direct=model.parts.lanes.find(l=>l.key===JSON.stringify(['bus',id]));
  return direct??model.parts.lanes.find(l=>l.sources.includes(JSON.stringify(['pattern',id])));
}

export function visualLanes(layout:CanvasLayout|undefined,model:Arrangement|undefined,all:string[]){
  const keys=new Set<string>();
  function visit(node:CanvasLayout){
    if(typeof node==='string'||!model)return;
    if('children' in node)node.children.forEach(visit);
    if(node.type==='PianoRoll'){
      const lane=noteLane(model,node.source);
      if(lane)keys.add(lane.key);
    }
  }
  if(layout)visit(layout);
  return [...new Set([...keys,...all])].slice(0,32);
}

type Inputs={
  model?:Arrangement;layout?:CanvasLayout;transport:Transport;base:string;
  notes:LanePreviewState;ready:boolean;domains:Domains;waveform:WaveformControl;
};
const Context=createContext<(Inputs & {
  signals:ReturnType<typeof useSignals>;start:number;end:number;plotStart:number;stop:number;bar?:number;
})|null>(null);

export function VisualProvider(props:Inputs & {children:ReactNode;signals?:ReturnType<typeof useSignals>}){
  const {model,layout,base,ready,transport,children}=props;
  const {loop}=transport.getSnapshot();
  const rate=model?.sampleRate??48000;
  const start=Math.round((loop?.start??0)*rate);
  const end=Math.min(model?.durationFrames??0,loop?Math.round(loop.end*rate):Infinity);
  // The note roll follows playback. Audio plots share the original scope so
  // a waveform drag neither zooms the graph nor requests new native audio.
  const {passage}=props.waveform;
  const plotStart=Math.round((passage?.start??0)*rate);
  const grid=model?.grid;
  const bar=grid?.status==='ready'?grid.value.bars.find(b=>b.startFrame<=plotStart&&b.endFrame>plotStart):undefined;
  const stop=Math.min(model?.durationFrames??0,passage?Math.round(passage.end*rate):Infinity,
    bar?.endFrame??Infinity,plotStart+rate*3);
  const hasNotes=useMemo(()=>!!visualLanes(layout,model,[]).length,[layout,model]);
  // Keep the scrubber complete and crop the roll locally, independently of
  // the saved zoom of the full Arrangement.
  const {canvasOverview}=props.domains;
  useEffect(()=>{
    if(!hasNotes)return;
    canvasOverview.set(true);
    return ()=>canvasOverview.set(false);
  },[canvasOverview,hasNotes]);
  const signals=useSignals(base,model,layout,plotStart,stop,ready&&!props.signals);
  return <Context.Provider value={{...props,signals:props.signals??signals,start,end,plotStart,stop,bar:bar&&bar.bar+1}}>{children}</Context.Provider>;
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

function Sections({model,transport,ready,title}:Inputs & {title:string}){
  if(!model)return <Frame title={title} busy><div className="visual-sections"/></Frame>;
  const {loop,duration}=transport.getSnapshot();
  const sections=model.spans.filter(s=>s.kind==='section'&&s.endFrame>s.startFrame);
  const rate=model.sampleRate;
  const end=sections.reduce((last,s)=>Math.max(last,s.endFrame),0)||model.durationFrames;
  const bars=model.grid?.status==='ready'?model.grid.value.bars.filter(b=>b.startFrame<end).length:null;
  return <Frame title={title} detail={bars?bars+(bars===1?' bar':' bars'):length(end/rate)}>
    {sections.length>0&&sections.length<=128?<div className="visual-sections">
      {sections.map(s=>{
        const start=s.startFrame/rate,stop=Math.min(duration,s.endFrame/rate);
        const label=songName(s.id);
        const chosen=!!loop&&Math.round(loop.start*rate)===s.startFrame&&Math.round(loop.end*rate)===s.endFrame;
        return <button type="button" key={s.ordinal} title={label+' · '+length(start)+' – '+length(stop)}
          aria-label={'Loop '+label+' at '+length(start)} disabled={!ready||stop<=start}
          style={{flexGrow:s.endFrame-s.startFrame}} aria-pressed={chosen}
          onClick={()=>{
            transport.setLoop(chosen?{start:0,end:Math.min(duration,end/rate)}:{start,end:stop});
            if(!chosen)void transport.seek(start);
          }}><span>{label}</span></button>;
      })}
      <Cursor transport={transport} from={0} to={end} rate={rate}/>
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
  const {model,notes,transport,start,end}=useContext(Context)!;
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
  const {model,transport,signals,plotStart:start,stop,bar,ready,waveform}=useContext(Context)!;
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
  const interactive=type==='Waveform'&&ready&&model&&stop>start&&peak!==null;
  const selection=type==='Waveform'?waveform.selection:undefined;
  const whole=!!(model&&selection&&Math.round(selection.start*model.sampleRate)===start
    &&Math.round(selection.end*model.sampleRate)===stop);
  const action=type==='Waveform'&&<button type="button" className="wave-loop" disabled={!interactive}
    aria-label={'Loop '+title} aria-pressed={whole} title={whole?'Restore previous passage':'Loop the full waveform in the mix'}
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
