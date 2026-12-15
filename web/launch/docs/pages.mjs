import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { basename, dirname, join, parse } from 'node:path';

const read = file => readFile(file, 'utf8');
const installed = file => read(join('dist/agent-docs', file));

// This is the public navigation. Only consumer material linked here enters
// the site. Keep contributor specs, research and development logs out.
const sections = {
  'Start here': {
    '': 'Get started',
    initialization: 'Installation',
    dev: 'Listen and revise',
    recipes: 'Recipes',
  },
  'Make music': {
    foundations: 'Foundations and Canvas',
    authoring: 'Write a track',
    'sound-design': 'Design a sound',
    patterns: 'Rhythm and harmony',
    arrangement: 'Arrangement',
    synthesis: 'Synthesis',
    controls: 'Controls and automation',
    samples: 'Samples and clips',
    mixing: 'Mixing and effects',
    execution: 'Export and analysis',
  },
  'Experimental': {
    dsp: 'Custom audio processors',
    panels: 'Custom Canvas panels',
  },
  'Reference': {
    api: 'TypeScript API',
    limitations: 'Limits and recovery',
    skills: 'Agent skills',
    guidance: 'Project guidance',
  },
};
const labels = Object.assign({}, ...Object.values(sections));
const recipes = {
  'First sounds': {
    'sound.ts': 'One second of sine',
    'sketch.ts': 'First preview · two-bar sketch',
    'groove.ts': 'Four-bar groove',
    'progression.ts': 'Eight-bar chord progression',
    'palette.ts': 'Six synth voices',
  },
  'Listening Canvas': {
    'canvas.ts': 'Night Shift · drums and bass',
    'groove-and-echo.ts': 'Late Shift · groove and echo',
    'knobs.ts': 'After the Last Train · four knobs',
    'variations.ts': 'Window Seat · variations',
  },
  'Sample-based tracks': {
    'stock.ts': 'Side Street · jazz house',
    'tide.ts': 'Neap Tide · ambient',
    'hammer.ts': 'Hammer · layered kick',
    'rivet.ts': 'Rivet · pitched tail',
    'percussion.ts': 'Metal and wood · percussion',
    'samples.ts': 'Stretch a sample',
    'prepare-sample.mjs': 'Prepare the sample',
  },
  'Compare and measure': {
    'analyze.mjs': 'Analyze the groove',
    'audition.mjs': 'Isolate an instrument',
    'passage.mjs': 'Compare a passage',
    'listening.mjs': 'Listening helpers',
    'reference.mjs': 'Reference audio helpers',
  },
};
const guideRecipes = {
  dsp: {
    glasshouse: 'Glasshouse · resonant strings',
    'double-take': 'Double Take · tape decks',
  },
  panels: { 'echo-panel.ts': 'Afterimage · echo shapes' },
};
const titles = Object.assign({}, ...Object.values(recipes), ...Object.values(guideRecipes));
const fence = (lang, text) => `\n\n\`\`\`${lang}\n${text.trimEnd()}\n\`\`\`\n`;
// A processor, its generated module, the panel and the score form one recipe.
const recipeKey = path => path.startsWith('recipes/') ? path.split('/')[1] : path;
const recipeLink = file => `[${titles[basename(file)]}](/docs/recipes/${parse(file).name}/)`;

