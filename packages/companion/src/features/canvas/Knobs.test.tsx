import {useVariations} from './audition';
import {fireEvent, render, screen} from '@testing-library/react';
import {expect, test, vi} from 'vitest';
import {keysFor, validSpec, validValues, type NativeControl, type Values} from '../../../../sdk/src/canvas';
import {ControlView} from './Controls';

const tone={key:'tone',label:'Tone',unit:'%',values:[0,25,50,75,100],low:'Felt',high:'Glass'};
const pitch={key:'pitch',label:'Pitch',unit:'st',values:[-12,0,12],low:'Low',high:'High'};
const group:NativeControl={id:'keys',kind:'bus',label:'Keys',title:'Play with the keys',type:'Knobs',knobs:[tone,pitch]};
const initial={tone:50,pitch:0};

test('a knob group is bounded, fully bound and kept as one part',()=>{
  const valid=(knobs:unknown)=>validSpec({controls:[{...group,knobs}],initial});
  expect(keysFor(group)).toEqual(['tone','pitch']);
  expect(valid(group.knobs)).toBe(true);
  for (const knobs of [null, [], [tone], [tone,tone], [tone,,pitch], [tone,{...pitch,label:''}],
    [tone,{...pitch,extra:true}], [tone,{...pitch,values:[0,Infinity]}]]) expect(valid(knobs)).toBe(false);
  for (const value of [{tone:15,pitch:0},{tone:50,pitch:'0'}, {tone:50}])
    expect(validValues([group],value,true)).toBe(false);
  expect(validValues([group],{},true)).toBe(true);
  expect(validValues([group],initial,true)).toBe(true);
  function bank(sizes:number[]) {
    const controls=sizes.map((size,i)=>({...group,id:'g'+i,
      knobs:Array.from({length:size},(_,j)=>({...tone,key:'t'+i+'-'+j}))}));
    return validSpec({controls,initial:Object.fromEntries(controls.flatMap(keysFor).map(key=>[key,0]))});
  }
  expect(bank([6,6,6,6,6,2])).toBe(true);
  expect(bank([6,6,6,6,6,3])).toBe(false);
  expect(bank([7])).toBe(false);
});

function Editor() {
  const edit=useVariations({...initial,bass:4});
  const values=edit.target;
  return <div onPointerDownCapture={e=>edit.begin(e.pointerId)} onPointerUpCapture={e=>edit.end(e.pointerId)}
    onPointerCancelCapture={e=>edit.end(e.pointerId)}>
    <button onClick={edit.undo} disabled={!edit.past.length}>Undo variation</button>
    <button onClick={edit.redo} disabled={!edit.future.length}>Redo variation</button>
    <ControlView control={group} initial={initial} step={0} values={values}
    change={patch=>{expect(patch).not.toHaveProperty('bass');edit.change(patch);}}/></div>;
}
const slider=(name:string)=>screen.getByRole('slider',{name});
const button=(name:string)=>screen.getByRole('button',{name});
const values=()=>screen.getAllByRole('slider').map(s=>s.getAttribute('aria-valuetext')?.split(' · ')[0]);

test('a dial keeps its current reset point and edit handler across changes to another part',()=>{
  const first=vi.fn(),next=vi.fn();
  const view=(bass:number,home:number,change:(patch:Values)=>void)=>
    <ControlView control={group} step={-1} values={{...initial,bass}}
      initial={{...initial,tone:home}} change={change}/>;
  const {rerender}=render(view(1,50,first));
  rerender(view(2,50,first));
  rerender(view(2,25,first));
  fireEvent.doubleClick(slider('Tone'));
  expect(first).toHaveBeenCalledWith({tone:25});
  rerender(view(3,25,next));
  fireEvent.keyDown(slider('Pitch'),{key:'ArrowUp'});
  expect(next).toHaveBeenCalledWith({pitch:12});
  expect(first).toHaveBeenCalledTimes(1);
});

test('grouped knobs edit independently and share undo and redo without shuffle controls',()=>{
  render(<Editor/>);
  expect(screen.queryAllByRole('button',{name:/shuffle|lock/i})).toHaveLength(0);
  expect(screen.getByText('Tone')).toBeVisible();
  expect(screen.getByText('Pitch')).toBeVisible();
  fireEvent.keyDown(slider('Tone'),{key:'End'});
  fireEvent.keyDown(slider('Pitch'),{key:'ArrowDown'});
  expect(values()).toEqual(['100%','-12 st']);
  fireEvent.click(button('Undo variation'));
  expect(values()).toEqual(['100%','0 st']);
  fireEvent.click(button('Redo variation'));
  expect(values()).toEqual(['100%','-12 st']);
  fireEvent.click(button('Tone toward Felt'));
  expect(values()).toEqual(['75%','-12 st']);
  expect(button('Redo variation')).toBeDisabled();
});

test('one continuous drag creates one undo step and pointer cancellation ends it',()=>{
  render(<Editor/>);
  const el=slider('Tone');
  el.setPointerCapture=vi.fn();
  const point=(clientY:number)=>({clientY,clientX:10,button:0,pointerId:7});
  fireEvent.pointerDown(el,point(100));
  fireEvent.pointerMove(el,point(65));
  expect(values()[0]).toBe('75%');
  fireEvent.pointerMove(el,point(30));
  fireEvent.pointerCancel(el,point(30));
  fireEvent.pointerMove(el,point(205));
  expect(values()[0]).toBe('100%');
  fireEvent.click(button('Undo variation'));
  expect(values()[0]).toBe('50%');
  expect(button('Undo variation')).toBeDisabled();
});

test('double-click resets only the chosen knob to its authored value and is undoable',()=>{
  render(<Editor/>);
  fireEvent.keyDown(slider('Tone'),{key:'End'});
  fireEvent.keyDown(slider('Pitch'),{key:'Home'});
  fireEvent.doubleClick(slider('Tone'));
  expect(values()).toEqual(['50%','-12 st']);
  fireEvent.doubleClick(slider('Tone'));
  fireEvent.click(button('Undo variation'));
  expect(values()).toEqual(['100%','-12 st']);
  fireEvent.doubleClick(slider('Pitch'));
  expect(values()).toEqual(['100%','0 st']);
});
