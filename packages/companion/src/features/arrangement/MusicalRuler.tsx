import {beatLines} from '@/music/beat-grid';
import type {MusicalGrid} from '@/data/grid';
/** Bounded DOM labels; the native grid remains the authority for later snapping. */
export function MusicalRuler({grid,start,end,rate,width}:{grid:MusicalGrid;start:number;end:number;rate:number;width:number}){
 const fits=(frame:number)=>(end-frame)/(end-start)*width>=Math.max(22,width*.02);
 const visible=grid.bars.filter(bar=>bar.startFrame>=start&&fits(bar.startFrame));
 const stride=Math.max(1,Math.ceil(visible.length/Math.max(1,Math.min(8,Math.floor(width/72)))));
 const markers=visible.filter((_,index)=>index%stride===0).map(bar=>({bar:bar.bar,frame:bar.startFrame,signature:`${bar.numerator}/${bar.denominator}`}));
 const beats=beatLines(grid,start,end,width,40).filter(line=>!line.strong&&fits(line.frame));
 return <div className="musical-ruler" style={{width,flex:'0 0 auto'}} aria-label="Native bar ruler">{markers.map((mark,index)=><span key={mark.bar} style={{left:`${(mark.frame-start)/(end-start)*100}%`,transform:index===0?'none':'translateX(-50%)'}} title={`Bar ${mark.bar+1}, beat 1 · ${mark.signature} · ${(mark.frame/rate).toFixed(3)} seconds`}><strong>{mark.bar+1}</strong><small>{(mark.frame/rate).toFixed(2)} s</small></span>)}{beats.map(mark=><span className="beat-label" key={`${mark.bar}-${mark.beat}`} style={{left:`${(mark.frame-start)/(end-start)*100}%`}} title={`Bar ${mark.bar+1}, beat ${mark.beat}`}><strong>{mark.bar+1}.{mark.beat}</strong></span>)}</div>;
}
