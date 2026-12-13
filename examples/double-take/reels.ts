// Both instances receive the same two local names and the native steps.
export const tapePanel = {
  title: "Oxide tape deck",
  height: 152,
  html: `
<style>
main{position:relative;touch-action:none;user-select:none;cursor:crosshair;height:100vh;border-radius:12px;
 background:var(--soft);box-shadow:inset 0 0 0 1px var(--line);overflow:hidden}
header,footer{position:absolute;left:16px;right:16px;display:flex;justify-content:space-between;align-items:center}
header{top:12px;font-weight:600}footer{bottom:12px;color:var(--dim);font-size:12px}
svg{display:block;width:100%;height:100%;fill:none;stroke:var(--dim)}
main>*{pointer-events:none}
.spool{fill:var(--paper);stroke:var(--line)}
.pack{fill:var(--ink);opacity:.73;stroke:none}
.ring{fill:var(--paper);stroke:var(--line)}
#head{fill:var(--signal);stroke:var(--paper);stroke-width:2}
@media(max-width:350px){header,footer{left:10px;right:10px}output{font-size:11px}}
</style>
<main>
<header>Oxide<output></output></header>
<svg aria-hidden="true">
  <g id="reels"></g>
  <path id="ribbon" stroke-width="2.5"></path>
  <g id="head"><rect x="-10" y="-13" width="20" height="26" rx="6"/><path d="M-5 0h10" stroke-linecap="round"/></g>
</svg>
<footer><span>Wear →</span><span>↑ Drift</span></footer>
</main>
<script>
const deck=document.querySelector("main"), reels=document.querySelector("#reels");
const head=document.querySelector("#head"), ribbon=document.querySelector("#ribbon");
const axes=audiocode.controls[0].knobs;
const wear=axes.find(k=>k.key==="wear").values;
const drift=axes.find(k=>k.key==="drift").values;
let settings;
const pad=()=>Math.min(84,deck.clientWidth*.22);
const topY=42, travel=68;
function wheel(cx,f,r,angle){
  let marks="";
  for(let i=0;i<6;i++)marks+='<circle transform="rotate('+(i*60+angle)+')" cy="-8" r="2" fill="var(--dim)" stroke="none"/>';
  return '<g transform="translate('+cx+' 76)"><circle class="spool" r="'+r+'"/>'+
    '<circle class="pack" r="'+(14+(r-18)*f)+'"/><circle class="ring" r="13"/>'+marks+
    '<circle r="3" stroke="var(--edge)"/></g>';
}
function draw(){
  if(!settings)return;
  const w=deck.clientWidth, p=pad(), a=p*.52,r=p*.42;
  const t=wear.indexOf(settings.wear)/(wear.length-1), u=drift.indexOf(settings.drift)/(drift.length-1);
  const x=p+t*(w-2*p), y=topY+(1-u)*travel;
  reels.innerHTML=wheel(a,1-t,r,300*t)+wheel(w-a,t,r,300*t);
  let d="M"+a+" "+(76+r);
  for(let i=0;i<=120;i++){
    const z=i/120, j=a+(w-2*a)*z;
    const dist=(j-x)/(j<x?x-a:w-a-x);
    const v=y+(76+r-y)*dist*dist+Math.sin((j-x)*.105)*u*6*Math.sin(Math.PI*z);
    d+=" L"+j+" "+v;
  }
  ribbon.setAttribute("d",d);
  head.setAttribute("transform","translate("+x+" "+y+")");
  document.querySelector("output").textContent=Math.round(100*settings.wear)+"% wear · "+Math.round(100*settings.drift)+"% drift";
}
audiocode.watch(v=>{settings=v;draw()});
new ResizeObserver(draw).observe(deck);
const step=(list,x)=>list[Math.round(Math.max(0,Math.min(x,1))*(list.length-1))];
function move(e){
  if(!deck.hasPointerCapture(e.pointerId))return;
  const p=pad();
  audiocode.set({wear:step(wear,(e.clientX-p)/(deck.clientWidth-2*p)),drift:step(drift,1-(e.clientY-topY)/travel)});
}
deck.onpointerdown=e=>{deck.setPointerCapture(e.pointerId);move(e)};
deck.onpointermove=move;
</script>`,
};
