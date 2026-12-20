import {act,fireEvent,render,screen} from '@testing-library/react';
import {expect,test,vi} from 'vitest';
import type {Arrangement} from '@/data/arrangement';
import type {LanePreviewState} from '@/data/notes';
import type {Domains} from '@/state/domains';
import type {LoopRange,Transport} from '@/transport/scheduler.js';
import {useWaveformLoop} from './WaveformLoop';
import {useSignals,type Signal} from './signals';
import {StepRuler,Visual,VisualProvider} from './Visuals';

vi.mock('./signals',()=>({useSignals:vi.fn()}));

const model={revision:'a',sampleRate:48000,durationFrames:96000,spans:[],parts:{lanes:[]}} as unknown as Arrangement;
const domains={canvasOverview:{set:vi.fn()}} as unknown as Domains;
const listeners=new Set<()=>void>();
let position=.4;
const transport={
  getSnapshot:()=>({position,loop:null,duration:2}),
  subscribe:(listener:()=>void)=>{listeners.add(listener);return()=>listeners.delete(listener);},
} as unknown as Transport;
const data:Signal={min:[-.25],max:[.5],rms:[.125],spectrum:[-20]};

function TestViews({score,timeline,source='hats',player=transport,notes={views:[],errors:{}}}:{
  score?:Arrangement;timeline?:Arrangement;source?:string;player?:Transport;notes?:LanePreviewState;
}){
  const waveform=useWaveformLoop(player,player.getSnapshot().loop);
  return <VisualProvider model={score} timeline={timeline} ready={!!score} domains={domains} waveform={waveform}
    transport={player} base="/song" notes={notes}>
    <Visual view={{type:'Waveform',source}}/>
    <Visual view={{type:'Envelope',source}}/>
    <Visual view={{type:'Spectrum',source}}/>
    <Visual view={{type:'Arrangement'}}/>
    <Visual view={{type:'PianoRoll',source}}/>
  </VisualProvider>;
}
const views=(score?:Arrangement,source?:string)=><TestViews score={score} source={source}/>;

test('a pending score keeps every plot slot and hides prior readings and playheads',()=>{
  const signals=vi.mocked(useSignals);
  signals.mockReturnValue(new Map([['hats',data]]));
  const {container,rerender}=render(views(model));
  const plots=()=>Array.from(container.querySelectorAll('.visual-plot,.visual-sections,.visual-scale'));
  const slots=plots();
  expect(slots).toHaveLength(9);
  expect(screen.getAllByRole('img')).toHaveLength(3);
  expect(screen.getByText('-6.0 dBFS peak')).toBeVisible();
  expect(container.querySelectorAll('.visual-cursor')).toHaveLength(2);
  const cursor=container.querySelector<HTMLElement>('.visual-cursor')!;
  const first=cursor.style.transform;
  const reads=signals.mock.calls.length;
  act(()=>{position=.6;for(const listener of listeners)listener();});
  expect(cursor.style.transform).not.toBe(first);
  expect(signals).toHaveBeenCalledTimes(reads);
  signals.mockReturnValue(undefined);
  rerender(views());
  expect(container.querySelectorAll('.visual[aria-busy=true]')).toHaveLength(5);
  expect(screen.queryByText(/Waiting for the score|Reading audio|dBFS/)).toBeNull();
  expect(screen.queryByRole('img')).toBeNull();
  expect(screen.getByRole('button',{name:'Loop Waveform'})).toBeDisabled();
  expect(container.querySelectorAll('.visual-plot svg')).toHaveLength(3);
  expect(container.querySelector('.visual-cursor')).toBeNull();
  expect(listeners.size).toBe(0);
  plots().forEach((node,i)=>expect(node).toBe(slots[i]));
  rerender(views({...model,revision:'b'}));
  expect(container.querySelector('.signal-waveform')).toBeInTheDocument();
  signals.mockReturnValue(new Map([['hats',{...data,max:[1]}]]));
  rerender(views({...model,revision:'b'}));
  expect(screen.getByText('0.0 dBFS peak')).toBeVisible();
  expect(screen.getAllByRole('img')).toHaveLength(3);
  rerender(views(undefined,'snare'));
  expect(container.querySelector('.visual-plot svg')).toBeNull();
  signals.mockReturnValue(new Map([['snare','Sound unavailable']]));
  rerender(views(model,'snare'));
  expect(screen.getAllByText('Sound unavailable')).toHaveLength(3);
  expect(screen.getByRole('button',{name:'Loop Waveform'})).toBeDisabled();
});

