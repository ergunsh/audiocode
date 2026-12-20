import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, expect, test, vi } from 'vitest';
import { noteGeometry } from '../../music/notes';
import { ArrangementView } from './ArrangementView';
import { createDomains } from '../../state/domains';
import { arrangementGeometry, hitRow, visibleRows, laneNoteGeometry, sharedPitchRange, laneActivityGeometry, rowLayout, rowBounds } from '../../music/arrangement';
import type { Arrangement } from '../../data/arrangement';
import type { Transport } from '../../transport/scheduler.js';

const key=(id:string)=>JSON.stringify(['pattern',id]);
function fixture():Arrangement {
  const nodes=Array.from({length:40},(_,index)=>({key:key(`p${index}`),kind:'pattern' as const,id:`p${index}`,origins:[{kind:'authored' as const,authoredId:`p${index}`}],audiblePath:true,directToMaster:true}));
  return {projectPath:'/song.ts',projectHash:'h',revision:'r',generation:1,sampleRate:48000,durationFrames:480000,graphExtentFromPreparedPlan:false,parts:{nodes,edges:[],lanes:nodes.map(node=>({key:node.key,role:'part',sources:[node.key],noteData:'available'}))},spans:[{ordinal:0,kind:'pattern',id:'p0',startFrame:48000,endFrame:96000,startBars:{numerator:'0',denominator:'1'},endBars:{numerator:'1',denominator:'1'}},{ordinal:1,kind:'pattern',id:'p0',startFrame:72000,endFrame:144000,startBars:{numerator:'0',denominator:'1'},endBars:{numerator:'1',denominator:'1'}}]};
}
beforeAll(()=>{
  window.matchMedia=vi.fn().mockImplementation(()=>({matches:false,addEventListener:vi.fn(),removeEventListener:vi.fn()}));
  globalThis.ResizeObserver=class {observe(){} unobserve(){} disconnect(){}};
  vi.spyOn(HTMLCanvasElement.prototype,'getContext').mockReturnValue(null);
});
test('lane meters track the audible take independently of trim, release and clear on pause',()=>{
  vi.useFakeTimers();
  try {
    const domains=createDomains();
    domains.arrangement.set({status:'ready',value:fixture()});
    let playing=true, mode='interactive', takeId='a', revision='r', peak=-12;
    const listeners=new Set<()=>void>();
    const transport={
      subscribe:(listener:()=>void)=>{listeners.add(listener);return ()=>listeners.delete(listener);},
      getSnapshot:()=>({revision:'r',playing,mode}),currentTime:()=>0,
      channelLevels:()=>({revision,takeId,db:(id:string)=>id===key('p0')?peak:-60}),
    } as unknown as Transport;
    const {unmount}=render(<ArrangementView domains={domains} transport={transport} retry={vi.fn()}/>);
    const meter=screen.getByRole('meter',{name:'Output level for p0'});
    expect(meter).toHaveAttribute('aria-valuetext','-12 dBFS');
    expect(meter).toHaveTextContent('-12 dBFS');
    expect(meter.style.getPropertyValue('--level')).toBe('80%');
    expect(screen.getByRole('meter',{name:'Output level for p1'})).toHaveAttribute('aria-valuenow','-60');
    expect(screen.getByRole('slider',{name:'Relative gain for p0'})).toHaveAttribute('aria-valuenow','0');
    peak=-60;
    vi.advanceTimersByTime(80);
    expect(Number(meter.getAttribute('aria-valuenow'))).toBeLessThan(-12);
    expect(Number(meter.getAttribute('aria-valuenow'))).toBeGreaterThan(-60);
    expect(meter).toHaveTextContent('-12 dBFS');
    takeId='b';
    vi.advanceTimersByTime(20);
    expect(meter).toHaveAttribute('aria-valuenow','-60');
    peak=-3;revision='older';
    vi.advanceTimersByTime(20);
    expect(meter).toHaveAttribute('aria-valuenow','-60');
    revision='r';
    vi.advanceTimersByTime(20);
    expect(meter).toHaveAttribute('aria-valuenow','-3');
    expect(meter).toHaveTextContent('-3 dBFS');
    playing=false;
    listeners.forEach(listener=>listener());
    expect(meter).toHaveAttribute('aria-valuenow','-60');
    expect(meter).toHaveTextContent('— dBFS');
    mode='offline';
    listeners.forEach(listener=>listener());
    expect(meter).not.toBeVisible();
    unmount();
    expect(listeners.size).toBe(0);
  } finally {vi.useRealTimers();}
});
test('native regions merge coverage without inventing extents for inactive parts',()=>{
  const rows=arrangementGeometry(fixture());
  expect(rows[0]!.regions).toEqual([{start:48000,end:144000}]);
  expect(rows[1]!.regions).toEqual([]);
  expect(visibleRows(440,352,40)).toEqual({first:9,last:19});
  expect(hitRow(43,440,40)).toBe(10);expect(hitRow(2000,440,40)).toBeNull();
});
test('touch-height lanes keep hit testing and virtualization aligned after scrolling',()=>{
  expect(visibleRows(1120,352,40,112)).toEqual({first:9,last:15});
  expect(hitRow(111,1120,40,112)).toBe(10);
  expect(hitRow(112,1120,40,112)).toBe(11);
  expect(hitRow(352,39*112,40,112)).toBeNull();
});
test('shared-source fan-out fails visibly at the geometry reservation limit',()=>{
  const model=fixture();
  const dense={...model,parts:{...model.parts,lanes:model.parts.lanes.map(lane=>({...lane,sources:[key('p0')]}))},spans:Array.from({length:6554},(_,ordinal)=>({...model.spans[0]!,ordinal}))};
  expect(()=>arrangementGeometry(dense)).toThrow('262144-region view limit');
});
test('virtual lanes support keyboard end/home and remain keyboard reachable after scrolling',async()=>{
  const domains=createDomains();domains.arrangement.set({status:'ready',value:fixture()});
  const transport={subscribe:()=>()=>{},getSnapshot:()=>({revision:'r'}),currentTime:()=>0} as unknown as Transport;
  const user=userEvent.setup();render(<ArrangementView domains={domains} transport={transport} retry={vi.fn()}/>);
  expect(screen.getAllByRole('button',{name:/Select p/}).length).toBeLessThan(12);
  screen.getByRole('button',{name:'Select p0'}).focus();await user.keyboard('{End}');
  await vi.waitFor(()=>expect(screen.getByRole('button',{name:'Select p39'})).toHaveFocus());
  expect(domains.preferences.getSnapshot().projects['/song.ts']?.selection).toBe(key('p39'));
  await user.keyboard('{Home}');await vi.waitFor(()=>expect(screen.getByRole('button',{name:'Select p0'})).toHaveFocus());
  const viewport=document.querySelector('.arrangement-viewport')!;fireEvent.scroll(viewport,{target:{scrollTop:440}});
  expect(screen.queryByRole('button',{name:'Select p0'})).toBeNull();
  expect(screen.getByRole('button',{name:'Select p10'})).toHaveAttribute('tabindex','0');
  expect(domains.listening.getSnapshot()).toBeNull();
});
test('metadata errors expose an explicit retry without fabricated lanes',async()=>{
  const domains=createDomains();domains.arrangement.set({status:'error',message:'Native metadata limit exceeded'});
  const retry=vi.fn();render(<ArrangementView domains={domains} transport={{} as Transport} retry={retry}/>);
  expect(screen.getByText('Native metadata limit exceeded')).toBeVisible();
  await userEvent.setup().click(screen.getByRole('button',{name:'Retry arrangement'}));expect(retry).toHaveBeenCalledOnce();
  expect(screen.queryByRole('button',{name:/Select p/})).toBeNull();
});
test('standalone graph details preserve the authored root separately from its generated graph ID',async()=>{
  const domains=createDomains(),model=fixture(),key='["graph","g"]';
  domains.arrangement.set({status:'ready',value:{...model,graphExtentFromPreparedPlan:true,spans:[],parts:{nodes:[{key,kind:'graph',id:'g',origins:[{kind:'generated'}],rootId:'lead-tone',rootOrigins:[{kind:'authored',authoredId:'lead-tone'}],audiblePath:true,directToMaster:true}],edges:[],lanes:[{key,role:'part',sources:[key],noteData:'unavailable'}]}}});
  render(<ArrangementView domains={domains} transport={{subscribe:()=>()=>{},getSnapshot:()=>({revision:'r'}),currentTime:()=>0} as unknown as Transport} retry={vi.fn()}/>);
  expect(screen.getByRole('button',{name:'Select lead-tone'})).toBeVisible();
  await userEvent.setup().click(screen.getByRole('tab',{name:'Routing'}));
  expect(screen.getByText('Root lead-tone · Authored ID')).toBeVisible();
  expect(screen.getByText('Audio source · note data unavailable')).toBeVisible();
});
test('a metadata remount restores the selected lane into the virtual viewport',()=>{
  const domains=createDomains();domains.setPreferences({projects:{'/song.ts':{selection:key('p39'),start:0,end:480000}}});
  domains.arrangement.set({status:'ready',value:fixture()});
  render(<ArrangementView domains={domains} transport={{subscribe:()=>()=>{},getSnapshot:()=>({revision:'r'}),currentTime:()=>0} as unknown as Transport} retry={vi.fn()}/>);
  expect(screen.getByRole('button',{name:'Select p39'})).toHaveAttribute('tabindex','0');
  expect(document.querySelector('.arrangement-viewport')!.scrollTop).toBe(1408);
});
test('selected lane restoration uses the measured short viewport after a metadata remount',()=>{
 const height=vi.spyOn(HTMLElement.prototype,'clientHeight','get').mockReturnValue(100);
 try{
  const domains=createDomains();domains.setPreferences({projects:{'/song.ts':{selection:key('p39'),start:0,end:480000}}});
  domains.arrangement.set({status:'ready',value:fixture()});
  render(<ArrangementView domains={domains} transport={{subscribe:()=>()=>{},getSnapshot:()=>({revision:'r'}),currentTime:()=>0} as unknown as Transport} retry={vi.fn()}/>);
  expect(screen.getByRole('button',{name:'Select p39'})).toHaveAttribute('tabindex','0');
  expect(document.querySelector('.arrangement-viewport')!.scrollTop).toBe(1660);
 }finally{height.mockRestore();}
});

