import {ArrangementEndFrame,LoopSurface} from '../transport/LoopSelection';
import {projectNotes} from '@/data/notes';
import {useTimelinePan} from './useTimelinePan';
import {Tabs,TabsList,TabsTrigger,TabsContent} from '@/components/ui/tabs';
import {TimelineNavigation} from './TimelineNavigation';
import {WaveformDetail} from '../detail/WaveformDetail';
import {noteViewport} from '@/data/notes';
import {InteractiveRuler} from './InteractiveRuler';
import {NoteDetail} from '../detail/NoteDetail';
import {PartMix} from '@/features/mix/MixControls';
import {useChannelMeters} from '@/features/mix/ChannelMeter';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react';
import {ChevronDown, ChevronRight, Piano, Waves, CornerDownRight, Drum} from 'lucide-react';
import { Button } from '@/components/ui/button';
import type { Domains } from '@/state/domains';
import type { Transport } from '@/transport/scheduler.js';
import type { Arrangement, Coordinate, IdentityOrigin } from '@/data/arrangement';
import { rowLayout, rowBounds, arrangementGeometry, laneTone, laneActivityGeometry, hitRow, LABEL_WIDTH, paintArrangement, playheadPainter, ROW_HEIGHT, VIEW_HEIGHT, visibleRows } from '@/music/arrangement';

