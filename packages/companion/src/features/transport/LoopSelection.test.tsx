import {fireEvent,render,screen} from '@testing-library/react';
import {expect,test,vi} from 'vitest';
import type {Transport} from '@/transport/scheduler.js';
import {LoopSurface} from './LoopSelection';

function plot(){
  const setLoop=vi.fn(),click=vi.fn();
  const transport={subscribe:()=>()=>{},getSnapshot:()=>({revision:'r',ready:true,loop:null,duration:12}),setLoop} as unknown as Transport;
  const tree=(revision:string)=><LoopSurface className="plot" transport={transport} revision={revision}
    from={800} to={1200} rate={100} gutter={42}>
    <button onClick={click}>Section</button>
  </LoopSurface>;
  const view=render(tree('r'));
  const child=screen.getByRole('button'),host=child.parentElement!;
  vi.spyOn(host,'getBoundingClientRect').mockReturnValue({left:8,width:442} as DOMRect);
  return {child,host,click,setLoop,stale:()=>view.rerender(tree('other'))};
}
const point=(clientX:number)=>({pointerId:1,clientX,button:0});

test('a range on a zoomed plot excludes labels and does not activate the underlying button',()=>{
  const {child,host,click,setLoop}=plot();
  fireEvent.pointerDown(child,point(150));
  fireEvent.pointerMove(child,point(350));
  expect(host.querySelector('.loop-overlay')).toHaveStyle({left:'42px'});
  expect(host.querySelector('.loop-tint')).toHaveStyle({left:'25%',width:'50%'});
  fireEvent.pointerUp(child,point(350));
  fireEvent.click(child,{detail:1});
  expect(setLoop).toHaveBeenCalledExactlyOnceWith({start:9,end:11},{playFromStart:true});
  expect(click).not.toHaveBeenCalled();
  fireEvent.pointerDown(child,point(150));
  fireEvent.pointerUp(child,point(152));
  fireEvent.click(child,{detail:1});
  expect(click).toHaveBeenCalledOnce();
  expect(setLoop).toHaveBeenCalledOnce();
});

test('labels, lost capture and changing the displayed revision cannot start playback',()=>{
  const {host,setLoop,stale}=plot();
  fireEvent.pointerDown(host,point(30));
  fireEvent.pointerUp(host,point(250));
  fireEvent.pointerDown(host,point(150));
  fireEvent.lostPointerCapture(host,point(250));
  fireEvent.pointerUp(host,point(250));
  fireEvent.pointerDown(host,point(150));
  stale();
  fireEvent.pointerUp(host,point(250));
  expect(setLoop).not.toHaveBeenCalled();
});