function interactive(){
  const passage={start:8,end:12};
  let loop:LoopRange|null=passage;
  const setLoop=vi.fn((next:LoopRange|null)=>{loop=next;});
  const player={...transport,setLoop,getSnapshot:()=>({ready:true,position:8,loop,duration:20})} as unknown as Transport;
  const score={...model,durationFrames:960000,grid:{status:'ready',value:{bars:[
    {bar:4,startFrame:384000,endFrame:480000},{bar:5,startFrame:480000,endFrame:576000},
  ]}}} as unknown as Arrangement;
  vi.mocked(useSignals).mockReturnValue(new Map([['hats',data]]));
  const view=render(<TestViews score={score} player={player}/>);
  const slider=screen.getByRole('slider',{name:'Waveform loop'});
  slider.setPointerCapture=vi.fn();
  vi.spyOn(slider,'getBoundingClientRect').mockReturnValue({left:50,width:400} as DOMRect);
  return {...view,slider,setLoop,passage,player,score};
}

test('a preset edit keeps time labels and navigation in place while the score refreshes',()=>{
  const {container,player,score,rerender}=interactive();
  const timeline:Arrangement={...score,spans:[{
    kind:'section',ordinal:0,id:'riff',startFrame:0,endFrame:576000,
    startBars:{numerator:'0',denominator:'1'},endBars:{numerator:'6',denominator:'1'},
  }]};
  rerender(<TestViews score={timeline} player={player}/>);
  const lock=screen.getByRole('button',{name:'Follow playhead in Notes'});
  fireEvent.click(lock);
  const checkTimeline=()=>{
    expect(screen.getAllByText('8 s')).toHaveLength(3);
    expect(screen.getAllByText('10 s')).toHaveLength(3);
    expect(screen.getAllByText('Bar 5 of 6')).toHaveLength(3);
    expect(lock).toBeInTheDocument();
    expect(lock).toHaveAttribute('aria-pressed','true');
  };
  checkTimeline();
  rerender(<TestViews timeline={timeline} player={player}/>);
  checkTimeline();
  expect(screen.getByRole('button',{name:'Loop Riff at 0 s'})).toBeDisabled();
  expect(screen.queryByRole('slider')).toBeNull();
  expect(container.querySelector('.visual-cursor')).toBeNull();
  expect(screen.queryByText(/dBFS/)).toBeNull();
  rerender(<TestViews score={{...timeline,revision:'b'}} player={player}/>);
  checkTimeline();
  expect(screen.getByRole('button',{name:'Loop Riff at 0 s'})).toBeEnabled();
});

test('following holds a loop selection across a bar boundary and catches up on cancellation',()=>{
  const {player,score,rerender,slider,setLoop}=interactive();
  let time=8;
  const live={...player,getSnapshot:()=>({...player.getSnapshot(),position:time})};
  rerender(<TestViews score={score} player={live}/>);
  const seek=(seconds:number)=>act(()=>{time=seconds;for(const listener of listeners)listener();});
  const follow=screen.getByRole('button',{name:'Follow playhead in Waveform'});
  fireEvent.click(follow);
  fireEvent.pointerDown(slider,{pointerId:1,button:0,clientX:150});
  seek(10);
  expect(screen.getByRole('slider',{name:'Waveform loop'})).toBe(slider);
  fireEvent.pointerMove(slider,{pointerId:1,clientX:250});
  fireEvent.pointerCancel(slider,{pointerId:1});
  expect(screen.getAllByText('Bar 6 of 6')).toHaveLength(3);
  const envelope=screen.getByRole('slider',{name:'Envelope loop'});
  fireEvent.keyDown(envelope,{key:'End',shiftKey:true});
  seek(8);
  expect(screen.getAllByText('Bar 6 of 6')).toHaveLength(3);
  fireEvent.keyDown(envelope,{key:'Escape'});
  expect(screen.getAllByText('Bar 5 of 6')).toHaveLength(3);
  expect(follow).toHaveAttribute('aria-pressed','true');
  expect(setLoop).not.toHaveBeenCalled();
});

