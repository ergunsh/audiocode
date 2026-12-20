import {act, fireEvent, render, screen, waitFor, within} from '@testing-library/react';
import {afterEach, beforeEach, expect, test, vi} from 'vitest';
import {validSpec} from '../../../sdk/src/canvas';
import {elements, elementsIn, examples, samples} from './catalog';
import {Playground} from './Playground';

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({matches:false,addEventListener:vi.fn(),removeEventListener:vi.fn()}));
});

afterEach(() => {
  vi.unstubAllGlobals();
  history.replaceState(null,'','/');
  localStorage.clear();
  vi.restoreAllMocks();
});

test('each catalog entry represents a distinct SDK element and validates in a Canvas', () => {
  expect(new Set(examples.map(e => e.id)).size).toBe(examples.length);
  const host = elements.find(e => e.id==='Slider')!.spec;
  for (const {id,group,name,spec} of elements) {
    const view = group==='Views';
    expect(validSpec(view ? {...host,layout:{type:'Stack',children:['mix',spec.layout]}} : spec),id).toBe(true);
    if (group==='Controls') expect(spec.controls[0]?.type).toBe(name);
    else expect(JSON.stringify(spec.layout)).toContain('"type":"'+name+'"');
  }
});

test('gallery renders production editors and plots with isolated values and local loops', () => {
  const request = vi.spyOn(globalThis,'fetch');
  render(<Playground/>);
  expect(screen.getAllByRole('article')).toHaveLength(elements.length);
  expect(screen.getByRole('img',{name:'Stereo sample peaks'})).toBeVisible();
  expect(screen.getByRole('img',{name:/8 notes/})).toBeVisible();
  const loop = screen.getByRole('button',{name:'Loop Stereo peaks'});
  fireEvent.click(loop);
  expect(loop).toHaveAttribute('aria-pressed','true');
  fireEvent.click(loop);
  expect(loop).toHaveAttribute('aria-pressed','false');
  const panel = within(screen.getByRole('article',{name:'Panel · Controls'}));
  expect(panel.getByTitle('Mix presets')).toHaveAttribute('sandbox','allow-scripts');
  expect(panel.getByRole('slider')).toHaveAttribute('aria-valuetext','35 %');
  const buttons = within(screen.getByRole('article',{name:/Button ·/}));
  const mix = buttons.getByRole('slider');
  fireEvent.click(buttons.getByText('Washed out'));
  expect(mix).toHaveAttribute('aria-valuetext','90 %');
  expect(within(screen.getByRole('article',{name:/Slider ·/})).getByRole('slider')).toHaveAttribute('aria-valuetext','35 %');
  fireEvent.click(buttons.getByLabelText('Reset Button'));
  expect(buttons.getByRole('slider')).toHaveAttribute('aria-valuetext','15 %');
  expect(request).not.toHaveBeenCalled();
});

test('sample layouts validate as complete SDK specs and cover the entire element catalog', () => {
  for (const sample of samples) expect(validSpec(sample.spec),sample.name).toBe(true);
  expect(new Set(samples.flatMap(sample => elementsIn(sample.spec)))).toEqual(new Set(elements));
});

test('Keys & drums keeps local edits when expanding the compact roll beside other controls', () => {
  history.replaceState(null,'','#score');
  const {container} = render(<Playground/>);
  expect(screen.getByText('Tape delay')).toBeVisible();
  expect(screen.getByText('Hi-hat pattern')).toBeVisible();
  expect(screen.queryByLabelText('Note velocity')).toBeNull();
  expect(screen.queryByTitle('C5 · MIDI 72')).toBeNull();
  const note = screen.getByRole('button',{name:'C♯5 · 2.1.3'});
  fireEvent.click(note);
  fireEvent.keyDown(note,{key:'ArrowRight'});
  fireEvent.click(screen.getByLabelText('Expand piano roll'));
  expect(note).toHaveAccessibleName('C♯5 · 2.1.4');
  expect(screen.getByLabelText('Note velocity')).toHaveValue('93');
  fireEvent.click(screen.getByLabelText('Collapse piano roll'));
  expect(container.querySelector('.score-details')).toBeNull();
  expect(note).toHaveAccessibleName('C♯5 · 2.1.4');
});

