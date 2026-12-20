import {createContext,memo,useContext,useMemo,useEffect,useLayoutEffect,useState,useSyncExternalStore,type ReactNode} from 'react';
import {Repeat2,X} from 'lucide-react';
import type {GridBar} from '@/data/grid';
import type {CanvasLayout,CanvasView} from '../../../../sdk/src/canvas';
import type {Arrangement} from '@/data/arrangement';
import {noteEnd,type LanePreviewState,type Note} from '@/data/notes';
import {songName} from '@/data/song';
import type {Domains} from '@/state/domains';
import type {Transport} from '@/transport/scheduler.js';
import {useSignals,type Signal} from './signals';
import {Inspection,useInspection} from './Inspection';
import {WaveformLoop,loopHint,type WaveformControl} from './WaveformLoop';
import {LoopSurface,loopTime,visibleLoop} from '../transport/LoopSelection';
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
  // Keep the last timeline for layout during an edit. Only the current
  // model can supply readings, cursors and interactive loop surfaces.
  timeline?:Arrangement;
  model?:Arrangement;layout?:CanvasLayout;transport:Transport;base:string;
  notes:LanePreviewState;ready:boolean;domains:Domains;waveform:WaveformControl;
};
type Signals=ReturnType<typeof useSignals>;
const Context=createContext<(Inputs & {
  signals:Signals;focus:ReturnType<typeof useInspection>;
})|null>(null);