test('dragging selects the visible bar in song time, keeps the plot, and restores the previous passage',()=>{
  const {container,slider,setLoop,passage}=interactive();
  const point=(clientX:number)=>({pointerId:5,clientX,button:0});
  expect(screen.getAllByRole('slider')).toHaveLength(2);
  fireEvent.pointerDown(slider,point(350));
  fireEvent.pointerMove(slider,point(150));
  expect(container.querySelector('.loop-tint')).toHaveStyle({left:'25%',width:'50%'});
  expect(setLoop).not.toHaveBeenCalled();
  fireEvent.pointerUp(slider,point(150));
  expect(setLoop).toHaveBeenCalledExactlyOnceWith({start:8.5,end:9.5},{playFromStart:true});
  expect(vi.mocked(useSignals).mock.lastCall?.slice(3,5)).toEqual([384000,480000]);
  expect(screen.getByRole('slider',{name:'Waveform loop'})).toBe(slider);
  fireEvent.pointerDown(slider,point(250));
  fireEvent.pointerUp(slider,point(510));
  expect(setLoop).toHaveBeenLastCalledWith({start:9,end:10},{playFromStart:true});
  fireEvent.click(screen.getByRole('button',{name:'Restore previous passage for Waveform'}));
  expect(setLoop).toHaveBeenLastCalledWith(passage);
  expect(container.querySelector('.loop-tint')).toBeNull();
});

test('Loop plays the full plotted bar, expands a partial selection and restores the longer passage',()=>{
  const {slider,setLoop,passage}=interactive();
  const button=screen.getByRole('button',{name:'Loop Waveform'});
  expect(screen.getAllByText('Loop')).toHaveLength(3);
  fireEvent.click(button);
  expect(setLoop).toHaveBeenCalledExactlyOnceWith({start:8,end:10},{playFromStart:true});
  expect(button).toHaveAttribute('aria-pressed','true');
  fireEvent.pointerDown(slider,{pointerId:1,clientX:150,button:0});
  fireEvent.pointerUp(slider,{pointerId:1,clientX:250,button:0});
  expect(button).toHaveAttribute('aria-pressed','false');
  expect(setLoop).toHaveBeenLastCalledWith({start:8.5,end:9},{playFromStart:true});
  fireEvent.click(button);
  expect(setLoop).toHaveBeenLastCalledWith({start:8,end:10},{playFromStart:true});
  fireEvent.click(button);
  expect(setLoop).toHaveBeenLastCalledWith(passage);
  expect(button).toHaveAttribute('aria-pressed','false');
});

test('taps, cancelled drags and stale audio never start a loop',()=>{
  const {slider,container,rerender,player,setLoop}=interactive();
  const point=(clientX:number)=>({pointerId:1,clientX,button:0});
  fireEvent.pointerDown(slider,point(100));
  fireEvent.pointerUp(slider,point(102));
  fireEvent.pointerDown(slider,point(110));
  fireEvent.pointerMove(slider,point(330));
  fireEvent.pointerCancel(slider,point(330));
  fireEvent.pointerUp(slider,point(330));
  expect(container.querySelector('.loop-tint')).toBeNull();
  fireEvent.pointerDown(slider,point(110));
  vi.mocked(useSignals).mockReturnValue(undefined);
  rerender(<TestViews player={player}/>);
  expect(screen.queryByRole('slider')).toBeNull();
  fireEvent.pointerUp(slider,point(330));
  expect(setLoop).not.toHaveBeenCalled();
});

test('keyboard selection waits for Enter and Escape restores the original passage',()=>{
  const {slider,passage,setLoop}=interactive();
  fireEvent.keyDown(slider,{key:'End'});
  fireEvent.keyDown(slider,{key:'ArrowLeft',shiftKey:true});
  expect(setLoop).not.toHaveBeenCalled();
  fireEvent.keyDown(slider,{key:'Enter'});
  expect(setLoop).toHaveBeenLastCalledWith({start:9.96875,end:10},{playFromStart:true});
  fireEvent.keyDown(slider,{key:'Escape'});
  expect(setLoop).toHaveBeenLastCalledWith(passage);
});

function dragOn(slider:HTMLElement,from=25,to=75){
  vi.spyOn(slider,'getBoundingClientRect').mockReturnValue({left:0,width:100} as DOMRect);
  fireEvent.pointerDown(slider,{pointerId:1,button:0,clientX:from});
  fireEvent.pointerUp(slider,{pointerId:1,button:0,clientX:to});
}