test('Score preview keeps exact pitches and timing when folding', () => {
  history.replaceState(null,'','#score');
  const {container} = render(<Playground/>);
  fireEvent.click(screen.getByLabelText('Expand piano roll'));
  const click = (name:string)=>fireEvent.click(screen.getByRole('button',{name}));
  expect(screen.getByRole('link',{name:'Score preview'})).toHaveAttribute('aria-current','page');
  const note = screen.getByRole('button',{name:'C♯5 · 2.1.3'});
  fireEvent.click(note);
  expect(screen.getByTitle('C♯5 · MIDI 73')).toHaveAttribute('data-selected','true');
  expect(note).toHaveStyle({left:'56.25%',width:'6.25%'});
  const details = container.querySelector('.score-details');
  expect(details).toHaveTextContent('554.37 Hz');
  expect(details).toHaveTextContent('Length 0.5 beats');
  expect(details).toHaveTextContent('Velocity 93');
  expect(screen.getByTitle('C5 · MIDI 72')).toBeVisible();
  click('Fold');
  expect(screen.queryByTitle('C5 · MIDI 72')).toBeNull();
  expect(note).toHaveAttribute('aria-pressed','true');
  expect(note).toHaveStyle({left:'56.25%',width:'6.25%'});
  click('Velocity');
  expect(container.querySelector('.score-velocity')).toBeNull();
});

test('Score edits snap to sixteenths, preserve chords and undo a whole drag at once', () => {
  history.replaceState(null,'','#score');
  const {container} = render(<Playground/>);
  fireEvent.click(screen.getByLabelText('Expand piano roll'));
  const grid = container.querySelector<HTMLElement>('.score-grid')!;
  grid.setPointerCapture = vi.fn();
  vi.spyOn(grid,'getBoundingClientRect').mockReturnValue({left:0,top:0,width:960,height:400} as DOMRect);
  const pointer = {pointerId:1,button:0,clientX:5,clientY:10};
  fireEvent.pointerDown(grid,pointer);
  fireEvent.pointerMove(grid,{...pointer,clientX:35});
  fireEvent.pointerMove(grid,{...pointer,clientX:65});
  fireEvent.pointerUp(grid,{...pointer,clientX:65});
  const note = screen.getByRole('button',{name:'D5 · 1.1.1'});
  expect(note).toHaveStyle({width:'9.375%'});
  expect(screen.getByRole('button',{name:'F♯4 · 1.1.1'})).toBeVisible();
  fireEvent.click(screen.getByLabelText('Undo'));
  expect(note).not.toBeInTheDocument();
  fireEvent.click(screen.getByLabelText('Redo'));
  const restored = screen.getByRole('button',{name:'D5 · 1.1.1'});
  fireEvent.keyDown(restored,{key:'ArrowDown'});
  fireEvent.keyDown(restored,{key:'ArrowRight'});
  fireEvent.keyDown(restored,{key:'ArrowRight',shiftKey:true});
  expect(restored).toHaveAccessibleName('C♯5 · 1.1.2');
  expect(restored).toHaveStyle({left:'3.125%',width:'12.5%'});
  fireEvent.change(screen.getByLabelText('Note velocity'),{target:{value:'71'}});
  expect(container.querySelector('.score-details')).toHaveTextContent('Velocity 71');
  fireEvent.keyDown(restored,{key:'Delete'});
  expect(restored).not.toBeInTheDocument();
  fireEvent.keyDown(grid,{key:'z',metaKey:true});
  expect(screen.getByRole('button',{name:'C♯5 · 1.1.2'})).toBeVisible();
  fireEvent.click(screen.getByLabelText('Reset notes'));
  expect(screen.queryByRole('button',{name:'C♯5 · 1.1.2'})).toBeNull();
});

