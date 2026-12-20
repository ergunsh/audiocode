import {act,render,screen} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {beforeAll,expect,test,vi} from 'vitest';
import {NoteDetail} from './NoteDetail';
import {createDomains} from '../../state/domains';
import {noteGeometry,hitNote,velocityPoints,hitVelocity} from '../../music/notes';
import type {NoteView} from '../../data/notes';
import type {Arrangement} from '../../data/arrangement';
import type {Transport} from '../../transport/scheduler.js';
const model:Arrangement={projectPath:'/p.ts',projectHash:'h',revision:'r',generation:1,sampleRate:48000,durationFrames:48000*120,parts:{nodes:[],lanes:[],edges:[]},spans:[],graphExtentFromPreparedPlan:false};
const view:NoteView={projectPath:'/p.ts',revision:'r',generation:1,lane:'p',sampleRate:48000,start:0,end:1440000,unavailableSources:[],notes:[{sourceId:'p',occurrenceId:'p@first',instrumentId:'sine',midi:60,frequencyHz:261.626,velocity:.5,onsetFrame:24000,gateEndFrame:96000,sectionCutFrame:48000,onsetBeats:{numerator:'1',denominator:'1'},gateEndBeats:{numerator:'4',denominator:'1'},onsetBars:{numerator:'1',denominator:'4'}}]};
beforeAll(()=>{window.matchMedia=vi.fn().mockImplementation(()=>({matches:false,addEventListener:vi.fn(),removeEventListener:vi.fn()}));globalThis.ResizeObserver=class{observe(){}unobserve(){}disconnect(){}};vi.spyOn(HTMLCanvasElement.prototype,'getContext').mockReturnValue(null);});
test('note geometry clips to native section boundaries and hit testing returns real occurrences',()=>{
 const geometry=noteGeometry(view,600,122,[60]),box=geometry[0]!;expect(box.x).toBe(10);expect(box.width).toBe(10);expect(hitNote(geometry,11,box.y+1)).toBe(0);expect(hitNote(geometry,1,1)).toBeNull();
});
test('accessible note data and viewport buttons change presentation without transport commands',async()=>{
 const domains=createDomains();domains.setPreferences({projects:{'/p.ts':{selection:'p',start:0,end:1440000}}});domains.notes.set({status:'ready',value:view});const transport={subscribe:()=>()=>{},getSnapshot:()=>({revision:'r',playing:false}),currentTime:()=>0,seek:vi.fn()} as unknown as Transport;
 render(<NoteDetail model={model} lane="p" domains={domains} transport={transport} retry={vi.fn()}/>);
 const user=userEvent.setup();
 expect(screen.queryByText('Note details')).toBeNull();
 expect(screen.queryByRole('table')).toBeNull();
 expect(screen.getByRole('img',{name:'Note velocities'})).toBeVisible();
 screen.getByRole('img',{name:/1 note, MIDI/}).focus();
 await user.keyboard('{ArrowRight}');
 expect(screen.getByText('Start 0.500 s')).toBeVisible();
 expect(screen.getByText('Gate 500 ms')).toBeVisible();
 expect(screen.getByText('64')).toBeVisible();
 await user.keyboard('{Escape}');
 expect(screen.getByText('1 note')).toBeVisible();
 await user.click(screen.getByLabelText('Timeline view options'));
 await user.click(screen.getByRole('button',{name:'Later timeline'}));expect(domains.preferences.getSnapshot().projects['/p.ts']).toEqual({selection:'p',start:1440000,end:2880000});await user.click(screen.getByRole('button',{name:'Fit project'}));expect(domains.preferences.getSnapshot().projects['/p.ts']).toEqual({selection:'p',start:0,end:48000*120});await user.click(screen.getByRole('button',{name:'30-second view'}));expect(domains.preferences.getSnapshot().projects['/p.ts']?.end).toBe(48000*30);expect(transport.seek).not.toHaveBeenCalled();expect(domains.listening.getSnapshot()).toBeNull();
});
test('detail reports note absence separately from errors with a keyboard reachable retry',async()=>{
 const domains=createDomains(),retry=vi.fn();domains.notes.set({status:'error',message:'Native note query exceeded bounds'});
 render(<NoteDetail model={model} lane="p" domains={domains} transport={{} as Transport} retry={retry}/>);
 expect(screen.getByRole('alert')).toHaveTextContent('Native note query exceeded bounds');await userEvent.setup().click(screen.getByRole('button',{name:'Retry notes'}));expect(retry).toHaveBeenCalledOnce();
});

test('a single pitch has chromatic context and an explicit, reversible fold',async()=>{
 const domains=createDomains();
 domains.notes.set({status:'ready',value:view});
 const transport={subscribe:()=>()=>{},getSnapshot:()=>({revision:'r',playing:false}),currentTime:()=>0} as unknown as Transport;
 render(<NoteDetail model={model} lane="p" domains={domains} transport={transport} retry={vi.fn()}/>);
 const keys=screen.getByRole('group',{name:'Pitch range'});
 const user=userEvent.setup();
 expect(keys.children).toHaveLength(9);
 expect(keys.children[4]).toHaveTextContent('C4');
 await user.click(screen.getByRole('button',{name:'Fold'}));
 expect(keys.children).toHaveLength(1);
 await user.click(screen.getByRole('button',{name:'Show all notes'}));
 expect(keys.children).toHaveLength(9);
});

test('panning keeps the selected occurrence even when the visible indices change',async()=>{
 const domains=createDomains();
 const second={...view.notes[0]!,occurrenceId:'p@second',onsetFrame:72000,sectionCutFrame:null};
 domains.notes.set({status:'ready',value:{...view,notes:[...view.notes,second]}});
 const transport={subscribe:()=>()=>{},getSnapshot:()=>({revision:'r',playing:false}),currentTime:()=>0} as unknown as Transport;
 render(<NoteDetail model={model} lane="p" domains={domains} transport={transport} retry={vi.fn()}/>);
 const user=userEvent.setup();
 screen.getByRole('img',{name:/2 notes, MIDI/}).focus();
 await user.keyboard('{End}');
 const pan=(start:number)=>act(()=>domains.setPreferences({projects:{'/p.ts':{selection:'p',start,end:start+48000}}}));
 pan(48000);
 expect(screen.getByText('Start 1.500 s')).toBeVisible();
 pan(0);
 expect(screen.queryByText('Start 0.500 s')).toBeNull();
 expect(screen.getByText('1 note')).toBeVisible();
});

test('chord velocities share an onset, while notes held from outside the window have no extra attack',()=>{
 const first=view.notes[0]!;
 const clip={...view,start:12000,end:60000,notes:[first,{...first,midi:64,velocity:1},{...first,onsetFrame:0}]};
 const boxes=noteGeometry(clip,400,120,[64,60]);
 const points=velocityPoints(clip,boxes,400,60);
 expect(points).toEqual([{index:0,x:100,y:30},{index:1,x:100,y:4}]);
 expect(hitVelocity(points,100,6)).toBe(1);
 expect(hitVelocity(points,100,31)).toBe(0);
 expect(hitVelocity(points,0,31)).toBeNull();
 const firstBeat={...view,start:first.onsetFrame};
 const attack=velocityPoints(firstBeat,noteGeometry(firstBeat,400,120,[60]),400,60);
 expect(attack[0]!.x).toBe(4);
 expect(hitVelocity(attack,4,30)).toBe(0);
});