test('lane preview clips the same native onset and section cut as detail without drawing offscreen notes',()=>{
 const base={sourceId:'p',occurrenceId:'p@0',instrumentId:'voice',midi:60,frequencyHz:261,velocity:1,onsetFrame:0,gateEndFrame:96000,sectionCutFrame:48000,onsetBeats:{numerator:'0',denominator:'1'},gateEndBeats:{numerator:'4',denominator:'1'},onsetBars:{numerator:'0',denominator:'1'}};
 const view={projectPath:'p',revision:'r',generation:1,lane:'p',start:24000,end:72000,sampleRate:48000,unavailableSources:[],notes:[base,{...base,occurrenceId:'p@1',onsetFrame:96000,gateEndFrame:120000,sectionCutFrame:null}]};
 expect(laneNoteGeometry(view,200)).toMatchObject([{start:24000,end:48000,x:0,width:100}]);
 expect(noteGeometry(view,200,100,[60])).toMatchObject([{index:0,x:0,width:100}]);
 const row={...arrangementGeometry(fixture())[0]!,id:'Drums'};
 const drums={...view,lane:row.lane.key,notes:[base,{...base,occurrenceId:'p@2',midi:72}]};
 const [low,high]=laneActivityGeometry([row],[drums],200,0);
 expect(high!.y).toBeLessThan(low!.y);
 expect(low).toMatchObject({x:0,width:100,start:24000,end:48000});
});

