import './prompt.js';
import { renderCanvas } from './canvas.jsx';
import { balanceGain, sameSound } from './sound.js';

const tracks = __TRACKS__;
const play = document.querySelector('#play');
const songs = document.querySelector('.songs');
const [earlier,later] = document.querySelectorAll('.track-picker > button');
function scrollState(){
  earlier.disabled=songs.scrollLeft<1;
  later.disabled=songs.scrollLeft+songs.clientWidth>=songs.scrollWidth-1;
}
function reveal(button){
  const box=songs.getBoundingClientRect(),item=button.getBoundingClientRect();
  const delta=item.left<box.left?item.left-box.left:item.right>box.right?item.right-box.right:0;
  if(delta)songs.scrollBy({left:delta});
}
for(const [button,direction] of [[earlier,-1],[later,1]]){
  button.onclick=()=>songs.scrollBy({left:direction*songs.firstElementChild.getBoundingClientRect().width,
    behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth'});
}
songs.addEventListener('scroll',scrollState);
new ResizeObserver(()=>{
  const active=songs.querySelector('[aria-pressed=true]');
  if(active)reveal(active);
  scrollState();
}).observe(songs);
songs.addEventListener('keydown',event=>{
  const index=[...songs.children].indexOf(event.target);
  const next={ArrowLeft:index-1,ArrowRight:index+1,Home:0,End:songs.children.length-1}[event.key];
  if(next===undefined||index<0)return;
  event.preventDefault();
  const button=songs.children[next];
  button?.focus({preventScroll:true});
  button?.click();
});
const seek = document.querySelector('.demo > .deck input');
const time = document.querySelector('.demo > .deck output');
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
const scope=document.querySelector('#scope');
const soloPart=document.querySelector('.listen-solo');
const resetSound=document.querySelector('#reset-sound');
const saved=new Map();
let selected=0;
let track, section, region, slice, previous, sound, rows=[], pending='';
const player=transport(play,{
  display, status(text) {pending=text; describe();}
});
// Only display tokens from the score. Never insert source as HTML.
function baseline(){return track.variants[selected].values;}
function target(){return track.passage??track.sections[track.focus];}
function showSource(full) {
  expand.textContent = full ? 'Hide score' : 'Show score';
  music.parentElement.hidden = !full;
  expand.setAttribute('aria-expanded',String(full));
  music.replaceChildren();
  if (!full) return;
  const code = track.passage ? track.code.replace(/const initial = .*?;/,
    'const initial = { '+(track.balance?'pattern':'variation')+': '+selected+', '+Object.entries(sound).map(([k,v])=>k+': '+v).join(', ')+' };')
    : track.bank ? track.code.replace('patterns[0]!.patch','patterns['+selected+']!.patch')
    : track.code.replace('const initial = { variation: 0 };','const initial = { variation: '+selected+' };');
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
  const note=saved.has(track)?' · Saved '+track.variants[saved.get(track).index].label:'';
  message.textContent=pending || (region?'Looping ':'') + (section?.title??'') +
    (reset.disabled && sameSound(sound,baseline()) ? '' : ' · Listening mix') + note;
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
  const {start,end}=target();
  const progress=t>=start && t<end ? (t-start)/(end-start) : -1;
  scope.style.setProperty('--position',progress<0?'-100%':100*progress+'%');
  const {type}=track.panel.control;
  if(track.bank || type==='Curve'){
    const columns=document.querySelectorAll(type==='Steps'?'.steps .cell':'.sequence-column');
    const ticks=track.bank?columns.length/4:1;
    const beat=progress<0?-1:Math.floor((t-start)*track.tempo/60*ticks)%columns.length;
    columns.forEach((column,i)=>{
      if(column.hasAttribute('data-now')!==(i===beat))column.toggleAttribute('data-now',i===beat);
    });
  }
  time.textContent=clock(t)+' / '+clock(track.duration);
}
function setLoop(next){
  region=next;
  loop.setAttribute('aria-pressed',String(!!region));
  const range=slice??target();
  focus.style.left=100*range.start/track.duration+'%';
  focus.style.width=100*(range.end-range.start)/track.duration+'%';
  describe();
}
function jump(t){
  const destination=track.sections.find(s=>t<s.end)??track.sections.at(-1);
  const changed=!!slice;
  slice=null;
  setLoop(region?track.passage??destination:null);
  player.seek(t,region);
  if(changed)updatePanel();
}
loop.onclick=()=>{
  slice=null;
  setLoop(region?null:track.passage??section);
  player.seek(player.now(),region);
  updatePanel();
};
seek.oninput=()=>jump(+seek.value);
scrub.oninput=()=>jump(+scrub.value);
function mix(audition=null){
  const solo=rows.some(row=>row.solo);
  const adjusted=solo || rows.some(row=>row.mute);
  const changed=adjusted || !sameSound(sound,baseline());
  reset.disabled=!adjusted;
  soloPart.setAttribute('aria-pressed',String(rows[track.partIndex].solo));
  const levels=rows.map(({solo:selected,mute,buttons,plot})=>{
    const audible=!mute && (!solo||selected);
    buttons[0].setAttribute('aria-pressed',String(mute));
    buttons[1].setAttribute('aria-pressed',String(selected));
    plot.classList.toggle('quiet',!audible);
    return Number(audible);
  });
  describe();
  // Loop demos keep all patterns on the same clock, including the
  // currently silent ones. Other songs start with a single native master.
  const count=track.passage?0:track.variants.length;
  const values=Array(count+rows.length+track.variants.length-1).fill(0);
  const indices=rows.map((_,i)=>i===track.partIndex && selected
    ? count+rows.length+selected-1 : count+i);
  if(track.passage){
    indices.forEach((index,i)=>values[index]=levels[i]*(track.balance?balanceGain(track.balance[i],sound,baseline()):1));
    return void player.mix(values,Array.from(values.keys()),sound,audition);
  }
  if(track.bank && !sameSound(sound,baseline()))indices[track.partIndex]=values.length;
  if(changed)indices.forEach((index,i)=>values[index]=levels[i]);
  else values[selected]=1;
  void player.mix(values,changed?indices:[selected],sound,audition);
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
function updatePanel(){
  const variant=track.variants[selected];
  const favorite=saved.get(track);
  const marked=favorite?.index===selected && sameSound(favorite.sound,sound);
  save.setAttribute('aria-pressed',String(marked));
  save.querySelector('span').textContent=marked?'Saved':'Save variation';
  save.title=marked?'Remove saved variation':'Save this variation in this tab';
  [...choices.children].forEach((el,i)=>{
    el.setAttribute('aria-pressed',String(i===selected));
    el.classList.toggle('kept',i===favorite?.index);
    el.setAttribute('aria-label','Play '+track.variants[i].label+(i===favorite?.index?', saved':''));
  });
  resetSound.disabled=sameSound(sound,baseline());
  if(track.passage && !music.parentElement.hidden)showSource(true);
  renderCanvas({track,variant,sound,fetchAudio:player.fetchAudio,adjust,control:{
    selection:slice,
    select(range){
      if(!slice)previous=region;
      slice=range;
      setLoop(slice);
      player.seek(range.start,range,true);
      updatePanel();
    },
    restore(){
      if(!slice)return;
      slice=null;
      setLoop(previous);
      player.seek(player.now(),region);
      updatePanel();
    },
  }});
  describe();
}
function refreshChoice(){
  const variant=track.variants[selected];
  download.href=variant.name;
  download.querySelector('span').textContent=track.passage?'Loop WAV':'Source WAV';
  const suffix=track.passage?track.title!==variant.label:selected!==0;
  const name=track.title+(suffix?' - '+variant.label:'')+(track.passage?' loop':'');
  download.download=name+'.wav';
  download.title='Download '+variant.label+' without listening adjustments';
  download.setAttribute('aria-label','Download '+name+' WAV without listening adjustments');
  document.querySelector('#signal').setAttribute('d',wavePath(variant.peaks));
  rows[track.partIndex].plot.firstChild.setAttribute('d',wavePath(variant.part.peaks));
  showSource(expand.getAttribute('aria-expanded')==='true');
  updatePanel();
}
save.onclick=()=>{
  if(save.getAttribute('aria-pressed')==='true')saved.delete(track);
  else saved.set(track,{index:selected,sound});
  updatePanel();
};
function audition(index=track.partIndex){
  const changed=rows[index];
  changed.mute=false;
  if(rows.some(row=>row.solo))changed.solo=true;
  setLoop(slice??target());
  mix(region);
}
function adjust(patch){
  let tap;
  if(track.bank){
    const c=track.panel.control;
    if(c.type==='Steps'){
      const changed=[...patch[c.key]].filter((v,i)=>sound[c.key][i]!==v);
      if(changed.length===1)tap=Number(changed[0]);
    }else if(Object.keys(patch).length===1)tap=Object.values(patch)[0];
  }
  sound={...sound,...patch};
  audition(track.balance?.indexOf(Object.keys(patch)[0]));
  if(tap!==undefined)void player.tapNote(tap);
  updatePanel();
}
resetSound.onclick=()=>{
  sound=baseline();
  mix();
  updatePanel();
};
function setupCanvas(){
  selected=saved.get(track)?.index??track.initialChoice??0;
  sound=saved.get(track)?.sound??baseline();
  slice=previous=null;
  setLoop(track.passage??null);
  const passage=target();
  const changed=rows[track.partIndex];
  changed.plot.classList.add("target");
  const part=track.lanes[track.partIndex].label;
  document.querySelector('#instrument').textContent=track.panel.choice??part;
  soloPart.setAttribute('aria-label','Hear '+part+' alone');
  soloPart.onclick=()=>{
    const active=changed.solo;
    for(const row of rows)row.solo=false;
    changed.mute=false;
    if(active)mix();
    else {changed.solo=true;audition();}
  };
  document.querySelector('#request').textContent=track.panel.request;
  document.querySelector('.sound h3').textContent=track.panel.control.title;
  choices.setAttribute('aria-label','Play variations of '+part+' in '+passage.title);
  focus.style.top=100*track.partIndex/rows.length+'%';
  focus.style.height=100/rows.length+'%';
  channels.children[track.partIndex].classList.add('affected');
  track.sections.forEach((s,i)=>{
    if(s.start>=passage.start && s.end<=passage.end)ruler.children[i].classList.add('affected');
  });
  choices.replaceChildren();
  for(const [i,v] of track.variants.entries()){
    const option=document.createElement('button');
    option.type='button';
    option.dataset.letter=String.fromCharCode(65+i);
    option.title='Loop '+part+' in '+passage.title;
    option.textContent=v.label;
    option.onclick=()=>{
      selected=i;
      if(track.bank)sound=baseline();
      if(saved.get(track)?.index===i)sound=saved.get(track).sound;
      refreshChoice();
      audition();
    };
    choices.append(option);
  }
  const files=[...track.variants.flatMap(v=>v.preview?[v.preview]:[]),...track.lanes.map(l=>l.src),
    ...track.variants.slice(1).map(v=>v.part.src)];
  const first=track.passage?0:track.variants.length;
  player.load(track.passage?{...track,title:track.title+' loop'}:track,files,
    track.balance?[]:[first+track.partIndex,...track.variants.slice(1).map((_,i)=>first+rows.length+i)]);
  if(region)player.seek(0,region,false);
  mix();
  refreshChoice();
}
function select(next){
  reveal(songs.children[tracks.indexOf(next)]);
  if(track===next)return;
  player.stop();
  track=next;
  section=null;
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
function trackSlug(item){
  return item.title.toLowerCase().replaceAll('ı','i').replaceAll(' ','-');
}
function restoreTrack(){
  const requested=new URLSearchParams(location.search).get('track');
  select(tracks.find(item=>trackSlug(item)===requested)??tracks[0]);
}
tracks.forEach(item=>{
  const button = document.createElement('button');
  button.dataset.song=item.title;
  const label = document.createElement('b'), meta = document.createElement('span');
  label.textContent=item.title;
  const dot = document.createElement('em'), bpm = document.createElement('i');
  dot.textContent=' · ';
  bpm.textContent=item.tempo+' BPM';
  meta.append(item.genre,dot,bpm);
  button.append(label,meta);
  button.onclick=()=>{
    const url=new URL(location.href);
    url.searchParams.set('track',trackSlug(item));
    url.hash='listen';
    if(url.href!==location.href)history.pushState(null,'',url);
    select(item);
  };
  songs.append(button);
});
window.addEventListener('popstate',restoreTrack);
restoreTrack();
scrollState();