test('Grid scroll changes pitches, horizontal gestures pan, and Show all notes restores both axes', () => {
  history.replaceState(null,'','#score');
  const {container} = render(<Playground/>);
  const grid = container.querySelector('.score-grid')!;
  const wheel = {cancelable:true,deltaY:-32};
  expect(fireEvent.wheel(grid,{...wheel,deltaX:90})).toBe(true);
  expect(fireEvent.wheel(grid,{...wheel,shiftKey:true})).toBe(true);
  expect(screen.queryByTitle('E5 · MIDI 76')).toBeNull();
  expect(fireEvent.wheel(grid,wheel)).toBe(false);
  expect(screen.getByTitle('E5 · MIDI 76')).toBeVisible();
  fireEvent.wheel(grid,{...wheel,metaKey:true});
  const track = container.querySelector('.score-track')!;
  expect(track).not.toHaveStyle({width:'100%'});
  fireEvent.click(screen.getByLabelText('Show all notes'));
  expect(track).toHaveStyle({width:'100%'});
  expect(screen.queryByTitle('E5 · MIDI 76')).toBeNull();
  expect(screen.getByTitle('G3 · MIDI 55')).toBeVisible();
});

test('The ruler seeks within a beat after zooming and panning, with beat starts for keyboard activation', () => {
  history.replaceState(null,'','#score');
  const {container} = render(<Playground/>);
  const beat = screen.getByLabelText('Seek to beat 5');
  const playhead = container.querySelector('.score-playhead');
  vi.spyOn(beat,'getBoundingClientRect').mockReturnValue({left:-50,width:400} as DOMRect);
  fireEvent.click(beat,{clientX:250,detail:1});
  expect(playhead).toHaveStyle({left:'59.375%'});
  fireEvent.click(beat,{detail:0});
  expect(playhead).toHaveStyle({left:'50%'});
});

test('Zoom buttons and modified wheel zoom the clip without taking over regular scrolling', () => {
  history.replaceState(null,'','#score');
  const {container} = render(<Playground/>);
  fireEvent.click(screen.getByLabelText('Expand piano roll'));
  const track = container.querySelector('.score-track')!;
  const wheel = {deltaY:-100,cancelable:true};
  expect(fireEvent.wheel(track,wheel)).toBe(true);
  expect(track).toHaveStyle({width:'100%'});
  fireEvent.click(screen.getByLabelText('Zoom in'));
  expect(track).toHaveStyle({width:'200%'});
  fireEvent.click(screen.getByLabelText('Zoom out'));
  expect(track).toHaveStyle({width:'100%'});
  for (const modifier of [{metaKey:true},{ctrlKey:true}]) {
    expect(fireEvent.wheel(track,{...wheel,...modifier})).toBe(false);
    expect(track).not.toHaveStyle({width:'100%'});
    fireEvent.click(screen.getByLabelText('Fit both bars'));
    expect(track).toHaveStyle({width:'100%'});
  }
});

test('Score preview highlights playing notes only in the grid and loops after two bars', () => {
  vi.useFakeTimers();
  try {
    history.replaceState(null,'','#score');
    const {container} = render(<Playground/>);
    const active = ()=>{
      expect(container.querySelector('.score-key[data-active]')).toBeNull();
      return Array.from(container.querySelectorAll('.score-note[data-active=true]'),note=>note.textContent).sort();
    };
    fireEvent.click(screen.getByText('Animate'));
    expect(active()).toEqual(['B3','D4','F♯4']);
    fireEvent.click(screen.getByRole('button',{name:'Seek to beat 5'}));
    expect(active()).toEqual(['A3','B4','D4','F♯4']);
    act(()=>{vi.advanceTimersByTime(2100);});
    expect(active()).toEqual(['B3','D4','F♯4']);
    fireEvent.click(screen.getByText('Pause'));
    expect(active()).toEqual([]);
  } finally { vi.useRealTimers(); }
});

