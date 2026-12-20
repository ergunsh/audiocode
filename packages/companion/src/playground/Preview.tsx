import {useEffect, useMemo, useState, useSyncExternalStore} from 'react';
import type {useVariations} from '@/features/canvas/audition';
import {CanvasContent} from '@/features/canvas/Surface';
import {VisualProvider} from '@/features/canvas/Visuals';
import {SoloContext} from '@/features/canvas/Solo';
import {useWaveformLoop} from '@/features/canvas/WaveformLoop';
import {createDomains} from '@/state/domains';
import type {CanvasSpec, SoloTarget, Values} from '../../../sdk/src/canvas';
import {arrangementSong, labels, model, previewClock, sampleNotes, sampleSignals} from './fixtures';

export function Preview({spec,values,change,animate,history}:{
  spec:CanvasSpec;values:Values;change:(patch:Values)=>void;animate:boolean;history?:ReturnType<typeof useVariations>;
}) {
  const [domains] = useState(() => createDomains());
  const score = typeof spec.layout==='object' && spec.layout.type==='Arrangement' ? arrangementSong : model;
  const {transport,tick} = useMemo(() => previewClock(score),[score]);
  const [selected,select] = useState<readonly SoloTarget[]>([]);
  const loop = useSyncExternalStore(transport.subscribe, () => transport.getSnapshot().loop);
  const waveform = useWaveformLoop(transport,loop);
  const signals = useMemo(() => sampleSignals(spec.layout,values),[spec.layout,values]);
  const notes = useMemo(() => sampleNotes(values),[values]);
  const sequence = spec.controls.some(c => ['Curve','Steps','PianoRoll'].includes(c.type));
  const step = useSyncExternalStore(transport.subscribe, () =>
    animate && sequence ? Math.floor(transport.currentTime()*8)%16 : -1);
  useEffect(() => {
    if (!animate || (!sequence && !spec.layout)) return;
    void transport.play();
    let last = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      tick((now-last)/1000,transport.getSnapshot().duration);
      last = now;
    }, 1000/30);
    return () => {clearInterval(timer); transport.pause();};
  }, [animate,sequence,spec.layout,tick,transport]);

  const focused = !spec.layout && spec.controls.length===1 && spec.controls[0]?.type==='Choice';
  return <div className="canvas-page">
    <div className="ac"><div className="surface"><div className="slot">
      <div className="sheet" data-focused={focused || undefined}>
        <div className="composition">
          <SoloContext.Provider value={{labels,selected,choose:next => select(next==='full' ? [] : next)}}>
            <VisualProvider model={score} domains={domains} transport={transport} waveform={waveform}
              signals={signals} layout={spec.layout} notes={notes} ready base="">
              <CanvasContent edit={{controls:spec.controls,target:values,applied:values,change,failure:'',begin(){},end(){},...history,inlineHistory:true}}
                spec={spec} step={step}/>
            </VisualProvider>
          </SoloContext.Provider>
        </div>
      </div>
    </div></div></div>
  </div>;
}
