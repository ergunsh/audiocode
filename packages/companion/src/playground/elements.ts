import {
  Activity, AudioLines, ChartColumn, ChartGantt, ChartSpline, CircleDot, CodeXml, Columns2,
  Crosshair, Grid2X2, ListChecks, MousePointerClick, Piano, Radio, Rows2,
  SlidersHorizontal, Type, Waves, type LucideIcon,
} from 'lucide-react';
import type {CanvasLayout, CanvasSpec, CanvasView, Control, Values} from '../../../sdk/src/canvas';

export const groups = ['Controls', 'Views', 'Layout & actions'] as const;
export type Example = {
  id: string;
  name: string;
  group: typeof groups[number] | "Sample layouts";
  icon: LucideIcon;
  hint: string;
  spec: CanvasSpec;
};

const percent = (key:string, low:string, high:string) => ({
  key, low, high, unit:'%', values:Array.from({length:21}, (_,i) => i*5),
});
const mix:Control = {
  type:'Slider', id:'mix', title:'Reverb mix', label:'Mix', axis:percent('mix','Dry','Wet'),
};
const tone:Control = {
  type:'Knob', id:'tone', title:'Filter cutoff', label:'Cutoff',
  axis:{key:'cutoff', low:'Dark', high:'Bright', unit:'Hz', values:[80,160,320,640,1200,2400,4800,9600]},
};
const presets:Control = {
  type:'Choice', id:'room', title:'Room size', label:'Room', key:'room', options:['Studio','Hall','Cathedral'],
};
const keys = Array.from({length:8}, (_,i) => 'step'+(i+1));
const sequence = (...values:number[]) => Object.fromEntries(keys.map((key,i) => [key,values[i]!]));

// Key the catalog by the public discriminants so adding a new SDK element requires a demo.
function control<T extends Control>(icon:LucideIcon,hint:string,control:T,initial:Values) {
  return {icon,hint,control,initial};
}
export const controls = {
  Pad: control(Crosshair, 'Drag the point to change two parameters at once.', {
    type:'Pad', id:'bass', kind:'bus', label:'Bass', title:'Bass shape',
    x:{key:'cutoff', low:'Dark', high:'Bright', unit:'Hz', values:[100,200,400,800,1600,3200,6400]},
    y:{key:'decay', low:'Short', high:'Long', unit:'ms', values:[40,80,120,160,200,240,280]},
  }, {cutoff:800,decay:200}),
  Decay: control(Waves, 'Drag the handle to shorten or extend the tail.', {
    type:'Decay', id:'kick', kind:'bus', label:'Kick', title:'Kick length',
    axis:{key:'length', low:'Tight', high:'Long', unit:'ms', values:[35,50,75,100,130,165,210,270,350]},
  }, {length:165}),
  Knob: control(CircleDot, 'Drag up or right to increase. Use arrow keys for one step.', tone, {cutoff:1200}),
  Knobs: control(SlidersHorizontal, 'Adjust a bank of two to six related dials.', {
    type:'Knobs', id:'delay', title:'Tape delay', label:'Delay', knobs:[
      {...percent('mix','Dry','Wet'),label:'Mix'}, {...percent('echo','Low','High'),label:'Feedback'},
      {...percent('drive','Clean','Hot'),label:'Drive'}, {...percent('width','Mono','Wide'),label:'Width'},
    ],
  }, {mix:35,echo:60,drive:20,width:80}),
  Steps: control(Grid2X2, 'Cycle each hit through off, closed and open, or try a preset.', {
    type:'Steps', id:'hats', key:'hats', title:'Hi-hat pattern', label:'Hats',
    presets:{Sparse:'0020000000200000',Offbeat:'0020002000200020',Rolling:'1021102110211121'},
  }, {hats:'1021102110211121'}),
  Curve: control(ChartSpline, 'Draw across the columns to set a level for each step.', {
    type:'Curve', id:'swell', title:'Filter movement', label:'Intensity', keys,
    levels:['0%','15%','30%','45%','60%','75%','90%','100%'],
  }, sequence(1,3,6,5,2,4,7,3)),
  PianoRoll: control(Piano, 'Paint a melody. Click a note again to turn it into a rest.', {
    type:'PianoRoll', id:'lead', title:'Lead melody', label:'Pitch', keys,
    levels:['Rest','A3','C4','D4','E4','G4','A4'],
  }, sequence(1,3,4,0,6,5,4,2)),
  Panel: control(CodeXml, 'Choose a mix preset or move the slider. Both edit the same value.', {
    type:'Panel', id:'presets', label:'Mix presets', title:'Mix presets', height:88, bind:{wet:'mix'},
    html:`<style>
      div { display:flex; gap:6px; margin:8px 0 }
      button { flex:1; padding:8px; border:1px solid var(--line); border-radius:8px; background:var(--soft); color:var(--ink) }
      button[aria-pressed=true] { border-color:var(--signal); color:var(--signal) }
    </style>
    <div><button value="0">Dry</button><button value="50">Half</button><button value="100">Wet</button></div>
    <output></output>
    <script>
      const buttons = document.querySelectorAll('button');
      for (const button of buttons) button.onclick = () => audiocode.set({wet:Number(button.value)});
      audiocode.watch(({wet}) => {
        for (const button of buttons) button.setAttribute('aria-pressed', Number(button.value) === wet);
        document.querySelector('output').value = wet + '% wet';
      });
    </script>`,
  }, {mix:35}),
  Slider: control(SlidersHorizontal, 'Slide through the exact values defined by the score.', mix, {mix:35}),
  Choice: control(Radio, 'Pick one option. The value is its zero-based index.', presets, {room:1}),
  MultiSelect: control(ListChecks, 'Toggle layers independently. Use the headphones to isolate a layer.', {
    type:'MultiSelect', id:'layers', title:'Percussion layers', label:'Layers',
    options:['Kick','Snare','Hats','Shaker'].map(label => ({
      label,key:label.toLowerCase(),solo:[{kind:'bus',id:label.toLowerCase()}],
    })),
  }, {kick:1,snare:1,hats:1,shaker:0}),
} satisfies Record<Control['type'], ReturnType<typeof control>>;