test('Loop indicators shares the preview clock across the rulers, plots, tracks and player', () => {
  vi.stubGlobal('ResizeObserver',class {observe(){} disconnect(){}});
  const request = vi.spyOn(globalThis,'fetch');
  history.replaceState(null,'','#loops');
  const {container} = render(<Playground/>);
  const button = (name:string) => screen.getByRole('button',{name});
  const slider = (name:string) => screen.getByRole('slider',{name});
  const highlight = (parent:string) => container.querySelector(parent+' .loop-tint');
  expect(screen.getByRole('link',{name:'Loop indicators'})).toHaveAttribute('aria-current','page');
  expect(button('Partial bar')).toHaveAttribute('aria-pressed','true');
  expect(button('Full bar for Waveform')).toHaveTextContent('Full bar');
  expect(button('Exit loop for Envelope')).toHaveTextContent('Exit loop');
  expect(container.querySelector('.meter .loop-caption')).toHaveTextContent('0.5–1.5 s');
  for (const parent of ['.visual-sections','.interactive-ruler','.pg-tracks','.meter']) {
    expect(highlight(parent)).toHaveStyle({left:'6.25%',width:'12.5%'});
  }
  for (const name of ['Steps editor','Curve editor','Piano roll editor','Waveform','Envelope','Piano roll']) {
    expect(slider(name+' loop').querySelector('.loop-tint')).toHaveStyle({left:'25%',width:'50%'});
  }
  fireEvent.click(button('Full bar for Waveform'));
  expect(button('One bar')).toHaveAttribute('aria-pressed','true');
  expect(slider('Envelope loop').querySelector('.loop-tint')).toHaveStyle({left:'0%',width:'100%'});
  fireEvent.click(button('Exit loop for Envelope'));
  expect(button('Off')).toHaveAttribute('aria-pressed','true');
  fireEvent.click(button('Whole song'));
  expect(container.querySelector('.loop-tint')).toBeNull();
  expect(screen.getByRole('status')).toHaveTextContent('Loop · Whole song');
  expect(button('Exit playback loop')).toHaveAttribute('aria-pressed','true');
  fireEvent.click(button('Two bars'));
  expect(highlight('.pg-tracks')).toHaveStyle({left:'25%',width:'50%'});
  expect(slider('Waveform loop')).toHaveAttribute('aria-valuemin','2');
  expect(slider('Waveform loop')).toHaveAttribute('aria-valuemax','4');
  fireEvent.click(button('One bar'));
  expect(button('Exit loop for Waveform')).toHaveAttribute('aria-pressed','true');
  fireEvent.click(button('Off'));
  expect(container.querySelector('.loop-tint')).toBeNull();
  fireEvent.click(button('Loop Chorus at 4 s'));
  expect(highlight('.meter')).toHaveStyle({left:'50%',width:'25%'});
  const player = slider('Song position');
  vi.spyOn(player,'getBoundingClientRect').mockReturnValue({left:0,width:400} as DOMRect);
  fireEvent.pointerDown(player,{pointerId:1,button:0,clientX:100});
  fireEvent.pointerUp(player,{pointerId:1,button:0,clientX:300});
  expect(button('Two bars')).toHaveAttribute('aria-pressed','true');
  expect(screen.getByRole('status')).toHaveTextContent('Loop · 2–6 s');
  fireEvent.click(button('Partial bar'));
  expect(screen.getByRole('status')).toHaveTextContent('Loop · 0.5–1.5 s');
  expect(request).not.toHaveBeenCalled();
});

