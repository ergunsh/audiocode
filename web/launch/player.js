import './prompt.js';

const tracks = __TRACKS__;
const play = document.querySelector('#play');
const songs = document.querySelector('.songs');
const seek = document.querySelector('.wave input');
const time = document.querySelector('output');
const message = document.querySelector('#message');
const expand = document.querySelector('.code-head button');
const music = document.querySelector('#music code');
import { transport,clock } from './transport.js';
const reset=document.querySelector('#reset');
const loop=document.querySelector('#loop');
const download=document.querySelector('#download');
const ruler=document.querySelector('.ruler');
const plots=document.querySelector('.plots');
const channels=document.querySelector('.channels');
const cursor=document.querySelector('.cursor');
const scrub=document.querySelector('.parts input');
const choices=document.querySelector('.choices');
const save=document.querySelector('.save');
const focus=document.querySelector('.focus');
const saved=new Map();
let selected=0;
let track, section, cycling, rows=[], pending='';
const player=transport(play,{
  display, status(text) {pending=text; describe();}
});

// Only display tokens from the score. Never insert source as HTML.
function showSource(full) {
  expand.textContent = full ? 'Hide score' : 'Show score';
  music.parentElement.hidden = !full;
  expand.setAttribute('aria-expanded',String(full));
  music.replaceChildren();
  if (!full) return;
  const code = track.code.replace('const initial = { variation: 0 };','const initial = { variation: '+selected+' };');
  const tokens = /\/\/[^\n]*|"[^"\n]*"|`[^`]*`|\b(?:const|export|default|import|from)\b|\b\w+(?=\()/g;
  let offset = 0;
  for (const match of code.matchAll(tokens)) {
    const part = document.createElement('span');
    const text = part.textContent = match[0];
    part.className = text.startsWith('//') ? 'comment' : /^["`]/.test(text) ? 'string'
      : code[match.index+text.length]==='(' ? 'call' : 'keyword';
    music.append(code.slice(offset,match.index),part);
    offset=match.index+text.length;
  }
  music.append(code.slice(offset));
  music.parentElement.scrollTo(0,0);
}
expand.onclick = () => showSource(expand.getAttribute('aria-expanded') !== 'true');
function describe(){
  if(!track)return;
  const note=saved.has(track)?' · Saved '+track.variants[saved.get(track)].label:'';
  message.textContent=pending || (cycling?'Looping ':'') + (section?.title??'') +
    (reset.disabled ? '' : ' · Listening mix') + note;
}
function display(t){
  if(!track)return;
  const next=track.sections.find(s=>t<s.end)??track.sections.at(-1);
  if(section!==next){
    section=next;
    [...ruler.children].forEach((el,i)=>el.setAttribute('aria-current',String(track.sections[i]===next)));
    describe();
  }
  seek.value=scrub.value=t;
  for(const slider of [seek,scrub])slider.setAttribute('aria-valuetext',clock(t)+' of '+clock(track.duration));
  document.querySelector('#progress rect').setAttribute('width',960*t/track.duration);
  cursor.style.left=(100*t/track.duration)+'%';
  time.textContent=clock(t)+' / '+clock(track.duration);
}
function jump(t){
  const destination=track.sections.find(s=>t<s.end)??track.sections.at(-1);
  player.seek(t,cycling?destination:null);
}
loop.onclick=()=>{
  cycling=!cycling;
  loop.setAttribute('aria-pressed',String(cycling));
  player.seek(player.now(),cycling?section:null);
  describe();
};
seek.oninput=()=>jump(+seek.value);
scrub.oninput=()=>jump(+scrub.value);
function mix(audition=null){
  const solo=rows.some(row=>row.solo);
  const changed=solo || rows.some(row=>row.mute);
  reset.disabled=!changed;
  const levels=rows.map(({solo:selected,mute,buttons,plot})=>{
    const audible=!mute && (!solo||selected);
    buttons[0].setAttribute('aria-pressed',String(mute));
    buttons[1].setAttribute('aria-pressed',String(selected));
    plot.classList.toggle('quiet',!audible);
    return Number(changed&&audible);
  });
  describe();
  // The masters come first, then the five original parts. Each additional
  // choice needs just one replacement part when the listener is mixing.
  const count=track.variants.length;
  const values=Array(count+rows.length+count-1).fill(0);
  const indices=rows.map((_,i)=>i===track.partIndex && selected
    ? count+rows.length+selected-1 : count+i);
  if(changed)indices.forEach((index,i)=>values[index]=levels[i]);
  else values[selected]=1;
  void player.mix(values,changed?indices:[selected],audition);
}
reset.onclick=()=>{
  rows.forEach(row=>{row.mute=row.solo=false;});
  mix();
};
function wavePath(peaks){
  return peaks.map((value,i)=>{
    const height=Math.max(.35,value*.47);
    return 'M'+(4*i+1)+' '+(50-height)+'v'+(height*2);
  }).join(' ');
}
function lane({label,peaks}){
  const controls=document.createElement('div'),name=document.createElement('span');
  name.textContent=label;
  controls.append(name);
  channels.append(controls);
  const plot=document.createElementNS('http://www.w3.org/2000/svg','svg');
  plot.setAttribute('viewBox','0 0 '+(peaks.length*4)+' 100');
  plot.setAttribute('preserveAspectRatio','none');
  const path=document.createElementNS(plot.namespaceURI,'path');
  path.setAttribute('d',wavePath(peaks));
  plot.append(path);
  plots.append(plot);
  const row={plot,buttons:[],solo:false,mute:false};
  for(const key of ['mute','solo']){
    const b=document.createElement('button');
    b.textContent=key[0].toUpperCase();
    b.title=(key==='mute'?'Mute ':'Solo ')+label;
    b.setAttribute('aria-label',b.title);
    b.setAttribute('aria-pressed','false');
    b.onclick=()=>{
      row[key]=!row[key];
      if(row[key])row[key==='mute'?'solo':'mute']=false;
      mix();
    };
    controls.append(b);
    row.buttons.push(b);
  }
  return row;
}
function refreshChoice(){
  const variant=track.variants[selected];
  const marked=saved.get(track)===selected;
  save.setAttribute('aria-pressed',String(marked));
  save.querySelector('span').textContent=marked?'Saved':'Save variation';
  save.title=marked?'Remove saved variation':'Save this variation in this tab';
  [...choices.children].forEach((el,i)=>{
    el.setAttribute('aria-pressed',String(i===selected));
    el.classList.toggle('kept',i===saved.get(track));
    el.setAttribute('aria-label','Play '+track.variants[i].label+(i===saved.get(track)?', saved':''));
  });
  download.href=variant.name;
  download.download=track.title+(selected?' - '+variant.label:'')+'.wav';
  download.title='Download '+variant.label+' without listening adjustments';
  download.setAttribute('aria-label','Download '+track.title+' '+variant.label+' WAV');
  document.querySelector('#signal').setAttribute('d',wavePath(variant.peaks));
  rows[track.partIndex].plot.firstChild.setAttribute('d',wavePath(variant.part.peaks));
  showSource(expand.getAttribute('aria-expanded')==='true');
  describe();
}
save.onclick=()=>{
  if(saved.get(track)===selected)saved.delete(track);
  else saved.set(track,selected);
  refreshChoice();
};
function setupCanvas(){
  selected=saved.get(track)??0;
  const passage=track.sections[track.focus];
  const changed=rows[track.partIndex];
  changed.plot.classList.add("target");
  const part=track.lanes[track.partIndex].label;
  document.querySelector('#request').textContent=track.request;
  choices.setAttribute('aria-label','Play variations of '+part+' in '+passage.title);
  focus.style.top=100*track.partIndex/rows.length+'%';
  focus.style.height=100/rows.length+'%';
  focus.style.left=100*passage.start/track.duration+'%';
  focus.style.width=100*(passage.end-passage.start)/track.duration+'%';
  channels.children[track.partIndex].classList.add('affected');
  ruler.children[track.focus].classList.add('affected');
  choices.replaceChildren();
  for(const [i,v] of track.variants.entries()){
    const option=document.createElement('button');
    option.type='button';
    option.title='Loop '+part+' in '+passage.title;
    option.textContent=v.label;
    option.onclick=()=>{
      selected=i;
      cycling=true;
      loop.setAttribute('aria-pressed','true');
      changed.mute=false;
      if(rows.some(row=>row.solo))changed.solo=true;
      refreshChoice();
      mix(passage);
    };
    choices.append(option);
  }
  const files=[...track.variants.map(v=>v.preview),...track.lanes.map(l=>l.src),
    ...track.variants.slice(1).map(v=>v.part.src)];
  player.load(track.title,track.duration,files,files.map((_,i)=>Number(i===selected)));
  refreshChoice();
}
function select(next){
  if(track===next)return;
  player.stop();
  track=next;
  section=null;
  cycling=false;
  reset.disabled=true;
  loop.setAttribute('aria-pressed','false');
  [...songs.children].forEach((el,i)=>el.setAttribute('aria-pressed',String(tracks[i]===track)));
  seek.max=scrub.max=track.duration;
  seek.setAttribute('aria-label',track.title+' position');
  channels.replaceChildren();
  plots.replaceChildren();
  ruler.replaceChildren();
  for(const [i,s] of track.sections.entries()){
    const btn=document.createElement('button');
    btn.title=s.title+' · '+clock(s.start);
    btn.textContent=s.title;
    btn.setAttribute('aria-label','Jump to '+s.title);
    btn.style.width=100*((track.sections[i+1]?.start??track.duration)-s.start)/track.duration+'%';
    btn.onclick=()=>jump(s.start);
    ruler.append(btn);
    const line=document.createElement('i');
    line.style.left=100*s.start/track.duration+'%';
    plots.append(line);
  }
  rows=track.lanes.map(lane);
  setupCanvas();
}
tracks.forEach(item=>{
  const button = document.createElement('button');
  const label = document.createElement('b'), meta = document.createElement('span');
  label.textContent=item.title;
  const dot = document.createElement('em'), bpm = document.createElement('i');
  dot.textContent=' · ';
  bpm.textContent=item.tempo+' BPM';
  meta.append(item.genre,dot,bpm);
  button.append(label,meta);
  button.onclick=()=>select(item);
  songs.append(button);
});
select(tracks[0]);
