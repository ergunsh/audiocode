import {useMemo,useSyncExternalStore} from 'react';
import {Minus,Plus,ChevronLeft,ChevronRight} from 'lucide-react';
import {Button} from '@/components/ui/button';
import {noteViewport} from '@/data/notes';
import type {Arrangement} from '@/data/arrangement';
import type {Domains} from '@/state/domains';
export function TimelineNavigation({model,lane,domains}:{model:Arrangement;lane:string;domains:Domains}) {
  const preferences=useSyncExternalStore(domains.preferences.subscribe,domains.preferences.getSnapshot);
  const range=noteViewport(model,preferences.projects[model.projectPath]);
  const move=(start:number,end:number)=>{const viewport=noteViewport(model,{start,end});domains.setPreferences({projects:{...preferences.projects,[model.projectPath]:{selection:lane,...viewport}}});};
  const zoom=(factor:number)=>{const width=Math.min(model.durationFrames,Math.max(model.sampleRate,(range.end-range.start)*factor)),center=(range.start+range.end)/2;move(Math.round(center-width/2),Math.round(center+width/2));};
  // The rendered release can cross the next bar line after the last section.
  const scoreEnd=useMemo(()=>model.spans.reduce((end,span)=>span.kind==='section'?Math.max(end,span.endFrame):end,0),[model.spans]);
  const visibleEnd=Math.min(range.end,scoreEnd||model.durationFrames);
  const bars=model.grid?.status==='ready'&&range.start<visibleEnd?model.grid.value.bars.filter(bar=>bar.endFrame>range.start&&bar.startFrame<visibleEnd):[];
  const seconds=`${(range.start/model.sampleRate).toFixed(3)}–${(range.end/model.sampleRate).toFixed(3)} s`;
  const label=!bars.length?seconds:bars.length===1?`Bar ${bars[0]!.bar+1}`:`Bars ${bars[0]!.bar+1}–${bars.at(-1)!.bar+1}`;
  return <div className="detail-navigation">
    <Button variant="ghost" size="icon" aria-label="Zoom timeline out" disabled={range.end-range.start>=model.durationFrames} onClick={()=>zoom(2)}><Minus/></Button>
    <details className="viewport-options"><summary aria-label="Timeline view options">{label}</summary><div className="viewport-options-panel">
      <output aria-label="Shared timeline viewport">{seconds}</output>
      <div><Button variant="ghost" size="sm" aria-label="Earlier timeline" disabled={range.start===0} onClick={()=>move(range.start-(range.end-range.start),range.start)}><ChevronLeft/>Earlier</Button><Button variant="ghost" size="sm" aria-label="Later timeline" disabled={range.end>=model.durationFrames} onClick={()=>move(range.end,range.end+(range.end-range.start))}>Later<ChevronRight/></Button></div>
      <Button variant="ghost" size="sm" disabled={range.start===0&&range.end===model.durationFrames} onClick={()=>move(0,model.durationFrames)}>Fit project</Button>
      <Button variant="ghost" size="sm" disabled={range.start===0&&range.end===Math.min(model.durationFrames,model.sampleRate*30)} onClick={()=>move(0,Math.min(model.durationFrames,model.sampleRate*30))}>30-second view</Button>
    </div></details>
    <Button variant="ghost" size="icon" aria-label="Zoom timeline in" disabled={range.end-range.start<=model.sampleRate} onClick={()=>zoom(.5)}><Plus/></Button>
  </div>;
}
