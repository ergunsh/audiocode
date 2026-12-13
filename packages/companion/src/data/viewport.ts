export interface TimeWindow {readonly start:number;readonly end:number}
const limit=()=>Error('This viewport exceeds the 256-window metadata limit. Zoom in to inspect it.');
export function timeWindows(start:number,end:number,rate:number):readonly TimeWindow[]{
 const width=rate*60;if(Math.ceil((end-start)/width)>256)throw limit();
 const result:TimeWindow[]=[];for(let frame=start;frame<end;frame+=width)result.push({start:frame,end:Math.min(end,frame+width)});return result;
}
/** Split on display-bin boundaries; preserve exact native frame edges in every page. */
export function waveformWindows(start:number,end:number,rate:number,bins:number):readonly (TimeWindow&{readonly bins:number})[]{
 const span=end-start,maxFrames=rate*60,step=Math.max(1,Math.floor(maxFrames/span*bins));
 const edge=(index:number)=>start+Number(BigInt(index)*BigInt(span)/BigInt(bins));
 const result:(TimeWindow&{bins:number})[]=[];
 for(let first=0;first<bins;){
  let last=Math.min(bins,first+step);while(last>first&&edge(last)-edge(first)>maxFrames)last--;
  if(last===first||result.length===256)throw limit();
  result.push({start:edge(first),end:edge(last),bins:last-first});first=last;
 }
 return result;
}
