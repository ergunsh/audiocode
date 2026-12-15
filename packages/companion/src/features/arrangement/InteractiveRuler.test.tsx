import {fireEvent,render,screen} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {expect,test,vi} from 'vitest';
import {TimelineNavigation} from './TimelineNavigation';
import {createDomains} from '../../state/domains';
import {InteractiveRuler} from './InteractiveRuler';
import type {MusicalGrid} from '@/data/grid';
import type {Transport} from '@/transport/scheduler.js';
const grid:MusicalGrid={bars:[0,1,2].map(bar=>({bar,startFrame:bar*96000,endFrame:(bar+1)*96000,numerator:4,denominator:4,startBeats:{numerator:String(bar*4),denominator:'1'},endBeats:{numerator:String((bar+1)*4),denominator:'1'},beats:[]}))};
test('keyboard seek, range replacement, boundary clamping and clear use native frames',async()=>{
 const transport={subscribe:()=>()=>{},getSnapshot:()=>({ready:true,revision:'r',loop:null}),currentTime:()=>0,seek:vi.fn(),setLoop:vi.fn()} as unknown as Transport;
 render(<InteractiveRuler grid={grid} start={0} end={288000} duration={288000} rate={48000} width={600} revision="r" transport={transport}/>);
 const user=userEvent.setup(),ruler=screen.getByRole('slider',{name:'Timeline position'});ruler.focus();
 await user.keyboard('{ArrowRight}');expect(transport.seek).toHaveBeenLastCalledWith(2);
 await user.keyboard('{Shift>}{ArrowRight}{/Shift}');expect(transport.setLoop).toHaveBeenLastCalledWith({start:2,end:4});
 await user.keyboard('{Shift>}{End}{/Shift}');expect(transport.setLoop).toHaveBeenLastCalledWith({start:2,end:6});
 await user.keyboard('{Escape}');expect(transport.setLoop).toHaveBeenLastCalledWith(null);
 await user.keyboard('{Home}');expect(transport.seek).toHaveBeenLastCalledWith(0);
 await user.keyboard('{Shift>}{ArrowLeft}{/Shift}');expect(transport.setLoop).toHaveBeenLastCalledWith({start:0,end:2});
});
test('a stale displayed revision cannot command the active transport',async()=>{
 const transport={subscribe:()=>()=>{},getSnapshot:()=>({ready:true,revision:'new',loop:null}),currentTime:()=>0,seek:vi.fn(),setLoop:vi.fn()} as unknown as Transport;
 render(<InteractiveRuler grid={grid} start={0} end={288000} duration={288000} rate={48000} width={600} revision="old" transport={transport}/>);
 const ruler=screen.getByRole('slider',{name:'Timeline position'});expect(ruler).toHaveAttribute('aria-disabled','true');ruler.focus();await userEvent.setup().keyboard('{ArrowRight}{Shift>}{End}{/Shift}{Escape}');expect(transport.seek).not.toHaveBeenCalled();expect(transport.setLoop).not.toHaveBeenCalled();
});

test('A release crossing a bar line keeps its playable extent without adding a score bar',()=>{
 const model={
   projectPath:'/loop.ts',projectHash:'hash',revision:'r',generation:1,sampleRate:48000,durationFrames:97440,
   grid:{status:'ready' as const,value:grid},graphExtentFromPreparedPlan:false,parts:{nodes:[],lanes:[],edges:[]},
   spans:[{ordinal:0,kind:'section' as const,id:'loop',startFrame:0,endFrame:96000,
     startBars:{numerator:'0',denominator:'1'},endBars:{numerator:'1',denominator:'1'}}],
 };
 render(<TimelineNavigation domains={createDomains()} lane="bass" model={model}/>);
 expect(screen.getByLabelText('Timeline view options')).toHaveTextContent('Bar 1');
 expect(screen.getByLabelText('Shared timeline viewport')).toHaveTextContent('0.000–2.030 s');
});

test('dragging on a zoomed ruler snaps and starts playback even without intermediate events',()=>{
 const transport={subscribe:()=>()=>{},getSnapshot:()=>({ready:true,revision:'r',duration:6,loop:null}),currentTime:()=>0,seek:vi.fn(),setLoop:vi.fn()} as unknown as Transport;
 render(<InteractiveRuler grid={grid} start={96000} end={288000} duration={288000} rate={48000} width={600} revision="r" transport={transport}/>);
 const ruler=screen.getByRole('slider');
 vi.spyOn(ruler,'getBoundingClientRect').mockReturnValue({left:50,width:600} as DOMRect);
 fireEvent.pointerDown(ruler,{pointerId:1,button:0,clientX:605});
 fireEvent.pointerUp(ruler,{pointerId:1,button:0,clientX:340});
 expect(transport.setLoop).toHaveBeenCalledExactlyOnceWith({start:4,end:6},{playFromStart:true});
 expect(transport.seek).not.toHaveBeenCalled();
});
