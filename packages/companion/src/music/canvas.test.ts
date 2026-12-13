import {describe,expect,it,vi} from 'vitest';
import {playheadPainter} from './arrangement';
import {waveformCursor} from './waveforms';
import {token} from './canvas';

describe('retained music canvas buffers',()=>{
 it('resolves a palette once per canvas and refreshes it when the system changes scheme',()=>{
  const media={matches:false};
  vi.stubGlobal('matchMedia',()=>media);
  const style=vi.spyOn(window,'getComputedStyle').mockImplementation(()=>({color:media.matches?'white':'black'} as CSSStyleDeclaration));
  try{
   const first=document.createElement('canvas'),second=document.createElement('canvas');
   expect(token(first,'--primary')).toBe('black');
   token(first,'--grid');token(first,'--primary');token(second,'--primary');
   expect(style).toHaveBeenCalledTimes(3);
   media.matches=true;
   expect(token(first,'--primary')).toBe('white');
   expect(style).toHaveBeenCalledTimes(4);
  }finally{style.mockRestore();vi.unstubAllGlobals();}
 });
 for(const kind of ['arrangement','waveform'] as const)it(`${kind} reuses its buffer and clears the previous playhead on recreation`,()=>{
  const canvas=document.createElement('canvas');
  const width=vi.spyOn(canvas,'width','set'),height=vi.spyOn(canvas,'height','set');
  const ctx={setTransform:vi.fn(),clearRect:vi.fn(),fillRect:vi.fn(),beginPath:vi.fn(),moveTo:vi.fn(),lineTo:vi.fn(),stroke:vi.fn(),fillStyle:'',strokeStyle:'',lineWidth:1};
  vi.spyOn(canvas,'getContext').mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
  const create=(size:number)=>kind==='arrangement'?playheadPainter(canvas,size):waveformCursor(canvas,size);
  create(800)(.5);
  expect(kind==='arrangement'?ctx.stroke:ctx.fillRect).toHaveBeenCalled();
  width.mockClear();height.mockClear();ctx.clearRect.mockClear();
  const replacement=create(800);
  expect(width).not.toHaveBeenCalled();expect(height).not.toHaveBeenCalled();
  expect(ctx.clearRect).toHaveBeenCalledWith(0,0,800,kind==='arrangement'?352:128);
  replacement(null);
  create(900);
  expect(width).toHaveBeenCalledOnce();expect(height).not.toHaveBeenCalled();
 });
});
