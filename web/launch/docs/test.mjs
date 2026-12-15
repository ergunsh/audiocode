import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { parse } from 'node:path';
import { JSDOM } from 'jsdom';

// Crawl the shipped HTML from its entry page without running client JS.
export async function checkArticles(origin) {
  const home = new JSDOM(await (await fetch(origin + '/')).text(), { url: origin }).window.document;
  const firstSheet = doc => doc.querySelector('link[rel="stylesheet"]').href;
  const base = firstSheet(home);
  const css = await (await fetch(base)).text();
  assert.equal(css.match(/data:font\/woff2;base64,/g)?.length, 2, 'Both Geist faces ship in the first stylesheet');
  assert(home.querySelector('#brief').textContent.length > 0);
  assert.equal(home.querySelector('#prompt code').textContent, 'npx skills add ergunsh/audiocode');
  assert.equal(home.querySelector('#tracks button b').textContent, 'Surge');
  const paths = new Set(['/docs/']);
  const targets = new Set();
  const anchors = new Set();
  const symbols = JSON.parse(await readFile('dist/agent-docs/symbols.json', 'utf8'));
  const recipes = (await readdir('consumer/recipes')).filter(name => /\.(ts|mjs)$/.test(name));
  for (const path of paths) {
    const response = await fetch(origin + path);
    assert.equal(response.status, 200);
    const dom = new JSDOM(await response.text(), { url: response.url });
    const doc = dom.window.document;
    assert.equal(firstSheet(doc), base, `Shared first-paint styles on ${path}`);
    assert(!doc.querySelector('#search').hidden, `Reserve search space on ${path}`);
    assert.equal(doc.querySelector('#menu [aria-current]')?.pathname, path);
    assert.equal(doc.querySelectorAll('h1').length, 1);
    const alternate = path.slice(0, -1) + '.md';
    assert.equal(new URL(doc.querySelector('link[rel=alternate]').href).pathname, alternate);
    assert.equal(doc.querySelector('.tools a').pathname, alternate);
    const markdown = await (await fetch(origin + alternate)).text();
    assert(markdown.startsWith('# ' + doc.querySelector('h1').textContent + '\n'), alternate);
    if (['/docs/', '/docs/mixing/', '/docs/recipes/', '/docs/panels/'].includes(path)) {
      assert.doesNotMatch(markdown, /\bRust\b|wasm32|Glasshouse|Double[ -]Take/i);
      assert(!doc.querySelector('#menu a[href="/docs/recipes/glasshouse/"], #menu a[href="/docs/recipes/double-take/"]'));
    }
    if (path === '/docs/dsp/') {
      assert(markdown.includes('/docs/recipes/glasshouse/') && markdown.includes('/docs/recipes/double-take/'));
      assert(markdown.includes('wasm32-unknown-unknown'));
    }
    if (path === '/docs/panels/') assert(markdown.includes('/docs/recipes/echo-panel/'));
    assert(!/[\w-]+-private\b|\/Users\/|\.audio\/verification/.test(markdown));
    for (const { id } of doc.querySelectorAll('[id]')) anchors.add(path + '#' + id);
    for (const link of doc.links) {
      if (link.origin !== origin || link.pathname === alternate || link.pathname === '/') continue;
      assert(link.pathname.startsWith('/docs/') && link.pathname.endsWith('/'), link.href);
      paths.add(link.pathname);
      if (link.hash) targets.add(link.pathname + link.hash);
    }
    for (const { name, family, signature } of symbols) {
      if (path !== `/docs/api/${family}/`) continue;
      const code = doc.getElementById('symbol-' + name)?.nextElementSibling.querySelector('code');
      assert.equal(code?.textContent, signature, name);
    }
    for (const file of recipes) {
      if (path !== `/docs/recipes/${parse(file).name}/`) continue;
      const source = (await readFile('consumer/recipes/' + file, 'utf8')).trimEnd();
      assert.equal(doc.querySelector('#source + .snippet code').textContent, source);
      assert(markdown.includes(source));
    }
    dom.window.close();
  }
  for (const target of targets) assert(anchors.has(target), target);
  for (const file of recipes) assert(paths.has(`/docs/recipes/${parse(file).name}/`), file);
  const index = await (await fetch(origin + '/docs/search.json')).json();
  assert.doesNotMatch(JSON.stringify(index), /hard[- ]techno|gabber/i);
  for (const [old, current] of [['hard-techno', 'hammer'], ['gabber', 'rivet']]) {
    const alias = origin + '/docs/recipes/' + old;
    const target = '/docs/recipes/' + current;
    assert(paths.has(target + '/'));
    assert((await (await fetch(alias + '/')).text()).includes(`content="0;url=${target}/"`));
    assert.equal(await (await fetch(alias + '.md')).text(), await (await fetch(origin + target + '.md')).text());
  }
  const urls = new Set(index.map(entry => entry.url));
  for (const path of paths) assert(urls.has(path), path);
  for (const url of urls) assert(paths.has(url) || anchors.has(url), url);
  for (const { name, family } of symbols) assert(urls.has(`/docs/api/${family}/#symbol-${name}`), name);
  console.log({ docs: paths.size, recipes: recipes.length, symbols: symbols.length });

  for (const path of ['/docs', '/docs/api/synthesis']) {
    assert.equal(await (await fetch(origin + path)).text(), await (await fetch(origin + path + '/')).text());
  }
}