export function VisualProvider(props:Inputs & {children:ReactNode;signals?:(index:number)=>Signals}){
  const {model,layout,base,ready,transport,children}=props;
  const timeline=model??props.timeline;
  const focus=useInspection(timeline,props.waveform.loop,transport);
  const hasNotes=useMemo(()=>!!visualLanes(layout,model,[]).length,[layout,model]);
  // Keep the scrubber complete and crop the roll locally, independently of
  // the saved zoom of the full Arrangement.
  const {canvasOverview}=props.domains;
  useEffect(()=>{
    if(!hasNotes)return;
    canvasOverview.set(true);
    return ()=>canvasOverview.set(false);
  },[canvasOverview,hasNotes]);
  const live=useSignals(base,model,layout,focus.start,focus.end,ready&&!props.signals,focus.next);
  const signals=useMemo(()=>props.signals?props.signals(focus.index):live,[props.signals,focus.index,live]);
  return <Context.Provider value={{...props,timeline,signals,focus}}>{children}</Context.Provider>;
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

function barCount(count:number) {
  return count+(count===1?' bar':' bars');
}

// Keep the ruler in song time even across tempo changes and partial bars.
// Thin long grids before rendering and let the available space hide fine ticks.
function SectionRuler({bars,end}:{bars:readonly GridBar[];end:number}) {
  const stride=2**Math.max(0,Math.ceil(Math.log2(bars.length/64)));
  return <div className="section-ruler" aria-hidden="true">
    {bars.map((bar,i)=>{
      if(i%stride)return null;
      const stop=Math.min(end,bars[i+stride]?.startFrame??end);
      return <div key={bar.bar} style={{left:bar.startFrame/end*100+'%',width:(stop-bar.startFrame)/end*100+'%'}}>
        <span>{bar.bar+1}</span>
        {stride===1&&bar.beats?.slice(1).map(beat=>beat.frame<stop&&
          <i key={beat.beat} style={{left:(beat.frame-bar.startFrame)/(stop-bar.startFrame)*100+'%'}}/>)}
      </div>;
    })}
  </div>;
}

function Sections({timeline,model,transport,ready:enabled,title}:Inputs & {title:string}){
  if(!timeline)return <Frame title={title} busy><div className="visual-sections"><p>Loading sections…</p></div></Frame>;
  const ready=!!model&&enabled;
  const {loop,duration}=transport.getSnapshot();
  const sections=timeline.spans.filter(s=>s.kind==='section'&&s.endFrame>s.startFrame);
  const rate=timeline.sampleRate;
  const end=sections.reduce((last,s)=>Math.max(last,s.endFrame),0)||timeline.durationFrames;
  const bars=timeline.grid?.status==='ready'?timeline.grid.value.bars.filter(b=>b.startFrame<end):[];
  const selected=loop&&sections.find(s=>Math.round(loop.start*rate)===s.startFrame&&Math.round(loop.end*rate)===s.endFrame);
  const exitLoop=()=>transport.setLoop(null);
  const colors=new Map<string,number>();
  return <Frame title={title} busy={!model} detail={bars.length?barCount(bars.length):length(end/rate)}>
    {sections.length>0&&sections.length<=128?<div className="section-overview" onKeyDown={event=>{
      if(event.key==='Escape'&&loop&&ready&&!event.defaultPrevented){
        event.preventDefault();
        exitLoop();
      }
    }}>
      <LoopSurface className="visual-sections" transport={transport} data-grid={!!bars.length}
        revision={timeline.revision} from={0} to={end} rate={rate} disabled={!ready}>
        {sections.map(s=>{
          const start=s.startFrame/rate,stop=Math.min(duration,s.endFrame/rate);
          const label=songName(s.id);
          const first=bars.find(b=>b.startFrame===s.startFrame);
          const last=bars.find(b=>b.endFrame===s.endFrame);
          const count=first&&last?barCount(last.bar-first.bar+1):null;
          const chosen=selected===s;
          if(!colors.has(s.id))colors.set(s.id,colors.size%6);
          return <button type="button" key={s.ordinal} data-color={colors.get(s.id)}
            title={label+' · '+length(start)+' – '+length(s.endFrame/rate)}
            aria-label={'Loop '+label+' at '+length(start)} disabled={!ready||stop<=start}
            style={{left:s.startFrame/end*100+'%',width:(s.endFrame-s.startFrame)/end*100+'%'}} aria-pressed={chosen}
            onClick={()=>{
              if(chosen)return exitLoop();
              transport.setLoop({start,end:stop});
              void transport.seek(start);
            }}>
            <span>{label}</span>
            <small>{count??length(s.endFrame/rate-start)}</small>
          </button>;
        })}
        {!!bars.length&&<SectionRuler bars={bars} end={end}/>}
        {model&&<Cursor transport={transport} from={0} to={end} rate={rate}/>}
      </LoopSurface>
      <div className="section-info">
        <div role="status">{loop
          ? <><Repeat2/>Loop · {loop.start===0&&Math.round(loop.end*rate)>=end?'Whole song':loopTime(loop)}</>
          : 'Whole song · '+length(end/rate)}</div>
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
  return <svg viewBox="0 0 1000 120" preserveAspectRatio="none" role="img" aria-label={notes.length+(notes.length===1?' note':' notes')+', MIDI '+low+' to '+high}>
    {notes.map(n=><rect key={JSON.stringify([n.sourceId,n.occurrenceId])} rx="2" x={x(n.onsetFrame)}
      width={Math.max(2,x(noteEnd(n))-x(n.onsetFrame)-1)} y={(offset-n.midi-.4)*step}
      height={Math.max(1.5,.8*step)} opacity={.55+n.velocity*.45}/>)}
  </svg>;
});

function Roll({id,title}:{id:string;title:string}){
  const {model,timeline,notes,transport,focus,ready,waveform}=useContext(Context)!;
  const {start,end}=focus;
  const lane=model&&noteLane(model,id);
  const view=lane&&notes.views.find(v=>v.lane===lane.key&&v.revision===model.revision&&v.generation===model.generation);
  const list=useMemo(()=>{
    const pattern=lane?.key!==JSON.stringify(['bus',id]);
    return view?.notes.filter(n=>(!pattern||n.sourceId===id)&&n.onsetFrame<end&&noteEnd(n)>start);
  },[lane,view,id,start,end]);
  const pending=!model||!!lane&&!notes.errors[lane.key]&&(!view||view.start>start||view.end<end);
  const issue=!lane?'Check the source ID':notes.errors[lane.key]?'Notes unavailable':
    list&&list.length>2048?'Choose a shorter passage in Preview':null;
  const interactive=!!(model&&ready&&!pending&&!issue&&end>start);
  const {action,scale}=plotControls({timeline,transport,focus,waveform,title,interactive,
    level:list&&!issue?list.length+(list.length===1?' note':' notes'):''});
  return <Frame title={title} busy={pending} action={action}>
    <Inspection focus={focus} title={title} source={id}/>
    <div className="visual-plot roll-plot">
      {pending?null:issue?<p>{issue}</p>:<>
        {list?.length?<NotePlot notes={list} from={start} to={end}/>:<p>No notes in this bar</p>}
        {interactive&&model&&<WaveformLoop key={JSON.stringify([model.revision,start,end])} control={waveform} title={title}
          from={start} to={end} rate={model.sampleRate} hold={focus.hold}/>}
        <Cursor transport={transport} from={start} to={end} rate={model!.sampleRate}/></>}
    </div>
    {scale}
  </Frame>;
}

type Plot='Waveform'|'Spectrum'|'Envelope';
function maximum(data:Signal,type:Plot) {
  return type==='Envelope'?Math.max(...data.rms):Math.max(...data.max,-Math.min(...data.min));
}

export const SignalPlot=memo(function SignalPlot({data,type}:{data:Signal;type:Plot}){
  const peak=Math.max(1e-6,maximum(data,type));
  const width=type==='Spectrum'?1024:data.max.length*4;
  const y=(x:number)=>60-56*x/peak;
  const line=type==='Waveform'?data.max.map((x,i)=>'M'+(4*i+2)+' '+y(x)+'V'+y(data.min[i]!)).join(''):
    type==='Envelope'?'M0 120 '+data.rms.map((x,i)=>'L'+(4*i+2)+' '+(120-116*x/peak)).join('')+' L'+width+' 120Z':
    data.spectrum.map((db,i)=>'M'+(16*i+8)+' 120V'+(-db*120/90)).join('');
  return <svg viewBox={'0 0 '+width+' 120'} preserveAspectRatio="none" role="img"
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
  return <AudioPlot key={JSON.stringify([input.base,view.type,source])}
    title={title} source={source} type={view.type}/>;
}

function plotControls({timeline,transport,focus,waveform,title,interactive,level}:{
  timeline?:Arrangement;transport:Transport;focus:ReturnType<typeof useInspection>;
  waveform:WaveformControl;title:string;interactive:boolean;level:string;
}){
  const {start,end,bar}=focus;
  const rate=timeline?.sampleRate??48000;
  const {loop,selection,passage}=waveform;
  const whole=!!(timeline&&loop&&Math.round(loop.start*rate)===start&&Math.round(loop.end*rate)===end);
  const partial=!whole&&timeline&&visibleLoop(loop,start,end,rate,Math.round(waveform.songDuration*rate));
  const restore=selection&&passage;
  const exitLabel=restore?'Restore previous passage':'Exit loop';
  const exitText=restore?'Restore':'Exit loop';
  const exit=selection?waveform.restore:()=>transport.setLoop(null);
  const expandLabel=bar?'Full bar':'Full plot';
  const action=<button type="button" className="wave-loop" disabled={!interactive}
    aria-label={whole?exitLabel+' for '+title:partial?expandLabel+' for '+title:'Loop '+title}
    aria-pressed={whole} data-partial={!!partial}
    title={whole?exitLabel:'Loop this '+(bar?'bar':'range')+' in the mix'}
    onClick={()=>{
      if(!interactive)return;
      if(whole)exit();
      else waveform.select({start:start/rate,end:end/rate});
    }}><Repeat2/>{whole?exitText:partial?expandLabel:'Loop'}</button>;
  const scale=<div className="visual-scale">
    <span>{timeline&&length(start/rate)}</span>
    {loop&&partial?<div className="wave-status">
      Loop · {loopTime(loop)}
      <button type="button" className="wave-restore" title={exitLabel}
        disabled={!interactive} aria-label={exitLabel+' for '+title} onClick={exit}>
        <X/>{exitText}</button>
    </div>:<span>{level}</span>}
    <span>{timeline&&length(end/rate)}</span>
  </div>;
  return {action,scale};
}

function AudioPlot({type,source,title}:{type:Plot;source:string;title:string}){
  const {model,timeline,transport,signals,focus,ready,waveform}=useContext(Context)!;
  const {start,end,bar}=focus;
  const data=model&&signals?.get(source);
  // A refresh may keep the previous shape in place, but never show another
  // bar's sound while loading a newly inspected bar.
  const [last,setLast]=useState<{data:Signal;start:number;end:number}>();
  useLayoutEffect(()=>{
    if(data!==undefined)setLast(typeof data==='string'?undefined:{data,start,end});
  },[data,start,end]);
  const pending=data===undefined;
  const shape=pending&&(!model||last?.start===start&&last.end===end)?last?.data:data;
  const spectrum=type==='Spectrum';
  const peak=data&&typeof data!=='string'?maximum(data,type):null;
  const level=peak===null?'':peak===0?'Silent':(20*Math.log10(peak)).toFixed(1)+' dBFS '+(type==='Envelope'?'RMS':'peak');
  const interactive=!!(!spectrum&&ready&&model&&end>start&&peak!==null);
  const controls=!spectrum?plotControls({timeline,transport,focus,waveform,title,interactive,level}):null;
  const detail=spectrum&&model?songName(source)+' · '+(bar?'Bar '+(bar.bar+1):length(start/model.sampleRate)):undefined;
  return <Frame title={title} detail={detail} busy={pending} action={controls?.action}>
    {!spectrum&&<Inspection focus={focus} title={title} source={source}/>}
    <div className="visual-plot" aria-hidden={pending}>
      {!shape?<p>Loading {type.toLowerCase()}…</p>:typeof shape==='string'?<p>{shape}</p>:<SignalPlot type={type} data={shape}/>}
      {interactive&&model&&<WaveformLoop key={JSON.stringify([model.revision,start,end])} control={waveform} title={title}
        from={start} to={end} rate={model.sampleRate} hold={focus.hold}/>}
      {!spectrum&&model&&data&&typeof data!=='string'&&<Cursor transport={transport} from={start} to={end} rate={model.sampleRate}/>}
    </div>
    {controls?.scale??<div className="visual-scale"><span>20 Hz</span><span>200</span><span>2k</span><span>20 kHz</span></div>}
  </Frame>;
}
