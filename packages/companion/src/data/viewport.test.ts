import {expect,test} from 'vitest';
import {timeWindows,waveformWindows} from './viewport';
for(const rate of [44100,48000,96000])test(`full-project query windows preserve frame coverage and bounds at ${rate}`,()=>{
 const end=rate*64+1;
 expect(timeWindows(0,end,rate)).toEqual([{start:0,end:rate*60},{start:rate*60,end}]);
 const pages=waveformWindows(0,end,rate,1024);expect(pages).toHaveLength(2);expect(pages[0]!.start).toBe(0);expect(pages.at(-1)!.end).toBe(end);expect(pages[0]!.end).toBe(pages[1]!.start);expect(pages.reduce((sum,p)=>sum+p.bins,0)).toBe(1024);expect(pages.every(p=>p.end-p.start<=rate*60&&p.bins>0)).toBe(true);
 expect(()=>timeWindows(0,rate*60*257,rate)).toThrow('256-window');expect(()=>waveformWindows(0,rate*60*257,rate,1024)).toThrow('256-window');
});
