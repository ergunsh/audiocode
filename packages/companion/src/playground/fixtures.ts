import type {Arrangement} from '@/data/arrangement';
import type {LanePreviewState} from '@/data/notes';
import {mixKey} from '@/data/mix';
import {store} from '@/state/store';
import type {Transport, TransportSnapshot} from '@/transport/scheduler.js';
import type {Signal} from '@/features/canvas/signals';
import {scopeSources,type PianoRollNote,type CanvasLayout,type Values} from '../../../sdk/src/canvas';

const series = (length:number, build:(i:number)=>number) => Array.from({length}, (_,i) => build(i));
const amplitude = series(256, i => {
  const pulse = [1,.23,.55,.31,.8,.25,.43,.28][Math.floor(i/32)]!;
  return pulse * Math.exp(-(i%32)/11) + .05 + .035*Math.cos(i*.75);
});
const signal:Signal = {
  max:amplitude.map((v,i) => v*(.73+.16*Math.sin(i*2.7))),
  min:amplitude.map((v,i) => -v*(.7+.19*Math.cos(i*1.6))),
  rms:amplitude.map(v => v*.42),
  spectrum:series(64,i => -16-.9*Math.abs(i-16)-9*Math.sin(i*.65)**2-7*Math.cos(i*3)**2),
};
// Illustrative plots for the sample layouts. Keep arbitrary JSON edits within
// the fixture ranges, independent of the native audio engine.
function parameter(values:Values,key:string,fallback:number,min:number,max:number) {
  const value = values[key];
  return typeof value==='number' ? Math.min(max,Math.max(min,value)) : fallback;
}

function sampleSignal(id:string,values:Values):Signal|string {
  if (id==='kick' || id==='room') {
    const tail = id==='kick' ? parameter(values,'length',165,35,350)/500 :
      .08+parameter(values,'room',1,0,2)*.24+parameter(values,'mix',45,0,100)/180;
    const span = id==='kick' ? 64 : 256;
    const level = series(256,i => .85*Math.exp(-4*(i%span)/(span*tail)));
    return {...signal,max:level,min:level.map(n => -n),rms:level.map(n => n*.6)};
  }
  if (id==='bass') {
    const cutoff = parameter(values,'cutoff',800,100,6400);
    const decay = parameter(values,'decay',200,40,280);
    return {...signal,spectrum:signal.spectrum.map((db,i) => {
      const hz = 20*1000**(i/64);
      return Math.max(-90,db-12*Math.log2(1+hz/cutoff)-(280-decay)/16);
    })};
  }
  if (id==='master' && 'mid' in values) {
    const spectrum = signal.spectrum.map((db,i) => {
      const band = (key:string,center:number) =>
        parameter(values,key,0,-12,12)*Math.exp(-(((i-center)/10)**2));
      return Math.min(0,db+band('low',15)+band('mid',36)+band('high',55));
    });
    return {...signal,spectrum};
  }
  return id==='master' || id==='lead' ? signal : 'Try master, lead, bass, kick or room for sample data';
}

export function sampleSignals(layout:CanvasLayout|undefined, values:Values) {
  const signals = new Map<string,Signal|string>();
  for (const id of scopeSources(layout)) signals.set(id,sampleSignal(id,values));
  // Give each bar distinct accents while retaining the selected sound and settings.
  return (index:number)=>{
    if(index===0)return signals;
    const result=new Map<string,Signal|string>();
    for(const [id,data] of signals){
      if(typeof data==='string'){result.set(id,data);continue;}
      const shape=(values:number[])=>values.map((_,i)=>{
        const offset=id==='room'?0:32*index;
        const accent=.72+.23*Math.cos(Math.floor(i/32)+index);
        const repeat=id==='room'?256/2**(index%4):256;
        return values[(i+offset)%repeat]!*accent;
      });
      result.set(id,{...data,min:shape(data.min),max:shape(data.max),rms:shape(data.rms)});
    }
    return result;
  };
}
export const labels = new Map(['Bass','Kick','Hats','Snare','Shaker'].map(label =>
  [mixKey({kind:'bus',id:label.toLowerCase()}),label]));

