import {Drum, Guitar, Layers, Music2, SlidersVertical, Vault} from 'lucide-react';
import type {CanvasLayout, CanvasSpec, Control} from '../../../sdk/src/canvas';
import {controls, elements, type Example} from './elements';

export {groups, elements, type Example} from './elements';

const {Pad, Decay, Steps, PianoRoll, Curve, Choice, Slider, Knob, MultiSelect, Knobs} = controls;
const dynamics = Object.fromEntries([7,3,5,2,6,3,5,4].map((level,i) => ['velocity'+(i+1),level]));
const eq = (id:string,label:string,title:string):Control => ({
  type:'Knob', id, label, title,
  axis:{key:id,low:'Cut',high:'Boost',unit:'dB',values:Array.from({length:25},(_,i) => i-12)},
});

export const samples:Example[] = [
  {
    id:'DrumsAndBass', name:'Drums & bass', group:'Sample layouts', icon:Drum,
    hint:'Two columns pair each sound with its plot. The hat pattern spans the full row underneath.',
    spec:{
      controls:[Pad.control,Decay.control,Steps.control], initial:{...Pad.initial,...Decay.initial,...Steps.initial},
      layout:{type:'Stack',children:[
        {type:'Row',children:[
          {type:'Stack',children:['bass',{type:'Spectrum',source:'bass',title:'Bass spectrum'}]},
          {type:'Stack',children:['kick',{type:'Waveform',source:'kick',title:'Kick waveform'}]},
        ]},
        'hats',
      ]},
    },
  },
  {
    id:'MelodyWriter', name:'Melody writer', group:'Sample layouts', icon:Music2,
    hint:'Draw pitches and accents side by side. The note view repeats your phrase across four bars.',
    spec:{
      controls:[PianoRoll.control,{...Curve.control,title:'Note velocity',keys:Object.keys(dynamics)}],
      initial:{...PianoRoll.initial,...dynamics},
      layout:{type:'Stack',children:[
        {type:'Row',children:['lead','swell']},
        {type:'PianoRoll',source:'lead',title:'Four-bar phrase'},
        {type:'Arrangement',title:'Loop a section'},
      ]},
    },
  },
  {
    id:'RoomPresets', name:'Room presets', group:'Sample layouts', icon:Vault,
    hint:'Start with a preset, then fine-tune its room size, reverb mix and filter cutoff independently.',
    spec:{
      controls:[Choice.control,Slider.control,Knob.control],initial:{room:1,mix:45,cutoff:1200},
      layout:{type:'Stack',children:[
        {type:'Row',children:[
          {type:'Button',label:'Close mic',patch:{room:0,mix:10,cutoff:4800}},
          {type:'Button',label:'Concert hall',patch:{room:1,mix:45,cutoff:1200}},
          {type:'Button',label:'Distant choir',patch:{room:2,mix:80,cutoff:640}},
        ]},
        {type:'Row',children:[{type:'Stack',children:['room','mix']},'tone']},
        {type:'Envelope',source:'room',title:'Reverb tail'},
      ]},
    },
  },
  {
    id:'LayerSwitcher', name:'Layer switcher', group:'Sample layouts', icon:Layers,
    hint:'Use a section loop to focus on one passage. Each button changes several layers together.',
    spec:{
      controls:[MultiSelect.control],initial:MultiSelect.initial,
      layout:{type:'Stack',children:[
        {type:'Arrangement',title:'Song sections'},
        {type:'Row',children:[
          'layers',
          {type:'Stack',children:[
            {type:'Text',text:'Choose a starting groove, then add or remove individual parts.'},
            {type:'Row',children:[
              {type:'Button',label:'Backbeat',patch:{kick:1,snare:1,hats:0,shaker:0}},
              {type:'Button',label:'Breakdown',patch:{kick:0,snare:0,hats:1,shaker:1}},
              {type:'Button',label:'Full kit',patch:{kick:1,snare:1,hats:1,shaker:1}},
            ]},
          ]},
        ]},
      ]},
    },
  },
  {
    id:'ThreeBandEQ', name:'Three-band EQ', group:'Sample layouts', icon:SlidersVertical,
    hint:'A full-width spectrum sits above three independent knobs. Boost or cut a band to see its range.',
    spec:{
      controls:[eq('low','Bass','Bass · 100 Hz'),eq('mid','Midrange','Midrange · 1 kHz'),eq('high','Treble','Treble · 8 kHz')],
      initial:{low:3,mid:-4,high:2},
      layout:{type:'Stack',children:[
        {type:'Spectrum',title:'Equalized mix'},
        {type:'Row',children:['low','mid','high']},
        {type:'Row',children:[
          {type:'Button',label:'Flat',patch:{low:0,mid:0,high:0}},
          {type:'Button',label:'Warm',patch:{low:5,mid:1,high:-6}},
          {type:'Button',label:'Bright',patch:{low:-3,mid:2,high:7}},
        ]},
      ]},
    },
  },
  {
    id:'TapeDelay', name:'Tape delay', group:'Sample layouts', icon:Guitar,
    hint:'With no explicit layout, Canvas gives the knobs a full row and fits the other controls below.',
    spec:{
      controls:[
        Knobs.control, controls.Panel.control,
        {type:'Choice',id:'time',title:'Echo spacing',label:'Time',key:'time',options:['1/8','1/4','3/8','1/2']},
        {type:'Slider',id:'flutter',title:'Tape flutter',label:'Flutter',
          axis:{key:'flutter',low:'Stable',high:'Wobbly',unit:'%',values:[0,10,20,30,40,50,60,70,80,90,100]}},
      ],
      initial:{...Knobs.initial,time:2,flutter:20},
    },
  },
];

export const examples = [...elements,...samples];

// Use different catalog entries for the editable and read-only piano rolls.
export function elementsIn(spec:CanvasSpec) {
  const ids = new Set<string>(spec.controls.map(c => c.type));
  function visit(node:CanvasLayout) {
    if (typeof node==='string') return;
    if ('children' in node) node.children.forEach(visit);
    ids.add('children' in node || node.type==='Text' || node.type==='Button' ? node.type : node.type+'View');
  }
  if (spec.layout) visit(spec.layout);
  return elements.filter(e => ids.has(e.id));
}
