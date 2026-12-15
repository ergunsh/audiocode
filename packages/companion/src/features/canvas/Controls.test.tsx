import {fireEvent, render, screen} from '@testing-library/react';
import {describe, expect, it, vi} from 'vitest';
import {validSpec, type Control} from '../../../../sdk/src/canvas';
import {ControlView} from './Controls';

const pad:Control = {
  id:'pluck',kind:'pattern',type:'Pad',label:'Pluck',title:'Shape the pluck',
  x:{key:'tone',unit:'Hz',values:[200,400,800],low:'Dark',high:'Bright'},
  y:{key:'release',unit:'ms',values:[20,40],low:'Short',high:'Long'},
};
const initial = {tone:400,release:20};
describe('Audition controls',()=>{
  it('limits comparisons to two named alternatives and a one-based bar range',()=>{
    const control:Control={id:'bass',kind:'bus',label:'Bass',title:'Which bass?',type:'Choice',key:'tone',options:['Round','Bright']};
    const spec={controls:[control],initial:{tone:0},loopBars:[9,12]};
    expect(validSpec(spec)).toBe(true);
    expect(validSpec({...spec,loopBars:[0,1]})).toBe(false);
    expect(validSpec({...spec,loopBars:[4,3]})).toBe(false);
    expect(validSpec({...spec,initial:{tone:2}})).toBe(false);
    expect(validSpec({...spec,controls:[{...control,options:['A','A']}]})).toBe(false);
    const change=vi.fn();
    render(<ControlView control={control} initial={spec.initial} values={spec.initial} step={-1} change={change}/>);
    fireEvent.click(screen.getByRole('button',{name:/Bright/}));
    expect(change).toHaveBeenCalledWith({tone:1});
  });
  it('binds a score-defined pad to real units and handles keyboard changes',()=>{
    const change=vi.fn();
    render(<ControlView control={pad} initial={initial} values={initial} step={-1} change={change}/>);
    const thumb=screen.getByRole('slider');
    expect(thumb).toHaveAttribute('aria-valuetext','400 Hz · 20 ms');
    fireEvent.keyDown(thumb,{key:'ArrowUp'});
    expect(change).toHaveBeenCalledWith({tone:400,release:40});
  });
  it('cycles a step and applies the supplied preset',()=>{
    const change=vi.fn();
    const control:Control={id:'tick',kind:'bus',label:'Ticks',title:'Choose hits',type:'Steps',key:'hits',presets:{Quiet:'0'.repeat(16)}};
    render(<ControlView control={control} initial={{hits:'0'.repeat(16)}} values={{hits:'1'.repeat(16)}} step={2} change={change}/>);
    fireEvent.click(screen.getByRole('button',{name:'Step 1, closed'}));
    expect(change).toHaveBeenCalledWith({hits:'2'+'1'.repeat(15)});
    fireEvent.click(screen.getByRole('button',{name:'Quiet'}));
    expect(change).toHaveBeenCalledWith({hits:'0'.repeat(16)});
  });
  it('rejects unknown components, invalid ranges, duplicate bindings and unbound values',()=>{
    expect(validSpec({controls:[pad],initial})).toBe(true);
    for(const invalid of [{...pad,type:'Html'},{...pad,x:{...pad.x,values:[400,400]}},{...pad,x:pad.y},{...pad,onClick:'run'}]){
      expect(validSpec({controls:[invalid],initial})).toBe(false);
    }
    expect(validSpec({controls:[pad,pad],initial})).toBe(false);
    expect(validSpec({controls:[pad],initial:{...initial,other:0}})).toBe(false);
  });
});
