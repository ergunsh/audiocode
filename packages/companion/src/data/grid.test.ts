import {expect,test} from 'vitest';
import {validateGrid} from './grid';
const q=(n:number)=>({numerator:String(n),denominator:'1'});
const bar={bar:0,startFrame:0,endFrame:96000,startBeats:q(0),endBeats:q(4),numerator:4,denominator:4,beats:[0,1,2,3].map(i=>({beat:i+1,frame:i*24000,quarterBeats:q(i)}))};
const page={version:'companion-grid-v1',projectHash:'hash',sampleRate:48000,startFrame:1,endFrame:96000,bars:[bar]};
test('grid validation retains enclosing native boundaries and rejects holes, forged identity and malformed clocks',()=>{
 const grid=validateGrid(page,'hash',48000,1,96000);expect(grid.bars[0]!.beats[2]!.frame).toBe(48000);expect(Object.isFrozen(grid.bars[0]!.beats[0]!.quarterBeats)).toBe(true);
 for(const patch of [{projectHash:'old'},{sampleRate:44100},{startFrame:0},{bars:[]},{bars:Array(2049).fill(bar)},{bars:[{...bar,startFrame:2}]},{bars:[{...bar,endFrame:95999}]},{bars:[{...bar,denominator:'4'}]},{bars:[{...bar,beats:[...bar.beats.slice(0,3),{...bar.beats[3],frame:96000}]}]},{bars:[{...bar,beats:bar.beats.slice(1)}]},{bars:[bar,bar]}])expect(()=>validateGrid({...page,...patch},'hash',48000,1,96000)).toThrow();
});
