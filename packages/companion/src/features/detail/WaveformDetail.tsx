import {LoopSurface} from '../transport/LoopSelection';
import {useEffect,useRef,useState,useSyncExternalStore} from 'react';
import {Button} from '@/components/ui/button';
import type {Arrangement} from '@/data/arrangement';
import {noteViewport} from '@/data/notes';
import type {Waveform,WaveformView} from '@/data/waveforms';
import {paintWaveform,waveformCursor,waveformExtrema} from '@/music/waveforms';
import type {Domains} from '@/state/domains';
import type {Transport} from '@/transport/scheduler.js';
export function WaveformDetail({model,lane,domains,transport,retry}:{model:Arrangement;lane:string;domains:Domains;transport:Transport;retry:()=>void}){
 const state=useSyncExternalStore(domains.waveforms.subscribe,domains.waveforms.getSnapshot),preferences=useSyncExternalStore(domains.preferences.subscribe,domains.preferences.getSnapshot);
 const range=noteViewport(model,preferences.projects[model.projectPath]);
 const sourceKeys=model.parts.lanes.find(item=>item.key===lane)?.sources??[];
 if(!sourceKeys.some(key=>model.parts.nodes.some(node=>node.key===key&&['clip','graph'].includes(node.kind))))return null;
 const view=state.views.find(view=>view.projectPath===model.projectPath&&view.revision===model.revision&&view.generation===model.generation&&view.lane===lane&&view.start===range.start&&view.end===range.end);
 return <section className="waveform-detail" aria-label="Source waveforms"><div className="detail-toolbar"><div><strong>Source waveforms</strong><small>Authored signal before bus routing and listening mix · amplitude fitted per channel</small></div></div>
 {view?<ReadyWaveforms key={JSON.stringify([view.revision,view.generation,lane,view.start,view.end])} view={view} transport={transport}/>:state.errors[lane]?<div className="detail-message" role="alert"><p>{state.errors[lane]}</p><Button variant="outline" onClick={retry}>Retry waveforms</Button></div>:<p className="detail-message" role="status">Loading source waveforms…</p>}
 </section>;
}
function ReadyWaveforms({view,transport}:{view:WaveformView;transport:Transport}){
 const [page,setPage]=useState(0);
 return <><div className="note-pager"><span>{view.sources.length} audio {view.sources.length===1?'source':'sources'} · {(view.start/(view.sources[0]?.sampleRate??1)).toFixed(3)}–{(view.end/(view.sources[0]?.sampleRate??1)).toFixed(3)} s</span>{view.sources.length>4&&<><Button variant="ghost" disabled={page===0} onClick={()=>setPage(page-1)}>Previous waveforms</Button><Button variant="ghost" disabled={(page+1)*4>=view.sources.length} onClick={()=>setPage(page+1)}>Next waveforms</Button></>}</div>
 {view.sources.slice(page*4,(page+1)*4).map(wave=><SourceWaveform key={wave.identity} wave={wave} revision={view.revision} transport={transport}/>)}</>;
}
function SourceWaveform({wave,revision,transport}:{wave:Waveform;revision:string;transport:Transport}){
 const host=useRef<HTMLDivElement>(null),canvas=useRef<HTMLCanvasElement>(null),cursor=useRef<HTMLCanvasElement>(null),[width,setWidth]=useState(600);
 useEffect(()=>{const parent=host.current;if(!parent)return;const resize=()=>setWidth(Math.max(1,parent.clientWidth));resize();const observer=new ResizeObserver(resize);observer.observe(parent);return()=>observer.disconnect();},[]);
 useEffect(()=>{const draw=()=>{if(canvas.current)paintWaveform(canvas.current,wave,width);};draw();const media=matchMedia('(prefers-color-scheme: dark)');media.addEventListener('change',draw);return()=>media.removeEventListener('change',draw);},[wave,width]);
 useEffect(()=>{if(!cursor.current)return;const paint=waveformCursor(cursor.current,width);let frame=0;const tick=()=>{paint(transport.getSnapshot().revision===revision?(transport.currentTime()*wave.sampleRate-wave.start)/(wave.end-wave.start):null);frame=requestAnimationFrame(tick);};tick();return()=>cancelAnimationFrame(frame);},[wave,revision,transport,width]);
 const extrema=waveformExtrema(wave);
 return <figure className="source-waveform" data-waveform-identity={wave.identity}><figcaption><strong>{wave.sourceId}</strong><span>{extrema.map((extent,index)=>`${index===0?'L':'R'} ${extent.min.toFixed(4)} to ${extent.max.toFixed(4)}`).join(' · ')}</span></figcaption><LoopSurface transport={transport} revision={revision} rate={wave.sampleRate} from={wave.start} to={wave.end} className="waveform-canvas" ref={host} style={{height:128}}><canvas ref={canvas} aria-hidden="true" style={{width,height:128}}/><canvas ref={cursor} aria-hidden="true" className="waveform-cursor" style={{width,height:128}}/></LoopSurface>{extrema.every(extent=>extent.min===0&&extent.max===0)&&<p className="detail-message">Silence in this range.</p>}</figure>;
}