test('bar navigation links the three inspectors and leaves playback alone until Loop is clicked',async()=>{
  vi.stubGlobal('ResizeObserver',class {observe(){} disconnect(){}});
  history.replaceState(null,'','#loops');
  const {container}=render(<Playground/>);
  const button=(name:string)=>screen.getByRole('button',{name});
  const player=screen.getByRole('slider',{name:'Song position'});
  const check=(bar:number,section:string)=>{
    const sources=Array.from(container.querySelectorAll('.plot-source'),node=>node.textContent);
    expect(sources).toEqual(['Master mix','Room','Lead'].map(source=>source+' · '+section));
    expect(screen.getAllByText('Bar '+bar+' of 4')).toHaveLength(3);
    for(const title of ['Waveform','Envelope','Piano roll']){
      const slider=screen.getByRole('slider',{name:title+' loop'});
      expect(slider).toHaveAttribute('aria-valuemin',String((bar-1)*2));
      expect(slider).toHaveAttribute('aria-valuemax',String(bar*2));
    }
  };
  check(1,'Intro');
  expect(button('Previous bar for Waveform')).toBeDisabled();
  fireEvent.click(button('Two bars'));
  check(2,'Verse');
  const shapes=()=>Array.from(container.querySelectorAll('.visual-plot svg'),node=>node.innerHTML);
  const before=shapes();
  fireEvent.click(button('Next bar for Waveform'));
  check(3,'Chorus');
  shapes().forEach((shape,i)=>expect(shape).not.toEqual(before[i]));
  fireEvent.click(button('Next bar for Envelope'));
  check(4,'Outro');
  expect(button('Next bar for Piano roll')).toBeDisabled();
  expect(player).toHaveAttribute('aria-valuenow','2');
  expect(button('Two bars')).toHaveAttribute('aria-pressed','true');
  fireEvent.click(button('Follow playhead in Piano roll'));
  check(2,'Verse');
  fireEvent.click(button('Next bar for Piano roll'));
  fireEvent.click(button('Loop Piano roll'));
  expect(screen.getByRole('status')).toHaveTextContent('Loop · 4–6 s');
  expect(player).toHaveAttribute('aria-valuenow','4');
  fireEvent.click(button('Restore previous passage for Waveform'));
  expect(button('Two bars')).toHaveAttribute('aria-pressed','true');
  check(2,'Verse');
  fireEvent.click(button('Next bar for Envelope'));
  fireEvent.click(button('Previous bar for Envelope'));
  check(2,'Verse');
  vi.spyOn(player,'getBoundingClientRect').mockReturnValue({left:0,width:80} as DOMRect);
  fireEvent.pointerDown(player,{pointerId:1,button:0,clientX:50});
  fireEvent.pointerUp(player,{pointerId:1,button:0,clientX:50});
  await waitFor(()=>expect(player).toHaveAttribute('aria-valuenow','5'));
  check(2,'Verse');
  fireEvent.click(button('Follow playhead in Waveform'));
  check(3,'Chorus');
});

test('Playhead follows playback across all three plots until toggled off or browsed manually',()=>{
  vi.stubGlobal('ResizeObserver',class {observe(){} disconnect(){}});
  vi.useFakeTimers();
  try {
    history.replaceState(null,'','#loops');
    render(<Playground/>);
    const click=(name:string)=>fireEvent.click(screen.getByRole('button',{name}));
    const check=(bar:number,following:boolean)=>{
      expect(screen.getAllByText('Bar '+bar+' of 4')).toHaveLength(3);
      expect(screen.getAllByRole('button',{name:/Follow playhead in/,pressed:following})).toHaveLength(3);
      for(const name of ['Waveform','Envelope','Piano roll']){
        expect(screen.getByRole('slider',{name:name+' loop'})).toHaveAttribute('aria-valuemin',String((bar-1)*2));
      }
    };
    const advance=(ms:number)=>act(()=>{vi.advanceTimersByTime(ms);});
    click('Two bars');
    check(2,false);
    click('Follow playhead in Envelope');
    check(2,true);
    click('Animate');
    advance(2100);
    check(3,true);
    advance(2000);
    check(2,true);
    click('Follow playhead in Piano roll');
    advance(2000);
    check(2,false);
    click('Follow playhead in Waveform');
    check(3,true);
    click('Previous bar for Envelope');
    check(2,false);
    expect(screen.getByRole('button',{name:'Two bars'})).toHaveAttribute('aria-pressed','true');
  }finally{vi.useRealTimers();}
});

test('selecting the whole piano roll loops just the inspected bar', () => {
  vi.stubGlobal('ResizeObserver',class {observe(){} disconnect(){}});
  history.replaceState(null,'','#loops');
  const {container} = render(<Playground/>);
  const roll = screen.getByRole('slider',{name:'Piano roll loop'});
  fireEvent.keyDown(roll,{key:'Home'});
  fireEvent.keyDown(roll,{key:'End',shiftKey:true});
  expect(roll.querySelector('.loop-tint')).toHaveStyle({width:'100%'});
  fireEvent.keyDown(roll,{key:'Enter'});
  expect(container.querySelector('.meter .loop-tint')).toHaveStyle({left:'0%',width:'25%'});
  expect(screen.getByRole('button',{name:'One bar'})).toHaveAttribute('aria-pressed','true');
  expect(screen.getByRole('status')).toHaveTextContent('Loop · 0–2 s');
});

