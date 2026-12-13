import './prompt.js';

const tracks = __TRACKS__;
const play = document.querySelector('#play');
const songs = document.querySelector('.songs');
const seek = document.querySelector('.wave input');
const time = document.querySelector('output');
const message = document.querySelector('#message');
const expand = document.querySelector('.code-head button');
const music = document.querySelector('#music code');
const audio = new Audio();
audio.preload = 'none';
let track, frame, loading = false;
const clock = t => Math.floor(t/60)+':'+String(Math.floor(t%60)).padStart(2,'0');

// Only display tokens from the score. Never insert source as HTML.
function showSource(full) {
  expand.textContent = full ? 'Hide score' : 'Show score';
  music.parentElement.hidden = !full;
  expand.setAttribute('aria-expanded',String(full));
  music.replaceChildren();
  if (!full) return;
  const code = track.code;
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
function display(t) {
  seek.value = t;
  document.querySelector('#progress rect').setAttribute('width', 960*t/track.duration);
  time.textContent = clock(t)+' / '+clock(track.duration);
  seek.setAttribute('aria-valuetext',time.textContent);
}
function tick() {
  display(audio.currentTime);
  if (!audio.paused) frame=requestAnimationFrame(tick);
}
function state(playing) {
  play.classList.toggle('playing', playing);
  play.setAttribute('aria-label',(playing?'Pause ':'Play ')+track.title);
  cancelAnimationFrame(frame);
  if (playing) tick();
}
function select(next) {
  if (track===next) return;
  audio.pause();
  audio.removeAttribute('src');
  audio.load();
  track=next;
  message.textContent='';
  loading=false;
  state(false);
  [...songs.children].forEach((el,i)=>el.setAttribute('aria-pressed',String(tracks[i]===track)));
  seek.max=track.duration;
  seek.setAttribute('aria-label',track.title+' position');
  document.querySelector('#signal').setAttribute('d',track.peaks.map((h,i)=>{
    const size = Math.max(2,h*.54);
    return 'M'+(4*i+1)+' '+(50-size)+'v'+(2*size);
  }).join(' '));
  display(0);
  showSource(expand.getAttribute('aria-expanded') === 'true');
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
play.onclick=async()=>{
  if (!audio.paused) return audio.pause();
  if (loading) return;
  const requested=track;
  loading=true;
  message.textContent='';
  try {
    if (!audio.hasAttribute('src') || audio.error) audio.src=track.name;
    audio.currentTime=+seek.value>=track.duration ? 0 : +seek.value;
    await audio.play();
  } catch (error) {
    if (track===requested && error.name!=='AbortError') message.textContent='Could not load this song. Try again.';
  } finally { if(track===requested) loading=false; }
};
audio.onplaying=()=>state(true);
audio.onpause=()=>state(false);
audio.onended=()=>display(0);
seek.oninput=()=>{
  const seconds=Number(seek.value);
  if (audio.hasAttribute('src')) audio.currentTime=seconds;
  display(seconds);
};
window.addEventListener('pagehide',()=>audio.pause());
select(tracks[0]);
