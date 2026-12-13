import type {Waveform} from '../data/waveforms';
import {musicContext,token} from './canvas';
export function waveformExtrema(wave:Waveform):readonly {min:number;max:number}[]{
 return wave.channels.map(channel=>channel.reduce((extent,pair)=>({min:Math.min(extent.min,pair[0]),max:Math.max(extent.max,pair[1])}),{min:Infinity,max:-Infinity}));
}
const envelopes=new WeakMap<readonly Waveform[],readonly (readonly [number,number])[]>();
export function waveformEnvelope(sources:readonly Waveform[]):readonly (readonly [number,number])[]{
 const cached=envelopes.get(sources);if(cached)return cached;
 if(!sources.length)return [];
 const bins=sources[0]!.bins;
 const result=Array.from({length:bins},(_,index)=>{
  let min=Infinity,max=-Infinity;
  for(const source of sources)for(const channel of source.channels){min=Math.min(min,channel[index]![0]);max=Math.max(max,channel[index]![1]);}
  return Object.freeze([min,max]) as readonly [number,number];
 });
 Object.freeze(result);envelopes.set(sources,result);return result;
}
export function paintWaveformBins(ctx:CanvasRenderingContext2D,bins:readonly (readonly [number,number])[],width:number,top:number,height:number,frames?:Pick<Waveform,'start'|'end'|'binFrames'>){
 let peak=0;for(const pair of bins)peak=Math.max(peak,Math.abs(pair[0]),Math.abs(pair[1]));
 const scale=peak>0?(height-4)/(2*peak):0,center=top+height/2;
 for(let i=0;i<bins.length;i++){
  const [min,max]=bins[i]!,x=frames?.binFrames?(frames.binFrames[i]!-frames.start)/(frames.end-frames.start)*width:i/bins.length*width;
  const next=frames?.binFrames?(frames.binFrames[i+1]!-frames.start)/(frames.end-frames.start)*width:(i+1)/bins.length*width;
  ctx.fillRect(x,center-max*scale,Math.max(1,next-x),Math.max(1,(max-min)*scale));
 }
}
function setup(canvas:HTMLCanvasElement,width:number,height:number){
 const scale=Math.min(devicePixelRatio||1,2);const pixelWidth=Math.min(4096,Math.ceil(width*scale)),pixelHeight=Math.min(1024,Math.ceil(height*scale));if(canvas.width!==pixelWidth)canvas.width=pixelWidth;if(canvas.height!==pixelHeight)canvas.height=pixelHeight;
 const ctx=musicContext(canvas);ctx?.setTransform(canvas.width/Math.max(1,width),0,0,canvas.height/height,0,0);return ctx;
}
export function paintWaveform(canvas:HTMLCanvasElement,wave:Waveform,width:number,height=128){
 const ctx=setup(canvas,width,height);if(!ctx)return;
 ctx.fillStyle=token(canvas,'--timeline');ctx.fillRect(0,0,width,height);
 ctx.fillStyle=token(canvas,'--music');
 for(let channel=0;channel<2;channel++)paintWaveformBins(ctx,wave.channels[channel]!,width,channel*height/2,height/2,wave);
}
export function waveformCursor(canvas:HTMLCanvasElement,width:number,height=128){
 const ctx=setup(canvas,width,height);ctx?.clearRect(0,0,width,height);let previous=-1;
 return (fraction:number|null)=>{if(!ctx)return;const x=fraction===null?-1:Math.round(fraction*width);if(x===previous)return;previous=x;ctx.clearRect(0,0,width,height);if(x<0||x>width)return;ctx.fillStyle=token(canvas,'--primary');ctx.fillRect(x,0,2,height);};
}