test('removed selection is announced and a shortened viewport is reconciled in preferences',async()=>{
 const domains=createDomains();domains.setPreferences({projects:{'/song.ts':{selection:key('gone'),start:1440000,end:2880000}}});
 domains.arrangement.set({status:'ready',value:fixture()});
 render(<ArrangementView domains={domains} transport={{subscribe:()=>()=>{},getSnapshot:()=>({revision:'r'}),currentTime:()=>0} as unknown as Transport} retry={vi.fn()}/>);
 expect(screen.getByText('Previously selected part gone is no longer present in this revision. Showing p0.')).toBeVisible();
 expect(domains.preferences.getSnapshot().projects['/song.ts']).toEqual({selection:key('p0'),start:0,end:480000});
 await userEvent.setup().click(screen.getByRole('button',{name:'Select p1'}));
 expect(screen.queryByText(/Previously selected part/)).toBeNull();expect(domains.preferences.getSnapshot().projects['/song.ts']!.selection).toBe(key('p1'));
});

test('expanded rows preserve canvas hit testing and virtual row bounds',()=>{
 const layout=rowLayout(40,44,new Set([1,3]));
 expect(rowBounds(1,44,layout)).toEqual({top:44,height:132});
 expect(hitRow(175,0,40,44,layout)).toBe(1);expect(hitRow(176,0,40,44,layout)).toBe(2);
 expect(rowBounds(4,44,layout).top).toBe(352);
 expect(visibleRows(352,352,40,44,layout)).toEqual({first:3,last:13});
});
test('lane expansion and horizontal scrolling change presentation without transport commands',async()=>{
 const domains=createDomains();domains.arrangement.set({status:'ready',value:fixture()});
 domains.setPreferences({projects:{'/song.ts':{selection:key('p0'),start:0,end:240000}}});
 const transport={subscribe:()=>()=>{},getSnapshot:()=>({revision:'r',playing:true}),currentTime:()=>1,seek:vi.fn(),pause:vi.fn()} as unknown as Transport;
 const {container}=render(<ArrangementView domains={domains} transport={transport} retry={vi.fn()}/>);
 const user=userEvent.setup();await user.click(screen.getByRole('button',{name:'Expand lane p0'}));
 expect(screen.getByRole('button',{name:'Collapse lane p0'})).toHaveAttribute('aria-expanded','true');
 expect(screen.getByRole('button',{name:'Select p0'}).parentElement?.style.height).toBe('132px');
 const grid=container.querySelector('.arrangement-graphics')!;
 vi.spyOn(grid,'getBoundingClientRect').mockReturnValue({width:600} as DOMRect);
 fireEvent.wheel(grid,{deltaX:150,deltaY:0});
 await vi.waitFor(()=>expect(domains.preferences.getSnapshot().projects['/song.ts']?.start).toBe(60000));
 fireEvent.wheel(grid,{deltaX:0,deltaY:150});
 expect(domains.preferences.getSnapshot().projects['/song.ts']?.start).toBe(60000);
 fireEvent.wheel(grid,{deltaX:0,deltaY:-150,shiftKey:true});
 await vi.waitFor(()=>expect(domains.preferences.getSnapshot().projects['/song.ts']?.start).toBe(0));
 expect(transport.seek).not.toHaveBeenCalled();expect(transport.pause).not.toHaveBeenCalled();
});
test('trackpad pinch anchors musical time, batches gestures, clamps zoom and leaves transport alone',async()=>{
 const domains=createDomains();domains.arrangement.set({status:'ready',value:fixture()});
 domains.setPreferences({projects:{'/song.ts':{selection:key('p0'),start:0,end:480000}}});
 const transport={subscribe:()=>()=>{},getSnapshot:()=>({revision:'r',playing:true}),currentTime:()=>1,seek:vi.fn(),pause:vi.fn()} as unknown as Transport;
 const {container}=render(<ArrangementView domains={domains} transport={transport} retry={vi.fn()}/>);
 const grid=container.querySelector('.arrangement-graphics')!;
 vi.spyOn(grid,'getBoundingClientRect').mockReturnValue({left:100,width:600} as DOMRect);
 const pinch=(deltaY:number)=>fireEvent.wheel(grid,{ctrlKey:true,deltaY,clientX:250});
 // Two events before a frame must compose; quarter-width anchor remains at 120000.
 expect(pinch(-Math.log(2)*100)).toBe(false);pinch(-Math.log(2)*100);
 await vi.waitFor(()=>expect(domains.preferences.getSnapshot().projects['/song.ts']).toEqual({selection:key('p0'),start:90000,end:210000}));
 pinch(-10000);
 await vi.waitFor(()=>expect(domains.preferences.getSnapshot().projects['/song.ts']).toEqual({selection:key('p0'),start:108000,end:156000}));
 pinch(10000);
 await vi.waitFor(()=>expect(domains.preferences.getSnapshot().projects['/song.ts']).toEqual({selection:key('p0'),start:0,end:480000}));
 expect(fireEvent.wheel(screen.getByRole('button',{name:'Select p0'}),{ctrlKey:true,deltaY:-50})).toBe(true);
 expect(transport.seek).not.toHaveBeenCalled();expect(transport.pause).not.toHaveBeenCalled();
});