test('Arrangement renders the bar ruler and section lengths without any audio', () => {
  history.replaceState(null,'','#ArrangementView');
  render(<Playground/>);
  const button = (name:string) => screen.getByRole('button',{name});
  const editor = screen.getByLabelText('Example JSON') as HTMLTextAreaElement;
  const original = editor.value;
  const plot = button('Loop Intro at 0 s').parentElement!;
  expect(plot.querySelectorAll('.section-ruler>div')).toHaveLength(12);
  expect(plot.querySelectorAll('.section-ruler i')).toHaveLength(36);
  expect(button('Loop Intro at 0 s')).toHaveTextContent('2 bars');
  expect(button('Loop Chorus at 12 s')).toHaveTextContent('4 bars');
  expect(screen.queryByRole('group',{name:'Compare Arrangement designs'})).toBeNull();
  expect(screen.queryByRole('button',{name:/^(Current|Tracks|Waveform)$/})).toBeNull();
  fireEvent.click(button('Loop Chorus at 12 s'));
  expect(screen.getByRole('status')).toHaveTextContent('Loop · 12–20 s');
  expect(button('Loop Chorus at 12 s')).toHaveAttribute('aria-pressed','true');
  fireEvent.click(button('Exit loop'));
  expect(screen.getByRole('status')).toHaveTextContent('Whole song · 24 s');
  expect(button('Loop Chorus at 12 s')).toHaveAttribute('aria-pressed','false');
  expect(editor.value).toBe(original);
});

test('Arrangement uses one range highlight for clicks, drag previews and completed loops', () => {
  history.replaceState(null,'','#ArrangementView');
  render(<Playground/>);
  const chorus = screen.getByRole('button',{name:'Loop Chorus at 12 s'});
  const plot = chorus.parentElement!;
  vi.spyOn(plot,'getBoundingClientRect').mockReturnValue({left:0,width:240} as DOMRect);
  const range = () => {
    const highlights = plot.querySelectorAll('.loop-tint');
    expect(highlights).toHaveLength(1);
    return highlights[0]!;
  };
  fireEvent.click(chorus);
  const clicked = range();
  expect(clicked).toHaveStyle({left:'50%'});
  const position = clicked.getAttribute('style');
  const point = (clientX:number) => ({button:0,pointerId:1,clientX});
  fireEvent.pointerDown(chorus,point(120));
  fireEvent.pointerMove(chorus,point(180));
  expect(range()).toHaveStyle({left:'50%',width:'25%'});
  fireEvent.pointerUp(chorus,point(200));
  expect(range().getAttribute('style')).toBe(position);
  expect(screen.getByRole('status')).toHaveTextContent('Loop · 12–20 s');
  fireEvent.pointerDown(plot,point(0));
  fireEvent.pointerUp(plot,point(240));
  expect(plot.querySelector('.loop-tint')).toBeNull();
  expect(screen.getByRole('status')).toHaveTextContent('Loop · Whole song');
});

