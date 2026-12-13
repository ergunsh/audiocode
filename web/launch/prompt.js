const tabs = [...document.querySelectorAll('[role=tab]')];
const panel = document.querySelector('#prompt');
const copy = document.querySelector('#copy');
const feedback = document.querySelector('#feedback');
const agent = document.querySelector('select');
// Keep the default portable. Explicit local rehearsal can point to the
// loopback server and its private archive override.
const local = location.hostname === '127.0.0.1' && new URLSearchParams(location.search).get('local') === '1';
const source = local ? location.origin : 'ergunsh/audiocode';
const ideas = [
  'Make me a late-night house track with warm bass, soft drums and a glassy melody.',
  'Score a 4 AM runway show with a heavy techno kick, deep rumble and icy synths.',
  'Make jazz house for a snowy morning with swung drums, warm keys and muted brass.',
  'Write a 9/8 wedding dance with clarinet and trumpet trading lines over a tuba.',
  'Score a sunrise at sea with rippling harp, felt piano and slow strings.',
];
const controls = document.querySelector('.examples');
const rotate = document.querySelector('#rotate-ideas');
const motion = matchMedia('(prefers-reduced-motion: reduce)');
const line = document.createElement('span');
line.className = 'ideas';
const brief = document.createElement('span');
brief.id = 'brief';
brief.textContent = ideas[0];
line.append(brief);
for (const idea of ideas) {
  const size = document.createElement('span');
  size.dataset.idea = idea;
  size.setAttribute('aria-hidden', 'true');
  line.append(size);
}
let index = 0, rotation, timer;

function schedule() {
  clearTimeout(rotation);
  if (controls.hidden || rotate.classList.contains('paused') || document.hidden) return;
  rotation = setTimeout(() => {
    const selection = getSelection();
    if (panel.matches(':hover, :focus') || copy.matches(':hover, :focus') ||
        (!selection.isCollapsed && selection.containsNode(panel, true))) schedule();
    else changeIdea(1);
  }, 7000);
}
function changeIdea(step) {
  feedback.textContent = '';
  index = (index + step + ideas.length) % ideas.length;
  brief.textContent = ideas[index];
  if (!motion.matches) brief.animate([
    { opacity: 0, transform: 'translateY('+step*5+'px)' },
    { opacity: 1, transform: 'translateY(0)' },
  ], { duration: 360, easing: 'ease-out' });
  schedule();
}
function pause(value) {
  rotate.classList.toggle('paused', value);
  rotate.ariaLabel = rotate.title = value ? 'Resume ideas' : 'Pause ideas';
  schedule();
}
document.querySelector('#previous-idea').onclick = () => changeIdea(-1);
document.querySelector('#next-idea').onclick = () => changeIdea(1);
rotate.onclick = () => pause(!rotate.classList.contains('paused'));
motion.addEventListener('change', () => pause(motion.matches));
document.addEventListener('visibilitychange', schedule);
pause(motion.matches);

function copyText() {
  const command = panel.querySelector('code').textContent;
  return agent.hidden ? panel.textContent.replace(command, '`' + command + '`') : command;
}

function selectTab(tab) {
  clearTimeout(timer);
  feedback.textContent = '';
  for (const item of tabs) {
    item.setAttribute('aria-selected', String(item === tab));
    item.tabIndex = item === tab ? 0 : -1;
  }
  const chat = tab.id === 'agent';
  const install = chat && !local;
  const command = 'npx skills ' + (install ? 'add ' : 'use ') + source;
  agent.hidden = chat;
  controls.hidden = !chat;
  panel.setAttribute('aria-labelledby', tab.id);
  const code = document.createElement('code');
  code.textContent = chat ? command : command + ' --agent ' + agent.value;
  if (install) panel.replaceChildren(line, ' Open the preview for me. Use the AudioCode skill and follow its SKILL.md. Install it with ', code, ' if needed.');
  else if (chat) panel.replaceChildren(line, ' Open the preview for me. Run ', code, ' and follow the instructions it returns.');
  else panel.replaceChildren(code);
  copy.querySelector('span').textContent = chat ? 'Copy prompt' : 'Copy command';
  schedule();
}
for (const tab of tabs) {
  tab.onclick = () => selectTab(tab);
  tab.onkeydown = event => {
    if (!['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === 'Home' ? tabs[0] : event.key === 'End' ? tabs[1] : tabs.find(item => item !== tab);
    next.focus();
    selectTab(next);
  };
}
agent.onchange = () => selectTab(tabs[1]);
copy.onclick = async () => {
  const text = copyText();
  schedule();
  clearTimeout(timer);
  try {
    await navigator.clipboard.writeText(text);
    if (text !== copyText()) return;
    feedback.textContent = agent.hidden ? 'Copied · Paste into your agent' : 'Copied';
    timer = setTimeout(() => { feedback.textContent = ''; }, 2500);
  } catch {
    if (text !== copyText()) return;
    const selection = getSelection();
    selection.selectAllChildren(panel);
    feedback.textContent = 'Text selected. Copy it manually.';
  }
};
selectTab(tabs[0]);
