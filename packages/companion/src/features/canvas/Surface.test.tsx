import {fireEvent, render,screen} from '@testing-library/react';
import {expect, test, vi} from 'vitest';
import {scopeSources,validSpec,validSnapshot,type CanvasSnapshot, type Control} from '../../../../sdk/src/canvas';
import type {DevState} from '@/data/contract';
import {useAudition} from './audition';
import {Surface} from './Surface';

const axis={key:'heat',low:'Cool',high:'Hot',values:[1,2,3],unit:'%'};
const controls:Control[]=[
  {id:'mood',label:'Mood',title:'Mood',type:'Choice',key:'feel',options:['Air','Ground','Fire']},
  {id:'textures',label:'Textures',title:'Textures',type:'MultiSelect',options:[{key:'hats',label:'Hats'},{key:'room',label:'Room'}]},
  {id:'temperature',label:'Heat',title:'Heat',type:'Slider',axis},
  {id:'melody',label:'Melody',title:'Melody',type:'PianoRoll',keys:['a','b'],levels:['Rest','Do','Re']},
  {id:'curve',label:'Energy',title:'Energy',type:'Curve',keys:['c','d'],levels:['p','f']},
  {id:'tone',label:'Tone',title:'Tone',type:'Knob',axis:{...axis,key:'tone'}},
];
const initial={feel:0,hats:1,room:0,heat:1,a:0,b:1,c:0,d:1,tone:1};
const variation={...initial,feel:2,room:1,b:2};
const preset={type:'Button',label:'Bright',patch:{tone:3,heat:3,feel:2,room:1}} as const;
const snapshot:CanvasSnapshot={controls,initial,values:initial,session:'session',sourceHash:'identity',kept:variation,
  layout:{type:'Stack',children:[
    {type:'Text',text:'Feel the rhythm'},preset,{type:'Row',children:['mood','textures','temperature']},
    'melody','curve','tone']},
  variations:[{number:1,values:variation,receipt:'55555555-0000-0000-0000-aaaaaaaaaaaa'}]};

function Editor(){
  const edit=useAudition('',{canvas:snapshot,generation:1,buildStatus:'ready'} as DevState,false);
  return <Surface edit={edit} snapshot={snapshot} step={0} held={false} blocked={false} memory={new Map()}/>;
}
const click=(name:RegExp|string)=>fireEvent.click(screen.getByRole('button',{name}));
const slider=(name:string)=>screen.getByRole('slider',{name});
const active=(name:RegExp|string)=>screen.getByRole('button',{name}).getAttribute('aria-pressed')==='true';

test('layout rejects duplicate, missing, unknown, executable and oversized nodes and unsupported patches',()=>{
  expect(validSnapshot(snapshot)).toBe(true);
  const names=controls.map(c=>c.id);
  const valid=(children:unknown[])=>validSpec({...snapshot,layout:{type:'Stack',children}});
  expect(valid(names)).toBe(true);
  for(const node of ['mood','bogus',{...preset,html:'no'}, {...preset,patch:{hats:2}},{...preset,patch:{heat:7}},
    {...preset,patch:{newField:2}},{type:'RawHtml'}, {type:'Row',children:[]}]){
    expect(valid([...names,node])).toBe(false);
  }
  expect(valid(names.slice(1))).toBe(false);
  let group:unknown='mood';
  for(let i=0;i<8;i++)group={type:'Row',children:[group]};
  expect(valid([group,...names.slice(1)])).toBe(false);
  expect(validSnapshot({...snapshot,variations:[{number:1,values:{...initial,b:4},receipt:snapshot.variations![0]!.receipt}]})).toBe(false);
});

test('one custom action edits several groups together and previewing, copying and undo stay independent',()=>{
  vi.stubGlobal('fetch',vi.fn(async()=>({ok:false})));
  try {
    render(<Editor/>);
    expect(screen.getAllByRole('heading')).toHaveLength(6);
    expect(screen.getByText('Feel the rhythm')).toBeVisible();
    click('Bright');
    expect(active(/Fire/)).toBe(true);
    expect(active('Hats')&&active('Room')).toBe(true);
    expect(slider('Tone')).toHaveAttribute('aria-valuetext',expect.stringContaining('3%'));
    expect(slider('Heat')).toHaveValue('2');
    click('Undo');
    expect(active(/Air/)).toBe(true);
    expect(active('Room')).toBe(false);
    click('Redo');
    click('Compare Mood');
    expect(active(/Air/)).toBe(true);
    expect(active('Room')).toBe(true);
    click('Current');
    expect(active(/Fire/)).toBe(true);
    click('Variation 1');
    expect(slider('Melody 2')).toHaveValue('2');
    click('Current');
    expect(slider('Melody 2')).toHaveValue('1');
    fireEvent.change(screen.getByRole('combobox',{name:'Copy Melody from'}),{target:{value:'1'}});
    expect(slider('Melody 2')).toHaveValue('2');
    expect(slider('Heat')).toHaveValue('2');
    click('Room');
    expect(active('Room')).toBe(false);
    expect(active('Hats')).toBe(true);
    fireEvent.change(slider('Energy 1'),{target:{value:'1'}});
    expect(slider('Energy 1')).toHaveAttribute('aria-valuetext','f');
    expect(screen.getByRole('button',{name:'Save variation'})).toBeDisabled();
  } finally {vi.unstubAllGlobals();}
});


test('Canvas visuals are opt-in, data only, and bounded independently of controls',()=>{
  const names=controls.map(c=>c.id);
  const valid=(views:unknown[])=>validSpec({...snapshot,layout:{type:'Stack',children:[...names,...views]}});
  const views=[{type:'Waveform',source:'kick'},{type:'Envelope',source:'kick'},{type:'Spectrum'},
    {type:'Arrangement'},{type:'PianoRoll',source:'line',title:'Lead'}] as const;
  expect(valid([...views])).toBe(true);
  expect([...scopeSources({type:'Row',children:views})]).toEqual(['kick','master']);
  expect(scopeSources(snapshot.layout).size).toBe(0);
  for(const node of [{type:'PianoRoll'},{type:'Waveform',source:'../sound'},{type:'Arrangement',source:'lead'},
    {type:'Spectrum',html:'untrusted'},{type:'Envelope',title:''}])expect(valid([node])).toBe(false);
  expect(valid(Array(9).fill(views[0]))).toBe(false);
  expect(valid(Array.from({length:5},(_,i)=>({type:'Waveform',source:'part'+i})))).toBe(false);
});
