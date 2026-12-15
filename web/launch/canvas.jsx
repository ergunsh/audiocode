import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Repeat2 } from 'lucide-react';
import { ControlView } from '@/features/canvas/Controls';
import '@/features/canvas/surface.css';
import { SignalPlot } from '@/features/canvas/Visuals';
import { WaveformLoop } from '@/features/canvas/WaveformLoop';
import { playGrid } from './grid.js';
import { balanceGain, sameSound, shape } from './sound.js';

const rate=48000;
const seconds=t=>Number(t.toFixed(2))+' s';
const editor=createRoot(document.querySelector('#editor'));
const scope=createRoot(document.querySelector('#scope'));

// Playback changes immediately. Only remeasure the plot once a drag settles.
// Keep the original bounds when auditioning a slice inside the waveform.
function useSignal(track,variant,sound,fetchAudio,from,to){
  const [measured,setMeasured]=useState();
  const original=!!track.balance||sameSound(sound,variant.values);
  useEffect(()=>{
    if(original)return;
    let cancelled=false,worker;
    async function measure(){
      try {
        const context=new OfflineAudioContext(2,to-from,rate);
        const part=track.bank?await playGrid(context,track,sound,fetchAudio):await fetchAudio(variant.part.src);
        if(cancelled)return;
        const source=context.createBufferSource();
        source.buffer=part;
        if(track.bank)source.connect(context.destination);
        else shape(context,source,track,sound,0,from/rate);
        source.start(0,from/rate);
        const buffer=await context.startRendering();
        if(cancelled)return;
        worker=new Worker(new URL('./analyze.js',import.meta.url),{type:'module'});
        worker.onmessage=({data})=>{
          worker.terminate();
          if(!cancelled)setMeasured({variant,sound,data});
        };
        worker.onerror=failed;
        const left=buffer.getChannelData(0),right=buffer.getChannelData(1);
        worker.postMessage({left,right,rate});
      } catch { failed(); }
    }
    function failed(){
      if(!cancelled)setMeasured({variant,sound,error:true});
    }
    const timer=setTimeout(measure,80);
    return ()=>{cancelled=true;clearTimeout(timer);worker?.terminate();};
  },[track,variant,sound,original,from,to,fetchAudio]);
  if(track.balance){
    const gain=balanceGain(track.balance[track.partIndex],sound,variant.values);
    return {data:Object.fromEntries(Object.entries(variant.signal).map(([key,bins])=>[key,bins.map(v=>v*gain)]))};
  }
  if(original)return {data:variant.signal};
  if(measured?.variant===variant && sameSound(sound,measured.sound))return measured;
  return {data:measured?.variant===variant && measured.data || variant.signal,pending:true};
}

function Scope({track,variant,sound,fetchAudio,control}){
  const [type,setType]=useState(track.panel.plots[0]);
  const {start,end}=track.passage??track.sections[track.focus];
  const from=Math.round(start*rate),to=Math.round(end*rate);
  const {data,pending,error}=useSignal(track,variant,sound,fetchAudio,from,to);
  const part=track.lanes[track.partIndex].label;
  const {selection}=control;
  const whole=!!selection && Math.round(selection.start*rate)===from && Math.round(selection.end*rate)===to;
  const spectrum=type==='Spectrum';
  const peak=!data?0:type==='Envelope'?Math.max(...data.rms):Math.max(...data.max,-Math.min(...data.min));
  return <figure className="visual" aria-busy={!!pending}>
    <figcaption>
      <div role="group" aria-label={part+' visualization'}>
        {track.panel.plots.map(plot=>
          <button key={plot} aria-pressed={plot===type} onClick={()=>setType(plot)}>{plot}</button>)}
      </div>
      <span>Bars {track.loopBars.join('–')}</span>
      <button className="wave-loop" aria-label={'Loop '+part+' waveform'} aria-pressed={whole}
        title={whole?'Restore previous passage':'Loop the full waveform in the mix'}
        onClick={()=>whole?control.restore():control.select({start,end})}><Repeat2/>Loop</button>
    </figcaption>
    <div className="visual-plot">
      {error?<p>Plot unavailable</p>:<SignalPlot data={data} type={type}/>}
      {!spectrum&&<>
        {type==='Waveform'&&<WaveformLoop control={control} title={part} from={from} to={to} rate={rate}/>}
        <i className="visual-cursor"/>
      </>}
    </div>
    <div className="visual-scale">
      {spectrum?<><span>20 Hz</span><span>200</span><span>2k</span><span>20 kHz</span></>:<>
        <span>0 s</span>
        {selection&&!whole?<button className="wave-restore" onClick={control.restore}
          aria-label="Restore previous passage">{seconds(selection.end-selection.start)} loop ×</button>
          :<span>{!pending&&!error&&(peak?(20*Math.log10(peak)).toFixed(1)+(type==='Envelope'?' dBFS RMS':' dBFS peak'):'Silent')}</span>}
        <span>{seconds(end-start)}</span>
      </>}
    </div>
  </figure>;
}

export function renderCanvas(props){
  const key=props.track.title;
  const {control,presets}=props.track.panel;
  editor.render(<div key={key} data-editor={control.type}>
    <ControlView control={control} initial={props.variant.values} values={props.sound} change={props.adjust} step={-1}/>
    {presets&&<div className="accents">
      {presets.map(({label,patch})=><button key={label} aria-pressed={sameSound(patch,props.sound)}
        onClick={()=>props.adjust(patch)}>{label}</button>)}
    </div>}
  </div>);
  scope.render(<Scope key={key} {...props}/>);
}