test('detail panel toggles by button or Escape and restores focus without losing selection',async()=>{
 const domains=createDomains();domains.arrangement.set({status:'ready',value:fixture()});
 const transport={subscribe:()=>()=>{},getSnapshot:()=>({revision:'r'}),currentTime:()=>0,seek:vi.fn()} as unknown as Transport;
 render(<ArrangementView domains={domains} transport={transport} retry={vi.fn()}/>);
 const user=userEvent.setup();
 await user.click(screen.getByRole('tab',{name:'Routing'}));
 await user.keyboard('{Escape}');
 expect(screen.getByRole('button',{name:'Expand detail panel'})).toHaveAttribute('aria-expanded','false');
 expect(screen.queryByRole('tab',{name:'Routing'})).toBeNull();
 await user.keyboard('{Escape}');
 expect(screen.getByRole('button',{name:'Collapse detail panel'})).toHaveAttribute('aria-expanded','true');
 fireEvent.keyDown(document,{key:'Escape',repeat:true});
 expect(screen.getByRole('button',{name:'Collapse detail panel'})).toBeVisible();
 expect(screen.getByRole('tab',{name:'Routing'})).toHaveAttribute('aria-selected','true');
 const body=document.getElementById(screen.getByRole('button',{name:'Collapse detail panel'}).getAttribute('aria-controls')!)!;
 body.tabIndex=-1;body.focus();await user.keyboard('{Escape}');
 expect(screen.getByRole('button',{name:'Expand detail panel'})).toHaveFocus();
 await user.click(screen.getByRole('button',{name:'Expand detail panel'}));
 await user.click(screen.getByRole('button',{name:'Collapse detail panel'}));
 expect(body).not.toBeVisible();expect(transport.seek).not.toHaveBeenCalled();
});

