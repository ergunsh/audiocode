import assert from 'node:assert/strict';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Marked } from 'marked';
import { build } from 'vite';
import { collectPages } from './pages.mjs';
import { buildBase, withBase } from '../base.mjs';

const escape = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

function codeBlock({ lang, text }) {
  const prompt = lang === 'text prompt';
  const label = { ts: 'TypeScript', js: 'JavaScript', sh: 'Terminal', rust: 'Rust' }[lang] ?? 'Prompt';
  let code = escape(text);
  if (lang === 'ts' || lang === 'js') {
    // Match whole tokens before escaping, so a literal can never become markup.
    code = text.split(/(\/\/[^\n]*|"[^"\n]*"|'[^'\n]*'|\b(?:export|import|from|const|default|function|type|interface|declare|readonly|return)\b|\b\w+(?=\())/g)
      .map((token, i) => {
        if (i % 2 === 0) return escape(token);
        const kind = token.startsWith('//') ? 'comment' : /^['"]/.test(token) ? 'string'
          : /^(export|import|from|const|default|function|type|interface|declare|readonly|return)$/.test(token) ? 'keyword' : 'call';
        return `<span class="${kind}">${escape(token)}</span>`;
      }).join('');
  }
  return `<div class="snippet${prompt ? ' prompt' : ''}">
    <div><span>${label}</span><button hidden aria-live="polite">
      <svg viewBox="0 0 16 16" aria-hidden="true"><rect x="5" y="5" width="9" height="9" rx="1.5"/><path d="M10 3V2H2v8h1"/></svg>
      <span>${prompt ? 'Copy prompt' : 'Copy'}</span></button></div>
    <pre tabindex="0"><code>${code}</code></pre></div>`;
}

function renderPage(page, search) {
  const headings = [];
  const title = page.markdown.match(/^# (.+)$/m)[1];
  const api = page.parent === 'api';
  const renderer = new Marked({ renderer: {
    // Consumer guidance contains literal placeholders like <file> and Control<Hz>.
    html: token => escape(token.text),
    code: codeBlock,
    heading({ depth, text }) {
      if (depth === 1) return `<h1>${escape(text)}</h1>`;
      // Preserve the distinction between e.g. hz and Hz in the public API.
      const id = api ? 'symbol-' + text : text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-$/, '');
      assert(!headings.some(h => h.id === id), `Duplicate anchor ${page.url}#${id}`);
      headings.push({ text, id });
      return `<h${depth} id="${id}"><a href="#${id}">${escape(text)}</a></h${depth}>`;
    },
  } });
  const article = renderer.parse(page.markdown);
  const parts = page.markdown.split(/^## .+$/m);
  const group = api ? 'TypeScript API' : page.parent === 'recipes' ? 'Recipes' : page.section;
  const body = page.parent === 'recipes' ? page.markdown : parts[0];
  search.push({ title, group, url: page.url, text: (page.label + ' ' + body).replace(/\s+/g, ' ') });
  for (const [i, { text, id }] of headings.entries()) {
    if (page.parent !== 'recipes') search.push({
      title: text, group: title, url: page.url + '#' + id,
      text: api ? '' : (parts[i + 1] ?? '').replace(/\s+/g, ' '),
    });
  }
  const links = headings.map(({ text, id }) => `<a href="#${id}">${escape(text)}</a>`);
  const outline = links.length ? `<nav aria-label="On this page"><b>On this page</b>${links.join('')}</nav>` : '';
  return { title: escape(title), article, outline };
}

function navigation(pages, current) {
  let group = '';
  return pages.map(page => {
    if (page.parent && page.parent !== current.parent && current.url !== `/docs/${page.parent}/`) return '';
    const heading = group === page.section ? '' : `<b>${page.section}</b>`;
    group = page.section;
    return `${heading}<a href="${page.url}"${page === current ? ' aria-current="page"' : ''}${page.parent ? ' class="child"' : ''}>${escape(page.label)}</a>`;
  }).join('');
}

function pager(previous, next) {
  const link = (page, rel, direction) => page ? `<a rel="${rel}" href="${page.url}"><span>${direction}</span>${escape(page.label)}</a>` : '';
  return link(previous, 'prev', '← Previous') + link(next, 'next', 'Next →');
}

export async function buildDocs(site, base) {
  const { pages, packageVersion } = await collectPages();
  const outDir = resolve(site, 'docs');
  await build({ root: resolve('web/launch/docs'), configFile: false, base: '/docs/', build: { outDir, emptyOutDir: true } });
  const template = withBase(await readFile(resolve(outDir, 'index.html'), 'utf8'), base ?? await buildBase(site));
  const search = [];
  for (const [i, page] of pages.entries()) {
    const { url, markdown } = page;
    const directory = resolve(site, '.' + url);
    const alternate = url.slice(0, -1) + '.md';
    const fields = {
      ...renderPage(page, search),
      description: escape(markdown.split('\n\n')[1].replace(/\s+/g, ' ').slice(0, 170)),
      version: packageVersion, markdown: alternate,
      section: ['recipes', 'api'].find(name => url.startsWith('/docs/' + name + '/')) ?? 'docs',
      navigation: navigation(pages, page),
      pager: pager(pages[i - 1], pages[i + 1]),
    };
    const html = template.replace(/\{\{(\w+)\}\}/g, (_, key) => {
      assert(Object.hasOwn(fields, key), `Unknown docs field ${key}`);
      return fields[key];
    });
    await mkdir(directory, { recursive: true });
    await writeFile(resolve(directory, 'index.html'), html);
    await writeFile(resolve(site, '.' + alternate), markdown.trimEnd() + '\n');
  }
  await writeFile(resolve(outDir, 'search.json'), JSON.stringify(search));
  // Keep old bookmarks and Markdown links working outside the current index.
  for (const [old, current] of [['hard-techno', 'hammer'], ['gabber', 'rivet']]) {
    const alias = resolve(outDir, 'recipes', old);
    await mkdir(alias, { recursive: true });
    await writeFile(resolve(alias, 'index.html'),
      `<!doctype html><meta http-equiv="refresh" content="0;url=/docs/recipes/${current}/"><a href="/docs/recipes/${current}/">Open recipe</a>`);
    await copyFile(resolve(outDir, 'recipes', current + '.md'), alias + '.md');
  }
  console.log(`Built ${pages.length} documentation pages and Markdown alternatives.`);
}

if (import.meta.main) await buildDocs(resolve('web/launch/dist'));