test('the envelope shares the waveform selection, while frequency has no time selector',()=>{
  const {setLoop,slider}=interactive();
  expect(screen.queryByRole('slider',{name:'Spectrum loop'})).toBeNull();
  dragOn(screen.getByRole('slider',{name:'Envelope loop'}));
  expect(setLoop).toHaveBeenCalledExactlyOnceWith({start:8.5,end:9.5},{playFromStart:true});
  expect(slider.querySelector('.loop-tint')).toHaveStyle({left:'25%',width:'50%'});
});

test('the piano roll can inspect and loop the second bar without seeking',()=>{
  const {player,score,rerender,setLoop}=interactive();
  const lane=JSON.stringify(['bus','hats']);
  const withLane={...score,generation:1,parts:{lanes:[{key:lane}]}} as unknown as Arrangement;
  const notes={views:[{lane,revision:'a',generation:1,start:0,end:960000,notes:[
    {sourceId:'hats',occurrenceId:'1',onsetFrame:500000,gateEndFrame:530000,midi:48,velocity:.8},
  ]}],errors:{}} as unknown as LanePreviewState;
  rerender(<TestViews score={withLane} player={player} notes={notes}/>);
  expect(screen.getByText('No notes in this bar')).toBeVisible();
  fireEvent.click(screen.getByRole('button',{name:'Next bar for Notes'}));
  expect(vi.mocked(useSignals).mock.lastCall?.slice(3,5)).toEqual([480000,576000]);
  expect(setLoop).not.toHaveBeenCalled();
  const plot=screen.getByRole('img',{name:'1 note, MIDI 48 to 48, C3'});
  expect(plot).toBeVisible();
  expect(screen.getByTitle('C3 · MIDI 48')).toBeVisible();
  dragOn(screen.getByRole('slider',{name:'Notes loop'}),75,25);
  expect(setLoop).toHaveBeenCalledExactlyOnceWith({start:10.5,end:11.5},{playFromStart:true});
});

test('Arrangement shows authored sections before audio and keeps repeated sections distinct',()=>{
  const {player,score,rerender,setLoop,container}=interactive();
  const song={...score,spans:[
    {kind:'section',ordinal:0,id:'verse',startFrame:0,endFrame:384000},
    {kind:'section',ordinal:1,id:'chorus',startFrame:384000,endFrame:576000},
    {kind:'section',ordinal:2,id:'verse',startFrame:576000,endFrame:960000},
  ]} as unknown as Arrangement;
  const peaks=vi.fn();
  const seek=vi.fn();
  const live={...player,peaks,seek};
  rerender(<TestViews score={song} player={live}/>);
  const chorus=screen.getByRole('button',{name:'Loop Chorus at 8 s'});
  const verse=screen.getByRole('button',{name:'Loop Verse at 0 s'});
  const reprise=screen.getByRole('button',{name:'Loop Verse at 12 s'});
  expect(chorus).toHaveTextContent('2 bars');
  expect(chorus).toHaveStyle({left:'40%',width:'20%'});
  expect(chorus).toHaveAttribute('aria-pressed','true');
  expect(verse.dataset.color).toEqual(reprise.dataset.color);
  expect(chorus.dataset.color).not.toEqual(verse.dataset.color);
  expect(peaks).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button',{name:'Exit loop'}));
  expect(setLoop).toHaveBeenCalledExactlyOnceWith(null);
  expect(seek).not.toHaveBeenCalled();
  rerender(<TestViews score={{...song,grid:undefined}} player={live}/>);
  expect(container.querySelector('.section-ruler')).toBeNull();
  expect(chorus).toHaveTextContent('4 s');
  fireEvent.click(reprise);
  expect(setLoop).toHaveBeenLastCalledWith({start:12,end:20});
  expect(seek).toHaveBeenCalledWith(12);
});

test('a waveform with no previous shape explains that the sound is loading',()=>{
  vi.mocked(useSignals).mockReturnValue(undefined);
  const {rerender}=render(views(model));
  expect(screen.getByText('Loading waveform…')).toBeVisible();
  expect(screen.getByRole('button',{name:'Loop Waveform'})).toBeDisabled();
  vi.mocked(useSignals).mockReturnValue(new Map([['hats',data]]));
  rerender(views(model));
  expect(screen.queryByText('Loading waveform…')).toBeNull();
  expect(screen.getByRole('img',{name:'Stereo sample peaks'})).toBeVisible();
});