export async function checkDocs(origin, prompt, { browser, evaluate, wait }) {
  await checkArticles(origin);
  await browser('click', 'header a[href="./docs/"]');
  await wait("document.querySelector('.prompt button')?.hidden === false");
  assert.equal(await evaluate('location.pathname'), '/docs/');
  assert(await evaluate(`document.fonts.ready.then(() =>
    ['Geist Variable','Geist Mono Variable'].every(name => [...document.fonts].some(face =>
      face.family.replace(/["']/g, '') === name && face.status === 'loaded')) &&
    !performance.getEntriesByType('resource').some(r => r.initiatorType === 'css' && r.name.includes('.woff2')))`));
  assert(await evaluate('document.body.scrollWidth <= innerWidth'));
  assert(await evaluate("!performance.getEntriesByType('resource').some(r => /search\\.json|\\.mp3|\\.wav|compiler\\.js|engine\\.wasm/.test(r.name))"));
  await evaluate(`Object.defineProperty(navigator,'clipboard',{value:{async writeText(text){window.copied=text}}}) && true`);
  await browser('click', 'article .snippet:first-of-type button');
  assert.equal(await evaluate('window.copied'), prompt);
  await browser('click', 'aside a[href="#start-from-a-terminal"]');
  await wait("location.hash === '#start-from-a-terminal'");
  await browser('press', 'Control+k');
  await wait("document.querySelector('dialog').open");
  await browser('fill', 'dialog input', 'kick808');
  await wait("document.querySelector('#results a')?.hash === '#symbol-kick808'");
  await browser('press', 'Enter');
  await wait("location.pathname === '/docs/api/synthesis/' && document.querySelector(':target')?.textContent === 'kick808'");
  await browser('set', 'viewport', '266', '640');
  await wait("!document.querySelector('#menu').open");
  assert(await evaluate("document.querySelector('#search').offsetWidth >= 34 && document.body.scrollWidth <= innerWidth"));
  await browser('set', 'viewport', '320', '740');
  await browser('set', 'media', 'dark');
  await wait("!document.querySelector('#menu').open");
  assert(await evaluate('document.body.scrollWidth <= innerWidth'));
  await browser('click', 'summary');
  await browser('click', '#menu a[href="/docs/recipes/"]');
  await wait("document.querySelector('h1')?.textContent === 'Recipes'");
  await browser('click', 'article a[href="/docs/recipes/groove/"]');
  await wait("document.querySelector('#source + .snippet button')?.hidden === false");
  assert(await evaluate('document.body.scrollWidth <= innerWidth'));
  await evaluate(`Object.defineProperty(navigator,'clipboard',{value:{async writeText(){throw Error("blocked")}}}) && true`);
  await browser('click', '#source + .snippet button');
  await wait("getSelection().toString().includes('kick808')");
  await browser('set', 'media', 'light');
  await browser('set', 'viewport', '1440', '850');
}