const originText=(origins:readonly IdentityOrigin[])=>origins.map(origin=>origin.kind==='derived'?`Derived from ${origin.authoredId}`:origin.kind==='authored'?'Authored ID':origin.kind==='generated'?'Generated ID':'Implicit ID').join(', ');
const bar=(value:Coordinate)=>String(Number((Number(value.numerator)/Number(value.denominator)+1).toFixed(3)));
const time=(frame:number,rate:number)=>{const seconds=Math.round(frame/rate);return `${Math.floor(seconds/60)}:${String(seconds%60).padStart(2,'0')}`;};
export interface SongParts {
  labels: ReadonlyMap<string,string>;
  select: (key:string)=>void;
  mixNotice?: React.ReactNode;
}
interface Props {domains:Domains;transport:Transport;retry:()=>void;song?:SongParts}
export function ArrangementView({domains,transport,retry,song}:Props) {
  const state=useSyncExternalStore(domains.arrangement.subscribe,domains.arrangement.getSnapshot);
  if(state.status!=='ready')return <section className="arrangement-empty" aria-label="Arrangement"><h2>Arrangement</h2><p aria-live="polite">{state.status==='loading'?'Loading authored regions…':state.status==='error'?state.message:'Choose a project to see its arrangement.'}</p>{state.status==='error'&&<Button variant="outline" onClick={retry}>Retry arrangement</Button>}</section>;
  return <ReadyArrangement key={JSON.stringify([state.value.projectPath,state.value.revision,state.value.generation])} model={state.value} song={song} domains={domains} transport={transport} retry={retry}/>;
}
function ReadyArrangement({model,domains,transport,retry,song}:Props & {model:Arrangement}) {
  const panel=useRef<HTMLElement>(null);
  useTimelinePan(panel,model,domains);
  const preferences=useSyncExternalStore(domains.preferences.subscribe,domains.preferences.getSnapshot);
  const waveformState=useSyncExternalStore(domains.waveforms.subscribe,domains.waveforms.getSnapshot);
  const previewState=useSyncExternalStore(domains.notePreviews.subscribe,domains.notePreviews.getSnapshot);
  const range=noteViewport(model,preferences.projects[model.projectPath]);
  const geometry=useMemo(()=>{try{return {rows:arrangementGeometry(model),error:null};}catch(error){return {rows:[],error:error instanceof Error?error.message:String(error)};}},[model]);
  const labels=song?.labels;
  const rows=useMemo(()=>{
    if(!labels)return geometry.rows;
    const order=new Map([...labels.keys()].map((key,i)=>[key,i]));
    return geometry.rows.map(row=>({...row,id:labels.get(row.lane.key)??row.id}))
      .sort((a,b)=>(order.get(a.lane.key)??Infinity)-(order.get(b.lane.key)??Infinity));
  },[geometry.rows,labels]);
  const saved=preferences.projects[model.projectPath]?.selection;
  const selected=rows.some(row=>row.lane.key===saved)?saved!:rows[0]?.lane.key??'';
  const [removedSelection,setRemovedSelection]=useState(()=>{if(!saved||saved===selected)return null;try{const identity=JSON.parse(saved);return Array.isArray(identity)&&typeof identity[1]==='string'?identity[1]:saved;}catch{return saved;}});
  useEffect(()=>{
    const current=domains.preferences.getSnapshot(),view=current.projects[model.projectPath];
    // The note loader defaults to model order, which can differ from song order.
    if(!view&&(!selected||selected===model.parts.lanes[0]?.key))return;
    if(view?.selection===selected&&view.start===range.start&&view.end===range.end)return;
    domains.setPreferences({projects:{...current.projects,[model.projectPath]:{selection:selected||null,...range}}});
  },[domains,model,selected,range.start,range.end]);
  const [sourcePage,setSourcePage]=useState(0);
  const [detailTab,setDetailTab]=useState('content');
  const [rollTools,setRollTools]=useState<HTMLDivElement|null>(null);
  const [detailOpen,setDetailOpen]=useState(!song),detailId=useId();
  const detailToggle=useRef<HTMLButtonElement>(null),detailBody=useRef<HTMLDivElement>(null);
  useEffect(()=>{
    const toggle=(event:KeyboardEvent)=>{
      if(event.key!=='Escape'||event.defaultPrevented||event.repeat)return;
      if(event.target instanceof Element&&event.target.closest('input,textarea,select,[contenteditable="true"],[role="dialog"],[role="menu"]'))return;
      event.preventDefault();setDetailOpen(open=>!open);
      if(document.activeElement?.closest('.part-detail'))detailToggle.current?.focus();
    };
    document.addEventListener('keydown',toggle);
    return()=>document.removeEventListener('keydown',toggle);
  },[]);
  const [scroll,setScroll]=useState(()=>Math.max(0,(rows.findIndex(row=>row.lane.key===selected)+1)*ROW_HEIGHT-VIEW_HEIGHT)),[width,setWidth]=useState(600);
  const [labelWidth,setLabelWidth]=useState(LABEL_WIDTH);
  const [rowHeight,setRowHeight]=useState(ROW_HEIGHT),rowHeightRef=useRef(ROW_HEIGHT);
  const [expanded,setExpanded]=useState<ReadonlySet<string>>(()=>new Set());
  const layout=useMemo(()=>rowLayout(rows.length,rowHeight,new Set(rows.flatMap((row,index)=>expanded.has(row.lane.key)?[index]:[]))),[rows,rowHeight,expanded]);
  const viewport=useRef<HTMLDivElement>(null),canvas=useRef<HTMLCanvasElement>(null),playhead=useRef<HTMLCanvasElement>(null);
  const [viewHeight,setViewHeight]=useState(VIEW_HEIGHT);
  const selectedRow=rows.find(row=>row.lane.key===selected);
  const visible=visibleRows(scroll,viewHeight,rows.length,rowHeight,layout);
  const previewKey=JSON.stringify(rows.slice(visible.first,visible.last).map(row=>row.lane.key));
  useChannelMeters(transport,viewport,model.revision,previewKey);
  useEffect(()=>{domains.previewLanes.set(JSON.parse(previewKey) as string[]);},[domains,previewKey]);
  useEffect(()=>()=>domains.previewLanes.set([]),[domains]);
  const waveforms=useMemo(()=>waveformState.views.filter(view=>view.projectPath===model.projectPath&&view.revision===model.revision&&view.generation===model.generation&&view.start===range.start&&view.end===range.end),[waveformState,model,range.start,range.end]);
  const previews=useMemo(()=>previewState.views.filter(view=>view.projectPath===model.projectPath&&view.revision===model.revision&&view.generation===model.generation).map(view=>projectNotes(view,range.start,range.end)),[previewState,model,range.start,range.end]);
  const select=(index:number,focus=false)=>{
    const row=rows[index];if(!row)return;song?.select(row.lane.key);setSourcePage(0);setRemovedSelection(null);
    domains.setPreferences({projects:{...preferences.projects,[model.projectPath]:{selection:row.lane.key,start:preferences.projects[model.projectPath]?.start??0,end:preferences.projects[model.projectPath]?.end??model.durationFrames}}});
    const parent=viewport.current;
    if(parent&&focus){
      const {top}=rowBounds(index,rowHeight,layout);
      if(top<parent.scrollTop)parent.scrollTop=top;
      else if(top+rowHeight>parent.scrollTop+viewHeight)parent.scrollTop=top+rowHeight-viewHeight;
      setScroll(parent.scrollTop);
    }
    if(focus)requestAnimationFrame(()=>viewport.current?.querySelector<HTMLButtonElement>(`button[data-lane-index="${index}"]`)?.focus());
  };
  function toggleLane(key:string){
    setExpanded(current=>{
      const next=new Set(current);
      if(next.has(key))next.delete(key);else next.add(key);
      return next;
    });
  }
  useLayoutEffect(()=>{if(viewport.current)viewport.current.scrollTop=scroll;},[rowHeight,viewHeight]);
  useEffect(()=>{
    const parent=viewport.current;
    if(!parent)return;
    let initialized=false;
    const resize=()=>{
      const available=parent.clientHeight||VIEW_HEIGHT;
      const style=getComputedStyle(parent);
      const minimum=Number.parseFloat(style.getPropertyValue('--lane-row-height'))||ROW_HEIGHT;
      const maximum=Number.parseFloat(style.getPropertyValue('--lane-max-height'))||minimum;
      const height=Math.max(minimum,Math.min(maximum,Math.floor(available/Math.max(1,rows.length))));
      setViewHeight(available);
      if(!initialized){
        setScroll(Math.max(0,(rows.findIndex(row=>row.lane.key===selected)+1)*height-available));
        initialized=true;
      }else {
        // Loading note or waveform detail changes the available height. Keep
        // a focused mixer control in view so virtualization cannot unmount it
        // mid-gesture. An ordinary scroll still belongs to the listener.
        const focused=parent.querySelector<HTMLElement>('.lane-label:focus-within');
        const ratio=height/rowHeightRef.current;
        if(focused){
          const top=focused.offsetTop*ratio;
          const bottom=top+Math.min(available,height);
          setScroll(Math.max(0,Math.min(top,Math.max(parent.scrollTop*ratio,bottom-available))));
        }else if(ratio!==1)setScroll(parent.scrollTop*ratio);
      }
      if(height!==rowHeightRef.current){rowHeightRef.current=height;setRowHeight(height);}
      const label=Number.parseFloat(style.getPropertyValue('--lane-label-width'))||LABEL_WIDTH;
      setLabelWidth(label);
      setWidth(Math.max(1,parent.clientWidth-label));
    };
    resize();
    const observer=new ResizeObserver(resize);
    observer.observe(parent);
    const pointer=matchMedia('(pointer: coarse)');
    pointer.addEventListener('change',resize);
    return()=>{observer.disconnect();pointer.removeEventListener('change',resize);};
  },[rows]);
  useEffect(()=>{
    const draw=()=>{if(canvas.current)paintArrangement(canvas.current,rows,model.durationFrames,width,scroll,selected,model.grid?.status==='ready'?model.grid.value:undefined,range,previews,waveforms,rowHeight,layout,viewHeight);};draw();
    const media=matchMedia('(prefers-color-scheme: dark)');media.addEventListener('change',draw);return()=>media.removeEventListener('change',draw);
  },[rows,model.durationFrames,model.grid,range.start,range.end,previews,waveforms,width,scroll,selected,rowHeight,layout,viewHeight]);
  useEffect(()=>{
    if(!playhead.current)return;const paint=playheadPainter(playhead.current,width,laneActivityGeometry(rows,previews,width,scroll,rowHeight,layout,viewHeight),viewHeight);let frame=0;
    const tick=()=>{
      const state=transport.getSnapshot();
      const position=state.revision===model.revision?transport.currentTime()*model.sampleRate:null;
      paint(position===null?null:(position-range.start)/(range.end-range.start),state.playing?position:null);
      frame=requestAnimationFrame(tick);
    };
    tick();
    return()=>cancelAnimationFrame(frame);
  },[transport,rows,previews,scroll,rowHeight,layout,model.revision,range.start,range.end,model.sampleRate,width,viewHeight]);
  if(geometry.error)return <section className="arrangement-empty" aria-label="Arrangement"><h2>Arrangement unavailable</h2><p>{geometry.error}</p></section>;
  if(!rows.length)return <section className="arrangement-empty" aria-label="Arrangement"><h2>No routed parts</h2><p>This revision has no visible routed sources.</p></section>;
  const nodes=new Map(model.parts.nodes.map(node=>[node.key,node]));
  const nodeIds=new Map(model.parts.nodes.map(node=>[node.key,node.id]));
  const describe=(key:string)=>{const node=nodes.get(key);return node?originText(node.origins):'';};
  const selectedOrigin=nodes.get(selected)?.rootOrigins?originText(nodes.get(selected)!.rootOrigins!):describe(selected);
  const selectedIndex=rows.findIndex(row=>row.lane.key===selected);
  const tabIndex=selectedIndex>=visible.first&&selectedIndex<visible.last?selectedIndex:Math.min(rows.length-1,hitRow(0,scroll,rows.length,rowHeight,layout)??0);
  const destinations=model.parts.edges.filter(edge=>edge.from===selected&&edge.role!=='detector').map(edge=>nodeIds.get(edge.to));
  const sections=model.spans.filter(span=>span.kind==='section');
  const songEnd=sections.reduce((end,section)=>Math.max(end,section.endFrame),0)||model.durationFrames;
  const returns=rows.filter(row=>row.lane.role==='return').length;
  const timeline={transport,revision:model.revision,from:range.start,to:range.end,rate:model.sampleRate};
  const visibleSections=sections.filter(section=>section.endFrame>range.start&&section.startFrame<range.end);
  return <ArrangementEndFrame value={Math.min(songEnd,model.durationFrames)}>
  <section ref={panel} className="arrangement-panel" aria-label="Arrangement">
    <div className="arrangement-title">
      <h2>Arrangement</h2>
      {song?.mixNotice}
      <small className="sr-only">Authored regions · {model.revision}</small>
      <span className="sr-only">{rows.length-returns} parts · {returns} returns</span>
      <TimelineNavigation model={model} lane={selected} domains={domains}/>
    </div>
    {removedSelection&&<div className="detail-message" role="status">Previously selected part {removedSelection} is no longer present in this revision. Showing {selectedRow?.id??'the available parts'}.</div>}
    <div className="timeline-head">
      <div className="lane-caption"><span>Parts</span><span>{rows.length}</span></div>
      <div className="timeline-head-content" style={{width,maxWidth:'100%'}}>
        <LoopSurface {...timeline} className="section-strip" aria-label="Authored sections">{visibleSections.slice(0,512).map(section=>{const left=Math.max(0,(section.startFrame-range.start)/(range.end-range.start)),right=Math.min(1,(section.endFrame-range.start)/(range.end-range.start));return <span key={section.ordinal} title={`${section.id} · Bars ${bar(section.startBars)}–${bar(section.endBars)}`} style={{left:`${left*100}%`,width:`${(right-left)*100}%`}}><strong>{section.id}</strong></span>;})}{!sections.length&&<span>Standalone source</span>}{visibleSections.length>512&&<span className="section-overflow">Zoom in for all section labels</span>}</LoopSurface>
        <div className="arrangement-ruler">{model.grid?.status==='ready'?<InteractiveRuler transport={transport} revision={model.revision} duration={model.durationFrames} grid={model.grid.value} start={range.start} end={range.end} rate={model.sampleRate} width={width}/>:<LoopSurface {...timeline} className="time-ruler">{[0,.25,.5,.75,1].map(fraction=><span key={fraction}>{time(range.start+(range.end-range.start)*fraction,model.sampleRate)}</span>)}</LoopSurface>}</div>
      </div>
    </div>
    {model.grid?.status==='error'&&<div className="detail-message" role="status">Musical grid unavailable: {model.grid.message} <Button variant="ghost" onClick={retry}>Retry musical grid</Button></div>}
    <div className="arrangement-viewport" ref={viewport} onScroll={event=>setScroll(event.currentTarget.scrollTop)}>
      <div className="arrangement-spacer" style={{height:Math.max(viewHeight,layout.offsets.at(-1)!)}}>
        <LoopSurface {...timeline} className="arrangement-graphics" style={{marginLeft:labelWidth,width,height:viewHeight}}>
          <canvas ref={canvas} data-note-preview-lanes={previews.length} data-waveform-sources={waveforms.reduce((sum,view)=>sum+view.sources.length,0)} data-note-previews={previews.reduce((count,view)=>count+view.notes.length,0)} aria-hidden="true" style={{width,height:viewHeight}} onClick={event=>{const index=hitRow(event.clientY-event.currentTarget.getBoundingClientRect().top,scroll,rows.length,rowHeight,layout);if(index!==null)select(index,true);}}/>
          <canvas ref={playhead} aria-hidden="true" className="arrangement-playhead" style={{width,height:viewHeight}}/>
        </LoopSurface>
        {rows.slice(visible.first,visible.last).map((row,local)=>{
          const index=visible.first+local,open=expanded.has(row.lane.key);
          const {top,height}=rowBounds(index,rowHeight,layout);
          const selectLane=()=>select(index);
          return <div key={row.lane.key} data-tone={laneTone(row)}
            className={`lane-label ${row.lane.role} ${selected===row.lane.key?'selected':''}`}
            style={{top,height,width:labelWidth,'--lane-center':rowHeight/2+'px',paddingBottom:height-rowHeight} as CSSProperties}
            onClick={event=>{
              if(event.target instanceof Element&&!event.target.closest('button,.lane-trim,.mix-buttons'))selectLane();
            }}>
            <Button className="lane-expand" variant="ghost" size="icon"
              aria-label={`${open?'Collapse':'Expand'} lane ${row.id}`} aria-expanded={open} onClick={()=>toggleLane(row.lane.key)}>
              {open?<ChevronDown/>:<ChevronRight/>}
            </Button>
            <button className="lane-select" data-lane-index={index} aria-label={`Select ${row.id}`}
              aria-pressed={selected===row.lane.key} tabIndex={index===tabIndex?0:-1} onClick={selectLane}
              onKeyDown={event=>{const next=event.key==='ArrowDown'?index+1:event.key==='ArrowUp'?index-1:event.key==='Home'?0:event.key==='End'?rows.length-1:null;if(next!==null){event.preventDefault();select(Math.max(0,Math.min(rows.length-1,next)),true);}}}>{row.lane.role==='return'?<CornerDownRight/>:laneTone(row)==='percussion'?<Drum/>:row.lane.noteData==='available'?<Piano/>:<Waves/>}<span><strong title={row.id}>{row.id}</strong><small className="sr-only" title={previewState.errors[row.lane.key]??waveformState.errors[row.lane.key]}>{previewState.errors[row.lane.key]?'Preview unavailable':waveformState.errors[row.lane.key]?'Waveform unavailable':row.lane.role==='return'?'Return':row.lane.noteData==='available'?'Notes':'Audio'} · {row.lane.sources.length} {row.lane.sources.length===1?'source':'sources'}</small></span></button>{nodes.get(row.lane.key)&&<PartMix compact selected={selected===row.lane.key} node={nodes.get(row.lane.key)!} label={row.id} domains={domains} transport={transport}/>}</div>;})}
      </div>
    </div>
    {selectedRow&&<Tabs value={detailTab} onValueChange={setDetailTab} className="part-detail">
      <div className="inspector-head"><div className="selected-name" data-tone={laneTone(selectedRow)}><i/><h3 title={selectedOrigin}>{selectedRow.id}</h3><small>{selectedRow.lane.role==='return'?'RETURN':selectedRow.lane.noteData==='available'?'MIDI':'AUDIO'}</small></div>
        <div className="inspector-actions">
          <div className="roll-tools" ref={setRollTools} hidden={!detailOpen||detailTab!=='content'}/>
          <TabsList hidden={!detailOpen} aria-label="Selected part view"><TabsTrigger value="content">{selectedRow.lane.noteData==='available'?'Notes':'Audio'}</TabsTrigger><TabsTrigger value="routing">Routing</TabsTrigger></TabsList><Button ref={detailToggle} variant="ghost" size="icon" aria-label={detailOpen?'Collapse detail panel':'Expand detail panel'} aria-expanded={detailOpen} aria-controls={detailId} onClick={()=>setDetailOpen(open=>!open)}>{detailOpen?<ChevronDown/>:<ChevronRight/>}</Button></div></div>
      <div id={detailId} ref={detailBody} hidden={!detailOpen} style={{width:labelWidth+width,maxWidth:'100%'}}>
      <TabsContent value="content" forceMount hidden={detailTab!=='content'} className="inspector-content">
        <NoteDetail model={model} lane={selected} domains={domains} transport={transport} retry={retry} navigation={false} toolsHost={rollTools}/>
        <WaveformDetail model={model} lane={selected} domains={domains} transport={transport} retry={retry}/>
      </TabsContent>
      <TabsContent value="routing" forceMount hidden={detailTab!=='routing'} className="routing-detail">
        <div className="route-chain"><div className="route-node selected-route"><small>{selectedRow.lane.role}</small><strong>{selectedRow.id}</strong></div>{destinations.map(destination=><div className="route-node" key={destination}><small>Feeds</small><strong>{destination}</strong></div>)}</div>
        <div className="part-sources"><p>{selectedOrigin}</p><p>{selectedRow.lane.noteData==='available'?'Authored note sources':'Audio source · note data unavailable'}</p><small>EXACT SOURCE IDS</small><p>{selectedRow.lane.sources.slice(sourcePage*16,(sourcePage+1)*16).map(source=><span className="source-identity" key={source}>{nodeIds.get(source)} <small>{describe(source)}</small>{nodes.get(source)?.rootId&&<small className="source-root">Root {nodes.get(source)!.rootId} · {originText(nodes.get(source)!.rootOrigins!)}</small>}</span>)}</p>{selectedRow.lane.sources.length>16&&<div><Button variant="ghost" disabled={sourcePage===0} onClick={()=>setSourcePage(sourcePage-1)}>Previous sources</Button><Button variant="ghost" disabled={(sourcePage+1)*16>=selectedRow.lane.sources.length} onClick={()=>setSourcePage(sourcePage+1)}>Next sources</Button></div>}</div>
      </TabsContent>
      </div>
    </Tabs>}

  </section>
  </ArrangementEndFrame>;
}
