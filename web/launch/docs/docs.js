const menu = document.querySelector('#menu');
const narrow = matchMedia('(max-width: 800px)');
function layout() {
  menu.open = !narrow.matches;
  const current = menu.querySelector('[aria-current]');
  if (current) menu.scrollTop = Math.max(0, current.offsetTop - menu.clientHeight / 2);
}
narrow.addEventListener('change', layout);
layout();
menu.dataset.ready = '';

for (const button of document.querySelectorAll('.snippet button')) {
  const code = button.closest('.snippet').querySelector('code');
  const label = button.querySelector('span');
  const original = label.textContent;
  let timer;
  button.hidden = false;
  button.onclick = async () => {
    clearTimeout(timer);
    try {
      await navigator.clipboard.writeText(code.textContent);
      label.textContent = 'Copied';
    } catch {
      getSelection().selectAllChildren(code);
      label.textContent = 'Selected · copy manually';
    }
    timer = setTimeout(() => { label.textContent = original; }, 2500);
  };
}

const outline = [...document.querySelectorAll('aside nav a')];
const headings = outline.map(a => document.getElementById(a.hash.slice(1)));
function activeHeading() {
  const last = scrollY + innerHeight >= document.documentElement.scrollHeight - 1;
  const index = last ? headings.length - 1 : Math.max(0, headings.findLastIndex(h => h.getBoundingClientRect().top <= 110));
  const active = outline[index];
  if (!active || active.hasAttribute('aria-current')) return;
  document.querySelector('aside [aria-current]')?.removeAttribute('aria-current');
  active.setAttribute('aria-current', 'location');
  const nav = active.parentElement;
  if (active.offsetTop < nav.scrollTop + nav.firstElementChild.offsetHeight || active.offsetTop + active.offsetHeight > nav.scrollTop + nav.clientHeight)
    nav.scrollTop = active.offsetTop - nav.clientHeight / 2;
}
window.addEventListener('scroll', activeHeading, { passive: true });
activeHeading();

const trigger = document.querySelector('#search');
const dialog = document.querySelector('dialog');
const input = dialog.querySelector('input');
const results = document.querySelector('#results');
let index;

function search() {
  if (!index) return;
  const query = input.value.trim();
  const term = query.toLowerCase();
  const matches = [];
  for (const item of index) {
    const title = item.title.toLowerCase();
    const rank = item.title === query ? 0 : title === term ? 1 : title.startsWith(term) ? 2 :
      title.includes(term) ? 3 : item.text.toLowerCase().includes(term) ? 4 : 5;
    if (rank < 5 && (term || (!item.url.includes('#') && item.url.split('/').length <= 4))) matches.push({ item, rank });
  }
  results.replaceChildren();
  for (const { item } of matches.sort((a, b) => a.rank - b.rank).slice(0, 20)) {
    const link = document.createElement('a');
    link.href = item.url;
    link.textContent = item.title;
    const context = document.createElement('span');
    context.textContent = item.group;
    link.append(context);
    link.onclick = () => {
      dialog.close();
      if (narrow.matches) menu.open = false;
    };
    results.append(link);
  }
  if (!matches.length) results.textContent = 'No results. Try a topic or an SDK name.';
  results.scrollTop = 0;
}

trigger.disabled = false;
if (!/Mac|iPhone|iPad/.test(navigator.platform)) trigger.querySelector('kbd').textContent = 'Ctrl K';
trigger.onclick = async () => {
  dialog.showModal();
  input.select();
  if (!index) {
    results.textContent = 'Loading docs…';
    try {
      const response = await fetch('/docs/search.json');
      if (!response.ok) throw Error();
      index = await response.json();
    } catch {
      results.textContent = 'Couldn’t load search. Browse the topics or reopen search to retry.';
      return;
    }
  }
  search();
};
document.addEventListener('keydown', event => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    if (dialog.open) dialog.close();
    else trigger.click();
  }
});
input.oninput = search;
dialog.onclick = event => {
  if (event.target === dialog) dialog.close();
};
dialog.onkeydown = event => {
  if (event.key === 'Enter' && event.target === input) {
    event.preventDefault();
    results.firstElementChild?.click();
  }
  if (['ArrowDown', 'ArrowUp'].includes(event.key)) {
    event.preventDefault();
    const down = event.key === 'ArrowDown';
    const target = event.target.closest('#results a');
    if (target) ((down ? target.nextElementSibling : target.previousElementSibling) ?? input).focus();
    else (down ? results.firstElementChild : results.lastElementChild)?.focus();
  }
};
