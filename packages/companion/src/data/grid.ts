import type {Coordinate} from './arrangement';
export interface GridBeat {readonly beat:number;readonly frame:number;readonly quarterBeats:Coordinate}
export interface GridBar {readonly bar:number;readonly startFrame:number;readonly endFrame:number;readonly startBeats:Coordinate;readonly endBeats:Coordinate;readonly numerator:number;readonly denominator:number;readonly beats:readonly GridBeat[]}
export interface MusicalGrid {readonly bars:readonly GridBar[]}
export type GridState={readonly status:'ready';readonly value:MusicalGrid}|{readonly status:'error';readonly message:string};
const record=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const integer=(v:unknown):v is number=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0;
const rational=(v:unknown):v is Coordinate=>record(v)&&typeof v.numerator==='string'&&/^\d{1,20}$/.test(v.numerator)&&typeof v.denominator==='string'&&/^\d{1,20}$/.test(v.denominator)&&BigInt(v.denominator)>0n;
const invalid=()=>Error('The server returned invalid musical-grid metadata.');
export function validateGrid(value:unknown,hash:string,rate:number,start:number,end:number):MusicalGrid{
 if(!record(value)||value.version!=='companion-grid-v1'||value.projectHash!==hash||value.sampleRate!==rate||value.startFrame!==start||value.endFrame!==end||!Array.isArray(value.bars)||!value.bars.length||value.bars.length>2048)throw invalid();
 let previous:GridBar|undefined,count=0;
 const bars=value.bars.map(raw=>{
  if(!record(raw)||!integer(raw.bar)||raw.bar>=2**32||!integer(raw.startFrame)||!integer(raw.endFrame)||raw.endFrame<=raw.startFrame||raw.startFrame>=end||raw.endFrame<=start||!rational(raw.startBeats)||!rational(raw.endBeats)||!integer(raw.numerator)||raw.numerator<1||typeof raw.denominator!=='number'||![2,4,8,16].includes(raw.denominator)||!Array.isArray(raw.beats)||raw.beats.length!==raw.numerator)throw invalid();
  count+=raw.beats.length;if(count>16384)throw invalid();
  if(previous&&(raw.bar!==previous.bar+1||raw.startFrame!==previous.endFrame))throw invalid();
  const startFrame=raw.startFrame,endFrame=raw.endFrame;
  let last=-1;
  const beats=raw.beats.map((beat,index)=>{if(!record(beat)||beat.beat!==index+1||!integer(beat.frame)||beat.frame<startFrame||beat.frame>=endFrame||beat.frame<last||index===0&&beat.frame!==raw.startFrame||!rational(beat.quarterBeats))throw invalid();last=beat.frame;return Object.freeze({...beat,quarterBeats:Object.freeze({...beat.quarterBeats})}) as unknown as GridBeat;});
  const bar=Object.freeze({...raw,startBeats:Object.freeze({...raw.startBeats}),endBeats:Object.freeze({...raw.endBeats}),beats:Object.freeze(beats)}) as unknown as GridBar;previous=bar;return bar;
 });
 if(bars[0]!.startFrame>start||bars.at(-1)!.endFrame<end)throw invalid();return Object.freeze({bars:Object.freeze(bars)});
}
