import {render,screen} from '@testing-library/react';
import {expect,test,vi} from 'vitest';
import type {Arrangement} from '@/data/arrangement';
import type {Domains} from '@/state/domains';
import type {Transport} from '@/transport/scheduler.js';
import {useSignals,type Signal} from './signals';
import {Visual,VisualProvider} from './Visuals';

vi.mock('./signals',()=>({useSignals:vi.fn()}));

const model={revision:'a',sampleRate:48000,durationFrames:96000,spans:[],parts:{lanes:[]}} as unknown as Arrangement;
const domains={canvasOverview:{set:vi.fn()}} as unknown as Domains;
const transport={getSnapshot:()=>({position:.4,loop:null,duration:2})} as unknown as Transport;
const data:Signal={min:[-.25],max:[.5],rms:[.125],spectrum:[-20]};

function views(score?:Arrangement,source='hats'){
  return <VisualProvider model={score} ready={!!score} domains={domains}
    transport={transport} base="/song" notes={{views:[],errors:{}}}>
    <Visual view={{type:'Waveform',source}}/>
    <Visual view={{type:'Envelope',source}}/>
    <Visual view={{type:'Spectrum',source}}/>
    <Visual view={{type:'Arrangement'}}/>
    <Visual view={{type:'PianoRoll',source}}/>
  </VisualProvider>;
}

test('a pending score keeps every plot slot and hides prior readings and playheads',()=>{
  const signals=vi.mocked(useSignals);
  signals.mockReturnValue(new Map([['hats',data]]));
  const {container,rerender}=render(views(model));
  const plots=()=>Array.from(container.querySelectorAll('.visual-plot,.visual-sections,.visual-scale'));
  const slots=plots();
  expect(slots).toHaveLength(8);
  expect(screen.getAllByRole('img')).toHaveLength(3);
  expect(screen.getByText('-6.0 dBFS peak')).toBeVisible();
  expect(container.querySelectorAll('.visual-cursor')).toHaveLength(2);
  signals.mockReturnValue(undefined);
  rerender(views());
  expect(container.querySelectorAll('.visual[aria-busy=true]')).toHaveLength(5);
  expect(screen.queryByText(/Waiting for the score|Reading audio|dBFS/)).toBeNull();
  expect(screen.queryByRole('img')).toBeNull();
  expect(container.querySelectorAll('.visual-plot svg')).toHaveLength(3);
  expect(container.querySelector('.visual-cursor')).toBeNull();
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
});