// Both the HTML and the Markdown alternative use public URLs, including
// references between topics and links from the installed guide to source.
function publicLinks(text, file) {
  return text.replace(/\]\(([^)#\s]+)(#[^)]*)?\)/g, (original, path, hash = '') => {
    if (path.startsWith('https://')) return original;
    const source = join(dirname(file), path);
    const slug = source.replace(/^topics\//, '').replace(/\.(md|ts|mjs)$/, '');
    assert(Object.hasOwn(labels, slug) || (source.startsWith('recipes/') && Object.hasOwn(titles, basename(source))),
      `Missing public page for ${source} in ${file}`);
    return `](/docs/${slug}/${hash})`;
  });
}

async function quickStart() {
  const readme = await read('README.md');
  const prompt = readme.match(/## Start with your agent\n[^]*?```text\n([^]*?)\n```/);
  const setup = readme.match(/## Start a project\n[^]*?```sh\n([^]*?)\n```/);
  assert(prompt && setup, 'The launch prompt and terminal setup must match the README');
  return (await read('web/launch/docs/start.md')).replace('{{prompt}}', prompt[1]).replace('{{setup}}', setup[1]);
}

async function recipe(file, examples = []) {
  const files = examples.filter(path => path.startsWith(`recipes/${file}/`));
  if (files.length) {
    let body = `# ${titles[file]}\n\nFollow the [DSP guide](/docs/dsp/#play-a-finished-example) to copy the \`${file}\` folder, including its compiled processor.`;
    body += fence('sh', `npx --no-install audiocode dev ${file}/song.ts --reuse`);
    for (const path of files) {
      if (path.endsWith('.dsp.ts')) continue;
      body += '\n## ' + basename(path) + fence(path.endsWith('.rs') ? 'rust' : 'ts', await installed(path));
    }
    return body;
  }
  const source = await installed('recipes/' + file);
  const score = file.endsWith('.ts');
  let body = `# ${titles[file]}\n\nSave the source as \`${file}\` in an [initialized project](/docs/initialization/).`;
  if (file === 'samples.ts') body += ` First run [prepare-sample.mjs](/docs/recipes/prepare-sample/) to import the tone.`;
  if (file === 'analyze.mjs') body += ` Put ${recipeLink('groove.ts')} beside it as \`groove.ts\`.`;
  if (file === 'passage.mjs') body += ' Keep [listening.mjs](/docs/recipes/listening/) and [reference.mjs](/docs/recipes/reference/) beside it.';
  if (['listening.mjs', 'reference.mjs'].includes(file)) body += ' This module supports [passage.mjs](/docs/recipes/passage/).';
  if (score) {
    const samples = source.match(/^\/\/ (audiocode samples add .+)$/m)?.[1];
    const commands = [samples, `audiocode dev ${file} --reuse`].filter(Boolean);
    body += fence('sh', commands.map(command => 'npx --no-install ' + command).join('\n'));
  } else if (['prepare-sample.mjs', 'analyze.mjs'].includes(file)) {
    body += fence('sh', 'node ' + file);
  }
  return body + '\n\n## Source' + fence(score ? 'ts' : 'js', source);
}

export async function collectPages() {
  const { packageVersion, families } = JSON.parse(await installed('index.json'));
  const exports = JSON.parse(await installed('symbols.json'));
  const topics = new Map(families.map(f => [f.id, f]));
  for (const { id, examples } of families) {
    assert(Object.hasOwn(labels, id), `Missing topic ${id}`);
    for (const example of examples) assert(Object.hasOwn(titles, recipeKey(example)), `Missing recipe ${example}`);
  }

  const pages = [];
  for (const [section, entries] of Object.entries(sections)) {
    for (const [slug, label] of Object.entries(entries)) {
      const add = (markdown, child = '', name = label, directory = slug) => {
        const path = child ? directory + '/' + child : slug;
        const url = path ? `/docs/${path}/` : '/docs/';
        pages.push({ section, label: name, parent: child && slug, url, markdown });
      };
      if (!slug) {
        add(await quickStart());
      } else if (slug === 'recipes') {
        const groups = Object.entries(recipes).map(([group, list]) =>
          `## ${group}\n\n` + Object.keys(list).map(file => '- ' + recipeLink(file)).join('\n'));
        add('# Recipes\n\nTry a complete score in your project or borrow a single technique.\n\n' + groups.join('\n\n'));
        for (const list of Object.values(recipes)) {
          for (const [file, name] of Object.entries(list)) add(await recipe(file), parse(file).name, name);
        }
      } else if (slug === 'api') {
        const groups = families.filter(f => f.symbols.length);
        const links = groups.map(f => `- [${labels[f.id]}](/docs/api/${f.id}/) — ${f.summary}`);
        add('# TypeScript API\n\nSearch by name or browse the exports of \`audiocode\` by topic. ' +
          'For your installed version, run \`npx --no-install audiocode docs RenderOptions\` in the project.\n\n' + links.join('\n'));
        for (const { id, symbols } of groups) {
          const declarations = exports.filter(s => s.family === id);
          assert.deepEqual(declarations.map(s => s.name), symbols);
          const body = declarations.map(s => '## ' + s.name + fence('ts', s.signature)).join('\n');
          add(`# ${labels[id]} API\n\nRead [the guide](/docs/${id}/) for usage and limits.\n\n` + body, id, labels[id]);
        }
      } else {
        const topic = topics.get(slug);
        const file = topic?.topic ?? slug + '.md';
        let body = publicLinks(await installed(file), file);
        const links = [...new Set((topic?.examples ?? []).map(recipeKey))].map(recipeLink);
        if (topic?.symbols.length) links.push(`[TypeScript API](/docs/api/${slug}/)`);
        if (links.length) body += '\n## Related examples\n\n' + links.map(link => '- ' + link).join('\n');
        add(body);
        // Keep stable recipe URLs while nesting these examples under their own guide.
        for (const [example, name] of Object.entries(guideRecipes[slug] ?? {})) {
          add(await recipe(example, topic.examples), parse(example).name, name, 'recipes');
        }
      }
    }
  }
  return { pages, packageVersion };
}