test('all track previews and playback use the same pitch scale, even for single-key drums',()=>{
 const rows=arrangementGeometry(fixture()).slice(0,3).map((row,i)=>i===0?{...row,id:'Hats'}:row);
 const previews=rows.map(({lane},i)=>({
   projectPath:'/song.ts',revision:'r',generation:1,lane:lane.key,start:0,end:48000,sampleRate:48000,unavailableSources:[],
   notes:[[60],[60,36],[60,79]][i]!.map(midi=>({midi,onsetFrame:0,gateEndFrame:48000,sectionCutFrame:null})),
 })) as unknown as import('../../data/notes').NoteView[];
 const pitches=sharedPitchRange(previews);
 expect(pitches.low).toBeLessThanOrEqual(36);
 expect(pitches.high).toBeGreaterThanOrEqual(79);
 for(const height of [44,132]){
   const boxes=laneActivityGeometry(rows,previews,600,0,height);
   const middle=laneNoteGeometry(previews[0]!,600,height,pitches)[0]!;
   for(const [index,lane] of [0,1,3].entries()){
     expect(boxes[lane]!.y-index*height).toBeCloseTo(middle.y);
     expect(boxes[lane]!.height).toBe(middle.height);
   }
   expect(boxes[2]!.y).toBeGreaterThan(boxes[1]!.y);
   expect(boxes[4]!.y).toBeLessThan(boxes[3]!.y);
 }
});

