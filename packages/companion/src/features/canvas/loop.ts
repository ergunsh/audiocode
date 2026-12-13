import type {Span} from '@/data/arrangement';
import type {LoopRange} from '@/transport/scheduler.js';

export interface SongClock {
  revision:string;
  sampleRate:number;
  end:number;
  sections:readonly Span[];
}

export function followLoop(old:SongClock, next:SongClock, range:LoopRange):LoopRange|null {
  const start=Math.round(range.start*old.sampleRate);
  const end=Math.round(range.end*old.sampleRate);
  if(start===0 && end===Math.round(old.end*old.sampleRate))return {start:0,end:next.end};

  // Match repeated sections by occurrence. If the section disappeared, do
  // not keep looping unrelated material at its old wall-clock position.
  const index=old.sections.findIndex(s=>s.startFrame===start&&s.endFrame===end);
  if(index<0)return range.end<=next.end ? range : null;
  const id=old.sections[index]!.id;
  const occurrence=old.sections.slice(0,index).filter(s=>s.id===id).length;
  const section=next.sections.filter(s=>s.id===id)[occurrence];
  if(!section)return null;
  const from=section.startFrame/next.sampleRate;
  const to=Math.min(next.end,section.endFrame/next.sampleRate);
  return to>from?{start:from,end:to}:null;
}
