import type {ReactNode} from 'react';
import {ChevronsDownUp,LocateFixed,Maximize2,Minimize2,Minus,Plus} from 'lucide-react';
import {pitchName} from '@/music/notes';
import type {usePitchRange} from './usePitchRange';
import type {useScoreZoom} from './useScoreZoom';
import './piano-roll.css';

type Pitches=ReturnType<typeof usePitchRange>;

export function RollTools({pitches,expanded,expand,timeline,twoBars,children}:{
  pitches:Pitches; expanded:boolean; expand:(value:boolean)=>void;
  timeline:ReturnType<typeof useScoreZoom>; twoBars?:boolean; children?:ReactNode;
}){
  const {zoom,scale,maxZoom,follow}=timeline;
  function fit(){
    pitches.fit();
    scale(0);
    follow.current=true;
  }
  return <>
      {expanded && <>
        <button aria-label="Fold" aria-pressed={pitches.fold} title="Show only used keys" onClick={pitches.toggle}>
          <ChevronsDownUp/><span>Fold</span>
        </button>
        {children}
        <div className="score-zoom" role="group" aria-label="Timeline zoom" title="Zoom with ⌘ or Ctrl + scroll">
          <button aria-label="Zoom out" disabled={zoom<=1} onClick={()=>scale(.5)}><Minus/></button>
          <button aria-label={twoBars?'Fit both bars':'Fit timeline'} title="Fit timeline" onClick={()=>scale(0)}>{Math.round(zoom*100)}%</button>
          <button aria-label="Zoom in" disabled={zoom>=maxZoom} onClick={()=>scale(2)}><Plus/></button>
        </div>
      </>}
      <button aria-label="Show all notes" title="Show all notes" onClick={fit}><LocateFixed/></button>
      <button aria-label={expanded?'Collapse piano roll':'Expand piano roll'} aria-expanded={expanded}
        title={expanded?'Collapse piano roll':'Show all pitches and zoom controls'} onClick={()=>expand(!expanded)}>
        {expanded?<Minimize2/>:<Maximize2/>}
      </button>
  </>;
}

export function PitchKeyboard({pitches,selected,velocity,corner}:{
  pitches:Pitches; selected?:number; velocity?:boolean; corner:string;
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
                title={name+' · MIDI '+midi}>{name}</div>;
            })}
          </div>
          {velocity && <div className="score-range"><span>127</span><span>0</span></div>}
        </div>
  );
}