test('tall timeline activity includes rows below the former fixed viewport',()=>{
 const rows=arrangementGeometry(fixture());
 const view={projectPath:'/song.ts',revision:'r',generation:1,lane:key('p12'),start:0,end:48000,sampleRate:48000,unavailableSources:[],notes:[{midi:60,onsetFrame:0,gateEndFrame:48000,sectionCutFrame:null}]} as unknown as import('../../data/notes').NoteView;
 expect(laneActivityGeometry(rows,[view],600,0)).toHaveLength(0);
 expect(laneActivityGeometry(rows,[view],600,0,44,undefined,700)).toHaveLength(1);
});

test('the first visible song part is also the part requested by the note loader',()=>{
 const domains=createDomains();
 domains.arrangement.set({status:'ready',value:fixture()});
 const transport={subscribe:()=>()=>{},getSnapshot:()=>({revision:'r'}),currentTime:()=>0} as unknown as Transport;
 const song={labels:new Map([[key('p2'),'Keys']]),select:vi.fn()};
 render(<ArrangementView domains={domains} transport={transport} retry={vi.fn()} song={song}/>);
 expect(screen.getByRole('button',{name:'Select Keys'})).toHaveAttribute('aria-pressed','true');
 expect(domains.preferences.getSnapshot().projects['/song.ts']?.selection).toBe(key('p2'));
});

test('pinching and panning inside an empty roll move the shared time window exactly once',async()=>{
 const domains=createDomains();
 domains.arrangement.set({status:'ready',value:fixture()});
 const lane=key('p0');
 domains.notes.set({status:'ready',value:{projectPath:'/song.ts',revision:'r',generation:1,lane,start:0,end:480000,sampleRate:48000,unavailableSources:[],notes:[]}});
 domains.setPreferences({projects:{'/song.ts':{selection:lane,start:0,end:480000}}});
 const transport={subscribe:()=>()=>{},getSnapshot:()=>({revision:'r',playing:false}),currentTime:()=>1,seek:vi.fn()} as unknown as Transport;
 const {container}=render(<ArrangementView domains={domains} transport={transport} retry={vi.fn()}/>);
 const roll=container.querySelector('.note-detail .score-window')!;
 vi.spyOn(roll,'getBoundingClientRect').mockReturnValue({left:100,width:600} as DOMRect);
 const range=()=>domains.preferences.getSnapshot().projects['/song.ts'];
 fireEvent.wheel(roll,{metaKey:true,deltaY:-Math.log(2)*100,clientX:250});
 await vi.waitFor(()=>expect(range()).toEqual({selection:lane,start:60000,end:300000}));
 expect(roll.querySelector('.score-track')).toHaveStyle({width:'100%'});
 fireEvent.wheel(roll,{deltaX:150});
 await vi.waitFor(()=>expect(range()).toEqual({selection:lane,start:120000,end:360000}));
 expect(transport.seek).not.toHaveBeenCalled();
});

test('whole-song looping ignores release tails but section loops shade every Arrangement surface',()=>{
 const domains=createDomains(),model=fixture(),lane=key('p0');
 const section={...model.spans[0]!,kind:'section' as const,startFrame:0,endFrame:456000};
 domains.arrangement.set({status:'ready',value:{...model,spans:[section,...model.spans]}});
 domains.notes.set({status:'ready',value:{projectPath:'/song.ts',revision:'r',generation:1,lane,start:0,end:480000,sampleRate:48000,unavailableSources:[],notes:[]}});
 let loop={start:0,end:9.5};
 const transport={subscribe:()=>()=>{},getSnapshot:()=>({revision:'r',playing:false,ready:true,duration:10,loop}),currentTime:()=>0} as unknown as Transport;
 const page=()=> <ArrangementView domains={domains} transport={transport} retry={vi.fn()}/>;
 const {container,rerender}=render(page());
 const tints=()=>container.querySelectorAll('.loop-tint');
 expect(tints()).toHaveLength(0);
 loop={start:2,end:6};
 rerender(page());
 expect(tints()).toHaveLength(6);
 for(const tint of tints())expect(tint).toHaveStyle({left:'20%',width:'40%'});
});

