const tabs = [...document.querySelectorAll('[role=tab]')];
const panel = document.querySelector('#prompt');
const copy = document.querySelector('#copy');
const feedback = document.querySelector('#feedback');
const agent = document.querySelector('select');
// Keep the default portable. Explicit local rehearsal can point to the
// loopback server and its private archive override.
const local = location.hostname === '127.0.0.1' && new URLSearchParams(location.search).get('local') === '1';
const source = local ? location.origin : 'ergunsh/audiocode';
const brief = 'Make me a late-night house track with warm bass, soft drums and a glassy melody. Open the preview for me.';
let clipboardText, timer;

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
  panel.setAttribute('aria-labelledby', tab.id);
  const code = document.createElement('code');
  code.textContent = chat ? command : command + ' --agent ' + agent.value;
  if (install) panel.replaceChildren(brief + ' Use the AudioCode skill and follow its SKILL.md. Install it with ', code, ' if needed.');
  else if (chat) panel.replaceChildren(brief + ' Run ', code, ' and follow the instructions it returns.');
  else panel.replaceChildren(code);
  clipboardText = chat ? panel.textContent.replace(command, '`' + command + '`') : code.textContent;
  copy.querySelector('span').textContent = chat ? 'Copy prompt' : 'Copy command';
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
  const text = clipboardText;
  clearTimeout(timer);
  try {
    await navigator.clipboard.writeText(text);
    if (text !== clipboardText) return;
    feedback.textContent = agent.hidden ? 'Copied · Paste into your agent' : 'Copied';
    timer = setTimeout(() => { feedback.textContent = ''; }, 2500);
  } catch {
    if (text !== clipboardText) return;
    const selection = getSelection();
    selection.selectAllChildren(panel);
    feedback.textContent = 'Text selected. Copy it manually.';
  }
};
selectTab(tabs[0]);
