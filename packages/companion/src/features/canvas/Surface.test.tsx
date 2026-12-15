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

function Editor({canvas=snapshot}:{canvas?:CanvasSnapshot}){
  const edit=useAudition('',{canvas,generation:1,buildStatus:'ready'} as DevState,false);
  return <Surface edit={edit} snapshot={canvas} step={0} held={false} blocked={false}/>;
}
const click=(name:RegExp|string)=>fireEvent.click(screen.getByRole('button',{name}));
const slider=(name:string)=>screen.getByRole('slider',{name});
const active=(name:RegExp|string)=>screen.getByRole('button',{name}).getAttribute('aria-pressed')==='true';

function drawGrid(column:string){
  const grid=slider(column).closest<HTMLElement>('.sequence')!;
  grid.setPointerCapture=vi.fn();
  grid.getBoundingClientRect=()=>new DOMRect(0,0,200,120);
  const point=(clientX:number,clientY:number)=>({pointerId:1,button:0,clientX,clientY});
  return {
    down:(x:number,y:number)=>fireEvent.pointerDown(grid,point(x,y)),
    move:(x:number,y:number)=>fireEvent.pointerMove(grid,point(x,y)),
    up:()=>fireEvent.pointerUp(grid,point(0,0)),
  };
}

test('a second press removes a note, with one Undo for a drag and no accidental repaint',()=>{
  render(<Editor/>);
  const grid=drawGrid('Melody 1');
  grid.down(50,20);
  grid.up();
  expect(slider('Melody 1')).toHaveValue('2');
  expect(slider('Melody 1').parentElement).toHaveAttribute('data-pending','true');
  expect(slider('Melody 2').parentElement).not.toHaveAttribute('data-pending');
  expect(screen.getByRole('status')).toHaveTextContent('Updating audio');
  grid.down(50,20);
  grid.move(51,21);
  grid.up();
  expect(slider('Melody 1')).toHaveValue('0');
  expect(screen.queryByRole('status')).toBeNull();
  expect(slider('Melody 1').parentElement!.querySelector('i')).toBeNull();
  click('Undo');
  expect(slider('Melody 1')).toHaveValue('2');
  grid.down(50,20);
  grid.move(150,20);
  grid.up();
  expect(slider('Melody 1')).toHaveValue('0');
  expect(slider('Melody 2')).toHaveValue('2');
  click('Undo');
  expect(slider('Melody 1')).toHaveValue('2');
  expect(slider('Melody 2')).toHaveValue('1');
  fireEvent.keyDown(slider('Melody 2'),{key:'Delete'});
  expect(slider('Melody 2')).toHaveValue('0');
});

test('rolls respect the authored rest and never erase to a pitch or apply a toggle to a curve',()=>{
  const modified=controls.map(c=>c.type==='PianoRoll'?{...c,levels:['Do','Re','–']}:c);
  const view=render(<Editor canvas={{...snapshot,controls:modified}}/>);
  drawGrid('Melody 1').down(50,100);
  expect(slider('Melody 1')).toHaveValue('2');
  expect(slider('Melody 1')).toHaveAttribute('aria-valuetext','Rest');
  view.unmount();
  const pitched=controls.map(c=>c.type==='PianoRoll'?{...c,levels:['Do','Re','Mi']}:c);
  render(<Editor canvas={{...snapshot,controls:pitched}}/>);
  drawGrid('Melody 2').down(150,60);
  expect(slider('Melody 2')).toHaveValue('1');
  drawGrid('Energy 2').down(150,30);
  expect(slider('Energy 2')).toHaveValue('1');
  expect(slider('Energy 1').parentElement!.querySelector('i')).not.toBeNull();
});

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

test('before the first save, reset and comparison belong to the whole draft',()=>{
  render(<Editor canvas={{...snapshot,variations:[],kept:{}}}/>);
  click('Bright');
  expect(screen.queryAllByRole('button',{name:/^(Compare |Revert|Reset (?!all controls)|A\/B)/})).toHaveLength(0);
  expect(screen.queryByRole('combobox')).toBeNull();
  click('Reset all controls');
  expect(active(/Air/)).toBe(true);
  expect(active('Room')).toBe(false);
  click('Undo');
  expect(active(/Fire/)).toBe(true);
  expect(active('Room')).toBe(true);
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
    expect(screen.queryByText('A/B')).toBeNull();
    click('Original');
    expect(active(/Air/)).toBe(true);
    expect(active('Room')).toBe(false);
    click('Current');
    expect(active(/Fire/)).toBe(true);
    expect(active('Room')).toBe(true);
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

test('double-clicking a single knob restores the score default even with a modified draft',()=>{
  render(<Editor canvas={{...snapshot,values:{...initial,tone:3}}}/>);
  fireEvent.doubleClick(slider('Tone'));
  expect(slider('Tone')).toHaveAttribute('aria-valuenow','0');
  click('Undo');
  expect(slider('Tone')).toHaveAttribute('aria-valuenow','2');
});
