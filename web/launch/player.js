import './prompt.js';
import { renderCanvas } from './canvas.jsx';
import { balanceGain, sameSound } from './sound.js';

const tracks = __TRACKS__;
const play = document.querySelector('#play');
const songs = document.querySelector('.songs');
const seek = document.querySelector('.demo > .deck input');
const time = document.querySelector('.demo > .deck output');
const recording = document.querySelector('.recording');
const fullSeek = recording.querySelector('input');
const fullTime = recording.querySelector('output');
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
  display, status(text) {pending=text; describe();},
  beforePlay(){if(track.full)full.stop();}
});
const full=transport(document.querySelector('#full-play'),{
  beforePlay:()=>player.stop(),
  display(t){
    if(!track?.full)return;
    const {duration}=track.full;
    fullSeek.value=t;
    fullSeek.setAttribute('aria-valuetext',clock(t)+' of '+clock(duration));
    recording.querySelector('#full-progress rect').setAttribute('width',960*t/duration);
    fullTime.textContent=clock(t)+' / '+clock(duration);
  },
  status(text){if(text)fullTime.textContent=text;},
});
fullSeek.oninput=()=>full.seek(+fullSeek.value);
function setupRecording(){
  recording.hidden=!track.full;
  document.querySelector('#play + .deck-label').hidden=!track.full;
  if(!track.full)return;
  recording.querySelector('#opening').textContent=track.full.request;
  recording.querySelector('#full-signal').setAttribute('d',wavePath(track.full.peaks));
  const wav=recording.querySelector('#master-wav');
  wav.href=track.full.name;
  wav.download=track.title+'.wav';
  fullSeek.max=track.full.duration;
  full.load(track.full,[track.full.name],[]);
  // Match the headroom of the interactive loop without changing the WAV.
  void full.mix([10**(-6/20)],[0],{});
}

// Only display tokens from the score. Never insert source as HTML.
function baseline(){return track.variants[selected].values;}
function target(){return track.passage??track.sections[track.focus];}
function showSource(full) {
  expand.textContent = full ? 'Hide score' : 'Show score';
  music.parentElement.hidden = !full;
  expand.setAttribute('aria-expanded',String(full));
  music.replaceChildren();
  if (!full) return;
  const code = track.balance ? track.code.replace(/const initial = .*?;/,
    'const initial = { pattern: '+selected+', '+Object.entries(sound).map(([k,v])=>k+': '+v).join(', ')+' };')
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
  // A balance panel keeps all patterns on the same clock, including the
  // currently silent ones. Other songs start with a single native master.
  const count=track.balance?0:track.variants.length;
  const values=Array(count+rows.length+track.variants.length-1).fill(0);
  const indices=rows.map((_,i)=>i===track.partIndex && selected
    ? count+rows.length+selected-1 : count+i);
  if(track.balance){
    indices.forEach((index,i)=>values[index]=levels[i]*balanceGain(track.balance[i],sound,baseline()));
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
  if(track.balance && !music.parentElement.hidden)showSource(true);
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
  download.querySelector('span').textContent=track.full?'Loop WAV':'Source WAV';
  download.download=track.full?track.title+' - '+variant.label+' loop.wav':track.title+(selected?' - '+variant.label:'')+'.wav';
  download.title='Download '+variant.label+' without listening adjustments';
  download.setAttribute('aria-label','Download '+track.title+' '+variant.label+' WAV without listening adjustments');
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
  const first=track.variants.length;
  player.load(track.full?{...track,title:track.title+' loop'}:track,files,
    track.balance?[]:[first+track.partIndex,...track.variants.slice(1).map((_,i)=>first+rows.length+i)]);
  if(region)player.seek(0,region,false);
  mix();
  refreshChoice();
}
function select(next){
  if(track===next)return;
  player.stop();
  if(track?.full)full.stop();
  track=next;
  setupRecording();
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