test('Arrangement exits section and dragged loops without rewinding the playhead', () => {
  history.replaceState(null,'','#ArrangementView');
  render(<Playground/>);
  const chorus = screen.getByRole('button',{name:'Loop Chorus at 12 s'});
  const plot = chorus.parentElement!;
  const cursor = () => plot.querySelector('.visual-cursor')?.getAttribute('style');
  const wholeSong = () => {
    expect(screen.queryByRole('button',{name:'Exit loop'})).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('Whole song');
    expect(plot.querySelector('.loop-tint')).toBeNull();
  };
  fireEvent.click(chorus);
  const start = cursor();
  fireEvent.click(chorus);
  wholeSong();
  expect(cursor()).toBe(start);
  vi.spyOn(plot,'getBoundingClientRect').mockReturnValue({left:0,width:240} as DOMRect);
  fireEvent.pointerDown(chorus,{button:0,pointerId:1,clientX:150});
  fireEvent.pointerUp(chorus,{button:0,pointerId:1,clientX:50});
  expect(screen.getByRole('status')).toHaveTextContent('Loop · 5–15 s');
  const selection = cursor();
  expect(selection).not.toBe(start);
  fireEvent.click(screen.getByRole('button',{name:'Exit loop'}));
  wholeSong();
  expect(cursor()).toBe(selection);
  fireEvent.click(chorus);
  expect(screen.getByRole('button',{name:'Exit loop'})).toBeVisible();
  fireEvent.keyDown(chorus,{key:'Escape'});
  wholeSong();
  expect(chorus).toHaveAttribute('aria-pressed','false');
});

test('percussion layer and Solo remain separate actions within the shared outline', () => {
  history.replaceState(null,'','#MultiSelect');
  render(<Playground/>);
  const solo = screen.getByRole('button',{name:'Solo Kick'});
  const layer = screen.getByRole('button',{name:'Kick'});
  expect(layer.closest('.texture')).toContainElement(solo);
  fireEvent.click(solo);
  expect(layer).toHaveAttribute('aria-pressed','true');
  expect(solo).toHaveAttribute('aria-pressed','true');
  fireEvent.click(solo);
  expect(layer).toHaveAttribute('aria-pressed','true');
  fireEvent.click(layer);
  expect(solo).toBeDisabled();
});

test('the layouts gallery supports presets, linked displays and lookup by element type', () => {
  history.replaceState(null,'','#layouts');
  render(<Playground/>);
  expect(screen.getAllByRole('article')).toHaveLength(samples.length);
  expect(screen.getAllByRole('button',{name:'Loop Intro at 0 s'})).toHaveLength(2);
  const room = within(screen.getByRole('article',{name:/Room presets ·/}));
  fireEvent.click(room.getByText('Distant choir'));
  expect(room.getByLabelText('Reverb mix')).toHaveAttribute('aria-valuetext','80 %');
  expect(room.getByLabelText('Cutoff')).toHaveAttribute('aria-valuenow','3');
  const eq = within(screen.getByRole('article',{name:/Three-band EQ ·/}));
  const plot = eq.getByRole('img').querySelector('path')!;
  const previous = plot.getAttribute('d');
  fireEvent.click(eq.getByText('Warm'));
  expect(plot.getAttribute('d')).not.toBe(previous);
  fireEvent.change(screen.getByLabelText('Find a layout'),{target:{value:'PianoRoll'}});
  expect(screen.getAllByRole('article')).toHaveLength(1);
  expect(screen.getByRole('link',{name:'PianoRoll view'})).toHaveAttribute('href','#PianoRollView');
  expect(screen.getByRole('link',{name:'PianoRoll control'})).toHaveAttribute('href','#PianoRoll');
  expect(screen.getByRole('img',{name:/7 notes/})).toBeVisible();
  fireEvent.change(screen.getByLabelText('Pitch 4'),{target:{value:'2'}});
  expect(screen.getByRole('img',{name:/8 notes/})).toBeVisible();
});

test('focused layouts have editable JSON and navigate independently of individual elements', () => {
  history.replaceState(null,'','#DrumsAndBass');
  render(<Playground/>);
  expect(screen.getByRole('link',{name:'Next layout'})).toHaveAttribute('href','#MelodyWriter');
  expect(screen.getByRole('link',{name:'Previous layout'})).toHaveAttribute('href','#TapeDelay');
  const editor = screen.getByLabelText('Example JSON') as HTMLTextAreaElement;
  expect(validSpec(JSON.parse(editor.value))).toBe(true);
  fireEvent.change(editor,{target:{value:editor.value.replace('Kick waveform','Drum hits')}});
  fireEvent.click(screen.getByText('Apply JSON'));
  expect(screen.getByText('Drum hits')).toBeVisible();
});

