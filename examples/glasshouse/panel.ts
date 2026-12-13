// Use the companion's palette. The standard knobs remain the keyboard alternative.
export const panel = {
  title: "Glasshouse resonance field",
  height: 186,
  html: `
<style>
main{position:relative;height:100vh;overflow:hidden;touch-action:none;cursor:crosshair;user-select:none;
  background:var(--soft);border-radius:14px;box-shadow:inset 0 0 0 1px var(--line)}
header,footer{position:absolute;left:20px;right:20px;display:flex;justify-content:space-between;align-items:center;pointer-events:none}
header{top:14px;font-weight:600}
footer{bottom:13px;font-size:12px;color:var(--dim)}
svg{display:block;width:100%;height:100%;pointer-events:none;fill:none;stroke:var(--dim)}
.handle{position:absolute;transform:translate(-50%,-50%);pointer-events:none;width:12px;height:12px;
  background:var(--signal);border:3px solid var(--paper);border-radius:50%;box-shadow:0 0 0 1px var(--signal)}
@media(max-width:440px){header,footer{left:12px;right:12px}output{font-size:11px}}
</style>
<main>
  <header>Resonance<output></output></header>
  <svg aria-hidden="true"></svg><span class="handle"></span>
  <footer><span>Pitch →</span><span>↑ Ring</span></footer>
</main>
<script>
const field=document.querySelector('main'), svg=document.querySelector('svg');
const handle=document.querySelector('.handle'), readout=document.querySelector('output');
const [pitch,ring]=audiocode.controls[0].knobs.map(k=>k.values);
const strings=Array.from({length:21},()=>{
  const path=document.createElementNS(svg.namespaceURI,'path');
  svg.appendChild(path);
  return path;
});
let values;
function draw(){
  const w=field.clientWidth,h=field.clientHeight;
  if(!w||!h)return;
  const x=22+(w-44)*pitch.indexOf(values.pitch)/(pitch.length-1);
  const y=h-48-(h-96)*ring.indexOf(values.ring)/(ring.length-1);
  handle.style.left=x+'px';
  handle.style.top=y+'px';
  readout.textContent=values.pitch+' Hz  /  '+Math.round(values.ring*100)+'%';
  // Keep the selected string under the handle even at the ends of its range.
  strings.forEach((path,i)=>{
    const z=(i-10)/10;
    let d='';
    for(let j=0;j<=w+2;j+=2){
      const a=(j-x)/w, center=Math.exp(-a*a*32);
      const wave=Math.sin(a*values.pitch*.21+z*2.7)*Math.exp(-a*a*14)*values.mix*18;
      const v=h/2+z*(38-27*center)+wave+(y-h/2)*center;
      d+=(j?'L':'M')+j+' '+v.toFixed(2);
    }
    path.setAttribute('d',d);
    path.style.opacity=i===10 ? 1 : .16+values.light*.32;
  });
}
audiocode.watch(v=>{ values=v;draw(); });
new ResizeObserver(draw).observe(field);
const index=(n,list)=>list[Math.round(Math.max(0,Math.min(1,n))*(list.length-1))];
function move(e){
  if (!field.hasPointerCapture(e.pointerId))return;
  audiocode.set({pitch:index((e.clientX-22)/(field.clientWidth-44),pitch),
    ring:index(1-(e.clientY-48)/(field.clientHeight-96),ring)});
}
field.onpointerdown=e=>{field.setPointerCapture(e.pointerId);move(e)};
field.onpointermove=move;
</script>`,
};
