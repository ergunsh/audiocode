import {fireEvent,render,screen} from '@testing-library/react';
import {expect,test,vi} from 'vitest';
import {validSpec,type NativeControl} from '../../../../sdk/src/canvas';
import {mixKey} from '@/data/mix';
import {emptyMix,type MixView} from '@/state/mix-controller';
import type {Transport} from '@/transport/scheduler.js';
import {Solo,SoloContext,useSolo} from './Solo';
import {ControlView} from './Controls';

const bass={kind:'bus',id:'bass'} as const;
const keys={kind:'bus',id:'keys'} as const;
const labels=new Map([[mixKey(bass),'Bass'],[mixKey(keys),'Keys']]);
const texture:NativeControl={type:'MultiSelect',id:'layers',label:'Layers',title:'Textures',
  options:[{key:'low',label:'Bass',solo:[bass]},{key:'high',label:'Keys',solo:[keys]}]};
const harmony:NativeControl={type:'Choice',id:'harmony',title:'Harmony',label:'Harmony',key:'tone',options:['Open','Tense'],solo:[bass,keys]};

test('control and texture solos require bounded, distinct native mix identities',()=>{
  const valid=(solo:unknown)=>validSpec({initial:{low:1,high:0,tone:0},controls:[texture,{...harmony,solo}]});
  expect(valid([bass,keys])).toBe(true);
  for(const bad of [[],[keys,keys],[{kind:'unknown',id:'keys'}],[{...keys,id:'bad id'}],
    [{...keys,trimDb:12}],Array.from({length:17},(_,i)=>({...bass,id:'b'+i}))])expect(valid(bad)).toBe(false);
  expect(validSpec({initial:{low:1},controls:[{...texture,options:[{key:'low',label:'Bass',solo:[{}]}]}]})).toBe(false);
});

test('solo works independently of edits, retains labels while loading and applies only the latest choice',()=>{
  const setSolos=vi.fn(),resetMix=vi.fn(),change=vi.fn();
  const transport={setSolos,resetMix} as unknown as Transport;
  const ready:MixView={...emptyMix,status:'ready'};
  const focused:MixView={...ready,desired:[bass,keys].map(target=>({...target,solo:true,mute:false,trimDb:0}))};
  function Editor({mix,changing=false}:{mix:MixView;changing?:boolean}){
    const solo=useSolo(transport,mix,labels,true,changing);
    return <SoloContext.Provider value={solo.context}>
      <Solo label="Harmony" targets={harmony.solo}/>
      <Solo label="Missing" targets={[bass,{kind:'bus',id:'absent'}]}/>
      <ControlView control={texture} initial={{low:1,high:0}} values={{low:1,high:0}} change={change} step={0}/>
      {solo.adjusted&&<button onClick={solo.reset}>Hear full mix</button>}
    </SoloContext.Provider>;
  }
  const button=(name:string)=>screen.getByRole('button',{name});
  const view=render(<Editor mix={ready}/>);
  expect(screen.queryByRole('button',{name:'Solo Missing'})).toBeNull();
  expect(button('Solo Keys')).toBeDisabled();
  fireEvent.click(button('Solo Harmony'));
  expect(setSolos).toHaveBeenCalledWith([bass,keys]);
  view.rerender(<Editor mix={focused}/>);
  expect(button('Solo Harmony')).toHaveAttribute('aria-pressed','true');
  fireEvent.click(button('Solo Harmony'));
  expect(setSolos).toHaveBeenLastCalledWith([]);
  view.rerender(<Editor mix={emptyMix} changing/>);
  expect(button('Solo Harmony')).toHaveAttribute('aria-pressed','true');
  fireEvent.click(button('Solo Bass'));
  expect(setSolos).toHaveBeenCalledTimes(2);
  fireEvent.click(button('Hear full mix'));
  expect(resetMix).not.toHaveBeenCalled();
  view.rerender(<Editor mix={focused}/>);
  expect(resetMix).toHaveBeenCalledTimes(1);
  expect(setSolos).toHaveBeenCalledTimes(2);
  fireEvent.click(button('Solo Bass'));
  expect(setSolos).toHaveBeenLastCalledWith([bass]);
  expect(change).not.toHaveBeenCalled();
});