test('inspection rejects invalid specs, applies edits, and retains them through filtering', () => {
  history.replaceState(null,'','#Decay');
  render(<Playground/>);
  const editor = screen.getByLabelText('Example JSON') as HTMLTextAreaElement;
  const edited = editor.value.replace('Kick length','Kick tail');
  fireEvent.change(editor,{target:{value:'{}'}});
  fireEvent.click(screen.getByText('Apply JSON'));
  expect(screen.getByRole('alert')).toBeVisible();
  fireEvent.change(editor,{target:{value:edited}});
  fireEvent.click(screen.getByText('Apply JSON'));
  expect(screen.getByLabelText('Kick tail')).toBeVisible();
  const search = screen.getByLabelText('Find an element');
  fireEvent.change(search,{target:{value:'PianoRoll'}});
  expect(screen.getAllByRole('article')).toHaveLength(2);
  fireEvent.change(search,{target:{value:'Decay'}});
  expect(screen.getByLabelText('Kick tail')).toBeVisible();
});

test('feedback stays local and distinguishes the two PianoRoll elements across reloads', ({onTestFinished}) => {
  // jsdom does not implement the modal dialog API.
  const prototype = HTMLDialogElement.prototype;
  if (!prototype.showModal) {
    prototype.showModal = function () { this.open = true; };
    onTestFinished(() => { Reflect.deleteProperty(prototype,'showModal'); });
  }
  const first = render(<Playground/>);
  const roll = within(screen.getByRole('article',{name:'PianoRoll · Views'}));
  fireEvent.click(roll.getByLabelText('Note on PianoRoll'));
  fireEvent.change(screen.getByRole('textbox',{name:'PianoRoll · Views'}),{target:{value:'Check the cursor'}});
  first.unmount();
  render(<Playground/>);
  fireEvent.click(screen.getByText('Notes 1'));
  expect(screen.getByRole('textbox',{name:'PianoRoll · Views'})).toHaveValue('Check the cursor');
  expect(screen.queryByRole('textbox',{name:'PianoRoll · Controls'})).toBeNull();
});

test('The key ruler browses and edits pitches beyond the clip without changing time zoom', () => {
  history.replaceState(null,'','#score');
  const {container} = render(<Playground/>);
  const ruler = screen.getByRole('group',{name:'Pitch range'});
  const grid = container.querySelector<HTMLElement>('.score-grid')!;
  grid.setPointerCapture = vi.fn();
  vi.spyOn(grid,'getBoundingClientRect').mockReturnValue({left:0,top:0,width:960,height:187} as DOMRect);
  expect(fireEvent.wheel(ruler,{deltaY:-32,cancelable:true})).toBe(false);
  expect(screen.getByTitle('E5 · MIDI 76')).toBeVisible();
  fireEvent.keyDown(ruler,{key:'PageUp'});
  expect(screen.getByTitle('E6 · MIDI 88')).toBeVisible();
  const pointer = {pointerId:1,button:0,clientX:5,clientY:4};
  fireEvent.pointerDown(grid,pointer);
  fireEvent.pointerUp(grid,pointer);
  expect(screen.getByLabelText('E6 · 1.1.1')).toBeVisible();
  fireEvent.keyDown(ruler,{key:'PageDown'});
  expect(screen.queryByLabelText('E6 · 1.1.1')).toBeNull();
  fireEvent.doubleClick(ruler);
  expect(screen.getByLabelText('E6 · 1.1.1')).toBeVisible();
  expect(screen.getByTitle('G3 · MIDI 55')).toBeVisible();
  const rows = ruler.childElementCount;
  expect(fireEvent.wheel(grid,{altKey:true,deltaY:-100,cancelable:true})).toBe(false);
  expect(ruler.childElementCount).toBeLessThan(rows);
  expect(container.querySelector('.score-track')).toHaveStyle({width:'100%'});
  fireEvent.wheel(ruler,{deltaY:5000});
  expect(screen.getByTitle('C-1 · MIDI 0')).toBeVisible();
  fireEvent.wheel(ruler,{deltaY:-5000});
  expect(screen.getByTitle('G9 · MIDI 127')).toBeVisible();
});
