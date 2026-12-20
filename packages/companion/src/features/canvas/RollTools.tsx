import type {ReactNode} from 'react';
import {ChevronsDownUp,LocateFixed,Maximize2,Minimize2,Minus,Plus} from 'lucide-react';
import {pitchName} from '@/music/notes';
import type {usePitchRange} from './usePitchRange';
import type {useScoreZoom} from './useScoreZoom';
import './piano-roll.css';

type Pitches=ReturnType<typeof usePitchRange>;

export function RollTools({pitches,expanded,expand,timeline,twoBars,children}:{
  pitches:Pitches; expanded:boolean; expand:(value:boolean)=>void;
  timeline?:ReturnType<typeof useScoreZoom>; twoBars?:boolean; children?:ReactNode;
}){
  function fit(){
    pitches.fit();
    if(timeline){
      timeline.scale(0);
      timeline.follow.current=true;
    }
  }
  return <>
      {(expanded||!timeline) && <>
        <button aria-label="Fold" aria-pressed={pitches.fold} title="Show only used keys" onClick={pitches.toggle}>
          <ChevronsDownUp/><span>Fold</span>
        </button>
        {children}
        {timeline&&<div className="score-zoom" role="group" aria-label="Timeline zoom" title="Zoom with ⌘ or Ctrl + scroll">
          <button aria-label="Zoom out" disabled={timeline.zoom<=1} onClick={()=>timeline.scale(.5)}><Minus/></button>
          <button aria-label={twoBars?'Fit both bars':'Fit timeline'} title="Fit timeline" onClick={()=>timeline.scale(0)}>{Math.round(timeline.zoom*100)}%</button>
          <button aria-label="Zoom in" disabled={timeline.zoom>=timeline.maxZoom} onClick={()=>timeline.scale(2)}><Plus/></button>
        </div>}
      </>}
      <button aria-label="Show all notes" title={timeline?'Show all notes':'Fit pitches in the current time range'} onClick={fit}><LocateFixed/></button>
      <button aria-label={expanded?'Collapse piano roll':'Expand piano roll'} aria-expanded={expanded}
        title={expanded?'Collapse piano roll':timeline?'Show all pitches and zoom controls':'Expand piano roll'} onClick={()=>expand(!expanded)}>
        {expanded?<Minimize2/>:<Maximize2/>}
      </button>
  </>;
}

export function PitchKeyboard({pitches,selected,velocity,corner,labelled}:{
  pitches:Pitches; selected?:number; velocity?:boolean; corner:string; labelled?:ReadonlySet<number>;
}){
  const {rows}=pitches;
  return (
        <div className="score-keys">
          <div className="score-corner">{corner}</div>
          <div className="score-keyboard" {...pitches.ruler} tabIndex={0} role="group"
            aria-label="Pitch range" aria-keyshortcuts="PageUp PageDown"
            title="Scroll for higher or lower pitches. Option/Alt + scroll to zoom. Double-click to reset.">
            {rows.map(midi=>{
              const name = pitchName(midi);
              return <div key={midi} className="score-key" data-sharp={name.includes('♯')}
                data-selected={selected===midi}
                title={name+' · MIDI '+midi}>{(!labelled||labelled.has(midi))&&<span>{name}</span>}</div>;
            })}
          </div>
          {velocity && <div className="score-range"><span>127</span><span>0</span></div>}
        </div>
  );
}