const views = {
  Waveform: [AudioLines, 'Drag to loop part of the waveform. Double-click to restore it.',
    {type:'Waveform',title:'Stereo peaks'}],
  Spectrum: [ChartColumn, 'Inspect peak levels across frequency bands from 20 Hz to 20 kHz.',
    {type:'Spectrum',title:'Frequency balance'}],
  Envelope: [Activity, 'Inspect how RMS amplitude changes over time.',
    {type:'Envelope',title:'Amplitude envelope'}],
  PianoRoll: [ChartGantt, 'Inspect the timing and pitch of notes from a source.',
    {type:'PianoRoll',title:'Recorded notes',source:'lead'}],
  Arrangement: [Columns2, 'Click a section or drag across the song to loop it. Click the same section again or press Esc to exit.',
    {type:'Arrangement',title:'Song sections'}],
} satisfies Record<CanvasView['type'], [LucideIcon, string, CanvasView]>;

type LayoutType = Exclude<CanvasLayout, string | CanvasView>['type'];
const layouts = {
  Row: [Columns2, 'Place siblings side by side. They wrap when space runs out.', {
    controls:[tone,mix], initial:{cutoff:640,mix:60},
    layout:{type:'Row',title:'Tone & space',children:['tone','mix']},
  }],
  Stack: [Rows2, 'Group elements vertically under an optional heading.', {
    controls:[presets,mix], initial:{room:0,mix:25},
    layout:{type:'Stack',title:'Ambience',children:['room','mix']},
  }],
  Text: [Type, 'Add a listening cue alongside a control.', {
    controls:[mix], initial:{mix:45}, layout:{type:'Stack',children:[
      {type:'Text',text:'Turn up the reverb until the snare starts to sound distant.'}, 'mix',
    ]},
  }],
  Button: [MousePointerClick, 'Apply a preset by writing a patch to declared values.', {
    controls:[mix], initial:{mix:15}, layout:{type:'Stack',children:[
      {type:'Row',children:[
        {type:'Button',label:'Close',patch:{mix:15}},
        {type:'Button',label:'Spacious',patch:{mix:55}},
        {type:'Button',label:'Washed out',patch:{mix:90}},
      ]}, 'mix',
    ]},
  }],
} satisfies Record<LayoutType, [LucideIcon, string, CanvasSpec]>;

export const elements:Example[] = [
  ...Object.entries(controls).map(([name,{icon,hint,control,initial}]) => ({
    id:name, group:groups[0], name, icon, hint, spec:{controls:control.type==='Panel' ? [control,mix] : [control],initial},
  })),
  // A standalone view is a layout fragment, not a complete auditionCanvas.
  ...Object.entries(views).map(([name,[icon,hint,layout]]) => ({
    id:name+'View', group:groups[1], name, icon, hint, spec:{controls:[],initial:{},layout},
  })),
  ...Object.entries(layouts).map(([name,[icon,hint,spec]]) => ({
    id:name, group:groups[2], name, icon, hint, spec,
  })),
];