const sampleRate = 48000;
const barFrames = sampleRate*2;
const lane = mixKey({kind:'bus',id:'lead'});
const coordinate = (n:number,d=1) => ({numerator:String(n),denominator:String(d)});
const identity = {projectPath:'playground',revision:'sample',generation:1,sampleRate};
function song(boundaries:number[]):Arrangement {
  const bars = boundaries.at(-1)!;
  return {
    ...identity, projectHash:'sample', durationFrames:barFrames*bars, graphExtentFromPreparedPlan:false,
    parts:{nodes:[],edges:[],lanes:[{key:lane,role:'part',sources:[],noteData:'available'}]},
    spans:['intro','verse','chorus','outro'].map((id,ordinal) => ({
      id,ordinal,kind:'section',startFrame:boundaries[ordinal]!*barFrames,endFrame:boundaries[ordinal+1]!*barFrames,
      startBars:coordinate(boundaries[ordinal]!),endBars:coordinate(boundaries[ordinal+1]!),
    })),
    grid:{status:'ready',value:{bars:Array.from({length:bars},(_,bar) => ({
      bar,startFrame:bar*barFrames,endFrame:(bar+1)*barFrames,numerator:4,denominator:4,
      startBeats:coordinate(bar*4),endBeats:coordinate((bar+1)*4),
      beats:Array.from({length:4},(_,i) => ({
        beat:i+1,frame:(bar+i/4)*barFrames,quarterBeats:coordinate(bar*4+i),
      })),
    }))}},
  };
}
export const model = song([0,1,2,3,4]);
export const arrangementSong = song([0,2,6,10,12]);
const notes:LanePreviewState = {
  errors:{}, views:[{...identity,lane,start:0,end:model.durationFrames,unavailableSources:[],
    notes:[57,60,64,67,64,62,60,64,60,62,64,69,67,64,62,60,64,67,69,72,69,67,64,67,62,64,60,64,57,60,62,57]
      .map((midi,i) => ({
        sourceId:'lead',occurrenceId:String(i),instrumentId:'keys',midi,frequencyHz:440*2**((midi-69)/12),
        velocity:i%4===0 ? 1 : .65,onsetFrame:i*barFrames/8,gateEndFrame:(i+.8)*barFrames/8,sectionCutFrame:null,
        onsetBeats:coordinate(i,2),gateEndBeats:coordinate(5*i+4,10),onsetBars:coordinate(i,8),
      })),
  }],
};

export function sampleNotes(values:Values):LanePreviewState {
  if (!('step1' in values && 'velocity1' in values)) return notes;
  const view = notes.views[0]!;
  const phrase = view.notes.flatMap((note,i) => {
    const column = i%8+1;
    const midi = [0,57,60,62,64,67,69][parameter(values,'step'+column,0,0,6)];
    if (!midi) return [];
    const velocity = parameter(values,'velocity'+column,5,0,7)/7;
    return [{...note,midi,frequencyHz:440*2**((midi-69)/12),velocity}];
  });
  return {views:[{...view,notes:phrase}],errors:{}};
}

// Local clock only. The production loop selectors read the same transport interface.
export function previewClock(score:Arrangement) {
  const duration = score.durationFrames/score.sampleRate;
  const state = store<TransportSnapshot>({
    ...identity,duration,position:0,loop:null,playing:false,ready:true,buildStatus:'ready',
    mode:'interactive',requestedRevision:null,clientId:'sample',
    takeId:null,transportEpoch:0,status:{kind:'ready',label:'Preview',detail:''},
  });
  const update = (patch:Partial<TransportSnapshot>) => state.set({...state.getSnapshot(),...patch});
  const transport:Transport = {
    ...state,ready:Promise.resolve(),currentTime:() => state.getSnapshot().position,
    seek:async position => update({position}),
    setLoop:loop => update(loop ? {loop,position:loop.start} : {loop:null}),
    play:async () => update({playing:true}), pause:() => update({playing:false}),
    replay:async () => update({position:0,playing:true}),
    rebuild:async () => {},destroy:async () => {},
  };
  function tick(seconds:number,limit:number) {
    const {position,loop} = state.getSnapshot();
    const {start,end} = loop ?? {start:0,end:limit};
    update({position:start+(position-start+seconds)%(end-start)});
  }
  return {transport,tick};
}

// A two-bar 4/4 clip at 120 BPM. Starts and gates are in sixteenths.
export const events:PianoRollNote[] = [
  [0,3,66,106],[0,7,59,86],[0,7,62,62],[3,1,69,76],[4,2,71,98],[6,2,69,87],
  [8,3,66,101],[8,7,55,80],[8,7,59,60],[8,7,62,39],[11,1,64,69],[12,4,69,112],
  [16,2,71,104],[16,7,57,84],[16,7,62,60],[16,7,66,42],[18,2,73,93],[20,3,74,119],[23,1,73,74],
  [24,3,71,108],[24,7,57,88],[24,7,61,65],[24,7,64,44],[27,1,69,79],[28,4,66,96],
];
