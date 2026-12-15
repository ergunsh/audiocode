import {render,screen} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {beforeAll,expect,test,vi} from 'vitest';
import {WaveformDetail} from './WaveformDetail';
import {createDomains} from '@/state/domains';
import type {Arrangement} from '@/data/arrangement';
import type {Transport} from '@/transport/scheduler.js';
const model:Arrangement={projectPath:'p',projectHash:'h',revision:'r',generation:1,sampleRate:48000,durationFrames:48000,parts:{nodes:[{key:'c',kind:'clip',id:'c',origins:[{kind:'authored',authoredId:'c'}],audiblePath:true,directToMaster:true}],lanes:[{key:'c',role:'part',sources:['c'],noteData:'unavailable'}],edges:[]},spans:[],graphExtentFromPreparedPlan:false};
beforeAll(()=>{window.matchMedia=vi.fn().mockImplementation(()=>({matches:false,addEventListener:vi.fn(),removeEventListener:vi.fn()}));globalThis.ResizeObserver=class{observe(){}unobserve(){}disconnect(){}};vi.spyOn(HTMLCanvasElement.prototype,'getContext').mockReturnValue(null);});
test('waveform error recovery is keyboard accessible and cannot be mistaken for silence',async()=>{
 const domains=createDomains(),retry=vi.fn();domains.waveforms.set({views:[],errors:{c:'Source history exceeded the waveform bound'}});
 render(<WaveformDetail model={model} lane="c" domains={domains} transport={{} as Transport} retry={retry}/>);
 expect(screen.getByRole('alert')).toHaveTextContent('Source history exceeded');expect(screen.queryByText('Silence in this range.')).toBeNull();screen.getByRole('button',{name:'Retry waveforms'}).focus();await userEvent.setup().keyboard('{Enter}');expect(retry).toHaveBeenCalledOnce();
});
test('real zero extrema expose silence and source-signal semantics as readable text',()=>{
 const domains=createDomains();domains.waveforms.set({views:[{projectPath:'p',revision:'r',generation:1,lane:'c',start:0,end:48000,sources:[{kind:'clip',sourceId:'c',identity:'sha256:'+'a'.repeat(64),pcmHash:'sha256:'+'b'.repeat(64),sampleRate:48000,start:0,end:48000,bins:1,channels:[[[0,0]],[[0,0]]]}]}],errors:{}});
 render(<WaveformDetail model={model} lane="c" domains={domains} transport={{subscribe:()=>()=>{},getSnapshot:()=>({revision:'r'}),currentTime:()=>0} as unknown as Transport} retry={vi.fn()}/>);
 expect(screen.getByText('Silence in this range.')).toBeVisible();expect(screen.getByText(/L 0.0000 to 0.0000/)).toBeVisible();expect(screen.getByText(/Authored signal before bus routing/)).toBeVisible();
});