test('a Canvas edit keeps the step rulers and hints in place without exposing stale loop controls',()=>{
  const {player,score,container,rerender,setLoop}=interactive();
  function Editors({model}:{model?:Arrangement}){
    const waveform=useWaveformLoop(player,player.getSnapshot().loop);
    return <VisualProvider model={model} ready={!!model} domains={domains} waveform={waveform}
      transport={player} base="/song" notes={{views:[],errors:{}}}>
      <StepRuler title="Melody" count={8} step={2}/>
      <StepRuler title="Dynamics" count={4} step={2}/>
      <StepRuler title="Steps" count={16} step={2}/>
    </VisualProvider>;
  }
  rerender(<Editors model={score}/>);
  const rulers=()=>Array.from(container.querySelectorAll('.step-ruler'));
  const initial=rulers();
  const checkSlots=(hint:string)=>{
    expect(rulers()).toHaveLength(3);
    rulers().forEach((row,i)=>{
      expect(row).toBe(initial[i]);
      expect(Array.from(row.querySelectorAll('i'),cell=>cell.textContent))
        .toEqual(Array.from({length:[8,4,16][i]!},(_,n)=>String(n+1)));
      expect(row.querySelector('.wave-hint')).toHaveTextContent(hint);
    });
  };
  rerender(<Editors/>);
  checkSlots('Drag to loop');
  expect(screen.queryByRole('slider')).toBeNull();
  expect(container.querySelector('[data-now]')).toBeNull();
  expect(setLoop).not.toHaveBeenCalled();
  rerender(<Editors model={{...score,revision:'b'}}/>);
  checkSlots('Drag to loop');
  const melody=screen.getByRole('slider',{name:'Melody loop'});
  fireEvent.keyDown(melody,{key:'ArrowRight',shiftKey:true});
  fireEvent.keyDown(melody,{key:'Enter'});
  expect(setLoop).toHaveBeenCalledExactlyOnceWith({start:8,end:8.25},{playFromStart:true});
  rerender(<Editors/>);
  checkSlots('Drag to change loop');
  rerender(<Editors model={{...score,revision:'c'}}/>);
  checkSlots('Drag to change loop');
  expect(screen.getAllByRole('slider')).toHaveLength(3);
  expect(setLoop).toHaveBeenCalledOnce();
});

test('the step ruler selects whole columns of the current bar and keeps it through a bar change',()=>{
  const {player,score,rerender,setLoop}=interactive();
  function Editor(){
    const waveform=useWaveformLoop(player,player.getSnapshot().loop);
    return <VisualProvider model={score} ready domains={domains} waveform={waveform}
      transport={player} base="/song" notes={{views:[],errors:{}}}>
      <StepRuler title="Melody" count={8} step={0}/>
    </VisualProvider>;
  }
  rerender(<Editor/>);
  const slider=screen.getByRole('slider',{name:'Melody loop'});
  vi.spyOn(slider,'getBoundingClientRect').mockReturnValue({left:0,width:100} as DOMRect);
  fireEvent.pointerDown(slider,{pointerId:1,button:0,clientX:23});
  fireEvent.gotPointerCapture(slider,{pointerId:1});
  const old=player.getSnapshot();
  vi.spyOn(player,'getSnapshot').mockReturnValue({...old,position:10.1});
  act(()=>{for(const listener of listeners)listener();});
  fireEvent.pointerUp(slider,{pointerId:1,button:0,clientX:78});
  expect(setLoop).toHaveBeenCalledExactlyOnceWith({start:8.5,end:9.5},{playFromStart:true});
});

test('double-clicking a waveform exits the loop even when a previous passage is available',()=>{
  const {slider,setLoop}=interactive();
  fireEvent.pointerDown(slider,{pointerId:1,button:0,clientX:150});
  fireEvent.pointerUp(slider,{pointerId:1,button:0,clientX:350});
  expect(setLoop).toHaveBeenCalledWith({start:8.5,end:9.5},{playFromStart:true});
  fireEvent.doubleClick(slider);
  expect(setLoop).toHaveBeenLastCalledWith(null);
});
