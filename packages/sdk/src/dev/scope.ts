// Display projections only. An isolated Responsive session reads the same
// prepared project as playback without touching the listener's mix or cursor.
import { AudioCodeError } from "../units.js";
import { validateAdjustments } from "./mix.js";
import type { NativeDevSession } from "./native-session.js";
import { scopeSources, type CanvasLayout } from "../canvas.js";

const columns = 256;
const bands = 64;
const size = 4096;
const window = Float64Array.from({length:size}, (_,i)=>.5-.5*Math.cos(2*Math.PI*i/size));

const cos = Float64Array.from({length:size/2}, (_,i)=>Math.cos(-2*Math.PI*i/size));
const sin = Float64Array.from({length:size/2}, (_,i)=>Math.sin(-2*Math.PI*i/size));

// Hann-windowed FFT. Combine powers, never samples, across stereo channels
// so opposite-polarity material keeps its energy. Use peak holds for short hits.
function spectrum(pcm: Float32Array, rate: number) {
  const values = new Float64Array(bands);
  const real = new Float64Array(size), imag = new Float64Array(size);
  const bin = Array.from({length:size/2},(_,i)=>
    Math.floor(Math.log(i*rate/size/20)/Math.log(1000)*bands));
  const frames = pcm.length/2;
  for (let start=-size/2;start<frames;start+=size/2) {
    const power = new Float64Array(size/2);
    for(let channel=0;channel<2;channel++) {
      imag.fill(0);
      for(let i=0,j=0;i<size;i++){
        real[j]=(pcm[(start+i)*2+channel]??0)*window[i]!;
        let bit=size>>1;
        while(bit && (j&bit)){j^=bit;bit>>=1;}
        j|=bit;
      }
      for(let length=2;length<=size;length*=2) {
        const half=length/2, step=size/length;
        for(let i=0;i<half;i++) {
          const c=cos[step*i]!,s=sin[step*i]!;
          for(let a=i;a<size;a+=length) {
            const b=a+half;
            const re=c*real[b]!-s*imag[b]!,im=c*imag[b]!+s*real[b]!;
            real[b]=real[a]!-re;imag[b]=imag[a]!-im;
            real[a]=real[a]!+re;imag[a]=imag[a]!+im;
          }
        }
      }
      for(let i=1;i<power.length;i++) power[i]=power[i]!+(real[i]!**2+imag[i]!**2)/2;
    }
    for(let i=1;i<power.length;i++){
      const n=bin[i]!;
      if(n>=0 && n<bands)values[n]=Math.max(values[n]!,power[i]!);
    }
  }
  return Array.from(values,p=>Math.max(-90,Math.min(0,20*Math.log10(Math.sqrt(p)*4/size))));
}

export function projectSignal(pcm:Float32Array, rate:number) {
  const min=Array<number>(columns).fill(0),max=[...min],rms=[...min];
  const frames=pcm.length/2;
  for(let col=0;col<columns;col++){
    const a=2*Math.floor(col*frames/columns), b=2*Math.floor((col+1)*frames/columns);
    let sum=0;
    for(let i=a;i<b;i++){
      const x=pcm[i]!;
      if(!Number.isFinite(x))throw new AudioCodeError("INVALID_SESSION_FRAME","nonfinite scope sample");
      min[col]=Math.min(min[col]!,x);
      max[col]=Math.max(max[col]!,x);
      sum+=x*x;
    }
    rms[col]=Math.sqrt(sum/Math.max(1,b-a));
  }
  return {min,max,rms,spectrum:spectrum(pcm,rate)};
}

export async function inspectSignal(
  query: Record<string,unknown>, layout: CanvasLayout|undefined,
  frames:number, rate:number, open:()=>Promise<NativeDevSession>, signal:AbortSignal,
) {
  const {startFrame:start,endFrame:end,source,kind}=query;
  if (Object.keys(query).length!==4 || typeof start!=="number" || typeof end!=="number" ||
    !Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||end>frames||
    end<=start||end-start>rate*3||typeof source!=="string"||!scopeSources(layout).has(source)||
    (source==="master" ? kind!=="master" : kind==="master")) {
    throw new AudioCodeError("INVALID_COMPANION_QUERY","choose a declared Canvas sound and up to three seconds of that revision");
  }
  const adjustments=validateAdjustments(source==="master"?[]:[{kind,id:source,solo:true,trimDb:0,mute:false}],"INVALID_COMPANION_QUERY");
  const owner=await open();
  const cancel=()=>owner.kill();
  signal.addEventListener("abort",cancel,{once:true});
  try {
    signal.throwIfAborted();
    if(adjustments.length)await owner.applyMix(owner.opened.projectHash,0,adjustments);
    if(start>0)await owner.seekFrames(start);
    const pcm=new Float32Array(2*(end-start));
    let cursor=owner.opened.cursorFrame;
    while(cursor<end) {
      const stop=Math.min(end,cursor+(cursor===0?owner.opened.firstAdvanceFrames:owner.opened.maxAdvanceFrames));
      const {bytes,startFrame,endFrame}=await owner.advanceFrames(cursor,stop,signal);
      if(startFrame!==cursor || endFrame!==stop || bytes.length!==44+8*(stop-cursor) ||
        bytes.toString("ascii",36,40)!=="data" || bytes.readUInt16LE(20)!==3 || bytes.readUInt16LE(34)!==32)
        throw new AudioCodeError("INVALID_SESSION_FRAME","invalid Canvas preview WAV");
      for(let i=Math.max(start,cursor);i<stop;i++){
        const offset=44+(i-cursor)*8;
        pcm[2*(i-start)]=bytes.readFloatLE(offset);
        pcm[2*(i-start)+1]=bytes.readFloatLE(offset+4);
      }
      cursor=stop;
    }
    signal.throwIfAborted();
    return {source,kind,startFrame:start,endFrame:end,...projectSignal(pcm,rate)};
  } finally {
    signal.removeEventListener("abort",cancel);
    owner.kill();
  }
}
