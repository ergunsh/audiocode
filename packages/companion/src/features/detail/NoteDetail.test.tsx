import {render,screen} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {beforeAll,expect,test,vi} from 'vitest';
import {NoteDetail} from './NoteDetail';
import {createDomains} from '../../state/domains';
import {noteGeometry,hitNote} from '../../music/notes';
import type {NoteView} from '../../data/notes';
import type {Arrangement} from '../../data/arrangement';
import type {Transport} from '../../transport/scheduler.js';
const model:Arrangement={projectPath:'/p.ts',projectHash:'h',revision:'r',generation:1,sampleRate:48000,durationFrames:48000*120,parts:{nodes:[],lanes:[],edges:[]},spans:[],graphExtentFromPreparedPlan:false};
const view:NoteView={projectPath:'/p.ts',revision:'r',generation:1,lane:'p',sampleRate:48000,start:0,end:1440000,unavailableSources:[],notes:[{sourceId:'p',occurrenceId:'p@first',instrumentId:'sine',midi:60,frequencyHz:261.626,velocity:.5,onsetFrame:24000,gateEndFrame:96000,sectionCutFrame:48000,onsetBeats:{numerator:'1',denominator:'1'},gateEndBeats:{numerator:'4',denominator:'1'},onsetBars:{numerator:'1',denominator:'4'}}]};
beforeAll(()=>{window.matchMedia=vi.fn().mockImplementation(()=>({matches:false,addEventListener:vi.fn(),removeEventListener:vi.fn()}));globalThis.ResizeObserver=class{observe(){}unobserve(){}disconnect(){}};vi.spyOn(HTMLCanvasElement.prototype,'getContext').mockReturnValue(null);});
test('note geometry clips to native section boundaries and hit testing returns real occurrences',()=>{
 const geometry=noteGeometry(view,642),box=geometry.boxes[0]!;expect(box.x).toBe(52);expect(box.width).toBe(10);expect(hitNote(geometry.boxes,53,box.y+1)).toBe(0);expect(hitNote(geometry.boxes,1,1)).toBeNull();
});
test('accessible note data and viewport buttons change presentation without transport commands',async()=>{
 const domains=createDomains();domains.setPreferences({projects:{'/p.ts':{selection:'p',start:0,end:1440000}}});domains.notes.set({status:'ready',value:view});const transport={subscribe:()=>()=>{},getSnapshot:()=>({revision:'r',playing:false}),currentTime:()=>0,seek:vi.fn()} as unknown as Transport;
 render(<NoteDetail model={model} lane="p" domains={domains} transport={transport} retry={vi.fn()}/>);
 const user=userEvent.setup();await user.click(screen.getByText('Note details'));
 expect(screen.getByRole('table',{name:'Effective notes'})).toBeVisible();expect(screen.getAllByText('0.500 s')).toHaveLength(2);
 screen.getByRole('button',{name:'Inspect C4 at 0.500 seconds'}).focus();await user.keyboard('{Enter}');expect(screen.getByText(/p@first · sine/)).toBeVisible();
 await user.click(screen.getByLabelText('Timeline view options'));
 await user.click(screen.getByRole('button',{name:'Later timeline'}));expect(domains.preferences.getSnapshot().projects['/p.ts']).toEqual({selection:'p',start:1440000,end:2880000});await user.click(screen.getByRole('button',{name:'Fit project'}));expect(domains.preferences.getSnapshot().projects['/p.ts']).toEqual({selection:'p',start:0,end:48000*120});await user.click(screen.getByRole('button',{name:'30-second view'}));expect(domains.preferences.getSnapshot().projects['/p.ts']?.end).toBe(48000*30);expect(transport.seek).not.toHaveBeenCalled();expect(domains.listening.getSnapshot()).toBeNull();
});
test('detail reports note absence separately from errors with a keyboard reachable retry',async()=>{
 const domains=createDomains(),retry=vi.fn();domains.notes.set({status:'error',message:'Native note query exceeded bounds'});
 render(<NoteDetail model={model} lane="p" domains={domains} transport={{} as Transport} retry={retry}/>);
 expect(screen.getByRole('alert')).toHaveTextContent('Native note query exceeded bounds');await userEvent.setup().click(screen.getByRole('button',{name:'Retry notes'}));expect(retry).toHaveBeenCalledOnce();
});