test('the lane background and name select, only the chevron expands, and mixer controls do neither',()=>{
 const domains=createDomains();
 domains.arrangement.set({status:'ready',value:fixture()});
 const transport={subscribe:()=>()=>{},getSnapshot:()=>({revision:'r'}),currentTime:()=>0} as unknown as Transport;
 render(<ArrangementView domains={domains} transport={transport} retry={vi.fn()}/>);
 const title=screen.getByRole('button',{name:'Select p1'}),header=title.parentElement!;
 fireEvent.click(header);
 expect(title).toHaveAttribute('aria-pressed','true');
 expect(header.style.height).toBe('44px');
 fireEvent.click(screen.getByRole('button',{name:'Select p0'}));
 fireEvent.click(screen.getByRole('button',{name:'Expand lane p1'}));
 expect(header.style.height).toBe('132px');
 expect(title).toHaveAttribute('aria-pressed','false');
 fireEvent.click(header.querySelector('.lane-trim')!);
 fireEvent.click(screen.getByRole('button',{name:'Mute p1'}));
 expect(title).toHaveAttribute('aria-pressed','false');
 fireEvent.click(title);
 expect(title).toHaveAttribute('aria-pressed','true');
 expect(header.style.height).toBe('132px');
 fireEvent.click(screen.getByRole('button',{name:'Collapse lane p1'}));
 expect(header.style.height).toBe('44px');
 expect(title).toHaveAttribute('aria-pressed','true');
});

test('double-click exits the loop on the track, section strip, and piano roll',()=>{
 const domains=createDomains(),lane=key('p0'),loop={start:0,end:10};
 domains.arrangement.set({status:'ready',value:fixture()});
 domains.notes.set({status:'ready',value:{projectPath:'/song.ts',revision:'r',generation:1,lane,start:0,end:480000,sampleRate:48000,unavailableSources:[],notes:[]}});
 const transport={subscribe:()=>()=>{},getSnapshot:()=>({revision:'r',ready:true,playing:false,loop}),currentTime:()=>0,setLoop:vi.fn()} as unknown as Transport;
 const {container}=render(<ArrangementView domains={domains} transport={transport} retry={vi.fn()}/>);
 for(const selector of ['.arrangement-graphics canvas','.section-strip','.score-ruler','.score-grid canvas','.native-velocity canvas']){
   vi.mocked(transport.setLoop).mockClear();
   fireEvent.doubleClick(container.querySelector(selector)!);
   expect(transport.setLoop).toHaveBeenCalledExactlyOnceWith(null);
 }
});

test('roll controls live in the part header only when Notes is open',async()=>{
 const domains=createDomains(),lane=key('p0');
 domains.arrangement.set({status:'ready',value:fixture()});
 domains.notes.set({status:'ready',value:{projectPath:'/song.ts',revision:'r',generation:1,lane,start:0,end:480000,sampleRate:48000,unavailableSources:[],notes:[]}});
 const transport={subscribe:()=>()=>{},getSnapshot:()=>({revision:'r',playing:false}),currentTime:()=>0} as unknown as Transport;
 const {container}=render(<ArrangementView domains={domains} transport={transport} retry={vi.fn()}/>);
 const user=userEvent.setup(),header=container.querySelector('.inspector-head')!;
 for(const name of ['Fold','Show all notes','Expand piano roll']){
   expect(header).toContainElement(screen.getByRole('button',{name}));
 }
 await user.click(screen.getByRole('tab',{name:'Routing'}));
 expect(screen.queryByRole('button',{name:'Fold'})).toBeNull();
 await user.click(screen.getByRole('tab',{name:'Notes'}));
 await user.click(screen.getByRole('button',{name:'Collapse detail panel'}));
 expect(screen.queryByRole('button',{name:'Fold'})).toBeNull();
});
