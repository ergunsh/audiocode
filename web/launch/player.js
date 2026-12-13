import './prompt.js';

const takes = __TAKES__;
const play = document.querySelector('#play');
const picker = document.querySelectorAll('.takes button');
const seek = document.querySelector('input');
const time = document.querySelector('output');
const wave = document.querySelector('#wave');
const message = document.querySelector('#message');
const score = document.querySelector('.score');
const head = document.querySelector('.playhead');
const seconds = __DURATION__;
const lanes = __LANES__;
const percent = t => (100*t/seconds) + '%';
const bar = percent(4*60/100);
score.style.setProperty('--bar', bar);
for (const label of document.querySelectorAll('.bars span')) label.style.width = bar;
for (const name of ['keys','bass','hat','snare','kick']) {
  const lane = document.createElement('div');
  lane.className = 'lane ' + name;
  const pitches = lanes[name].map(event => event[2]);
  const high = Math.max(...pitches);
  const range = high - Math.min(...pitches);
  for (const [at, duration, pitch] of lanes[name]) {
    const note = document.createElement('i');
    note.style.left = percent(at);
    note.style.width = percent(range ? duration : Math.min(duration, .11));
    if (range) note.style.top = (12 + 60*(high-pitch)/range) + '%';
    lane.append(note);
  }
  document.querySelector('.notes').append(lane);
}
let context, buffers, sources = [], start, position = 0, selected = 0, loading = false;
let frame;
seek.max = seconds;

function draw() {
  const path = takes[selected].peaks.map((h,i) => {
    const size = Math.max(2, h*.61);
    return 'M' + ((4*i+1)*takes[selected].width/960) + ' ' + (50-size) + 'v' + (2*size);
  }).join(' ');
  wave.innerHTML = '<defs><clipPath id="progress"><rect height="100"/></clipPath></defs>' +
    '<path id="signal" stroke-width="2.4" d="'+path+'"/>' +
    '<use href="#signal" clip-path="url(#progress)"/>';
  score.dataset.take = selected ? 'b' : 'a';
  display();
}
function display() {
  seek.value = position;
  head.style.left = percent(position);
  wave.querySelector('rect').setAttribute('width', 960*position/seek.max);
  time.textContent = '0:' + String(Math.floor(position)).padStart(2,'0');
}
function stop() {
  cancelAnimationFrame(frame);
  for (const {source} of sources) source.stop();
  sources = [];
  play.classList.remove('playing');
  play.setAttribute('aria-label','Play Blue Hour');
}
function tick() {
  if (!sources.length) return;
  position = Math.max(0,context.currentTime - start);
  if (position >= Number(seek.max)) { stop(); position = 0; }
  else frame = requestAnimationFrame(tick);
  display();
}
// Share one audio clock. Changing takes crossfades at the current beat.
function begin() {
  const when = context.currentTime + .02;
  start = when-position;
  sources = buffers.map((buffer,i) => {
    const source = context.createBufferSource();
    source.buffer = buffer;
    const gain = context.createGain();
    gain.gain.value = Number(i===selected);
    source.connect(gain).connect(context.destination);
    source.start(when,position);
    return {source,gain};
  });
  play.classList.add('playing');
  play.setAttribute('aria-label','Pause Blue Hour');
  frame = requestAnimationFrame(tick);
}
play.onclick = async () => {
  if (sources.length) return stop();
  if (loading) return;
  loading = true;
  try {
    context ??= new AudioContext();
    await context.resume();
    if (!buffers) {
      message.textContent = 'Loading both takes…';
      buffers = await Promise.all(takes.map(async ({name}) => {
        const response = await fetch(name);
        if (!response.ok) throw Error();
        return context.decodeAudioData(await response.arrayBuffer());
      }));
    }
    message.textContent = '';
    if (position >= Number(seek.max)) position = 0;
    begin();
  } catch {
    message.textContent = 'Could not play the takes. Check your connection and try again.';
  } finally { loading = false; }
};
picker.forEach((button,index) => button.onclick = () => {
  selected = index;
  picker.forEach((el,i) => el.setAttribute('aria-pressed',String(i===index)));
  sources.forEach(({gain},i) => gain.gain.setTargetAtTime(Number(i===index),context.currentTime,.008));
  draw();
});
seek.oninput = () => {
  const playing = sources.length > 0;
  stop();
  position = Number(seek.value);
  display();
  if (playing && position < Number(seek.max)) begin();
};
window.addEventListener('pagehide',stop);
document.querySelector('.wave').onclick = event => {
  const bounds = event.currentTarget.getBoundingClientRect();
  seek.value = (event.clientX - bounds.left) / bounds.width * seconds;
  seek.dispatchEvent(new Event('input'));
};
draw();
