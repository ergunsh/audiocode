import assert from 'node:assert/strict';
import {access, readFile, readdir} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';

const guides = ['README.md', 'stock/README.md', 'web/launch/audiocode/SKILL.md'];
for (const name of await readdir('consumer', {recursive:true})) {
  if (name.endsWith('.md')) guides.push(join('consumer', name));
}
for (const guide of guides) {
  const text = await readFile(guide, 'utf8');
  for (const [, target] of text.matchAll(/\[[^\]]+\]\(([^ )#]+)(?:#[^)]*)?\)/g)) {
    if (!/^[a-z]+:/i.test(target)) await access(resolve(dirname(guide), target));
  }
}
const pkg = JSON.parse(await readFile('package.json', 'utf8'));
const skill = await readFile('web/launch/audiocode/SKILL.md', 'utf8');
assert(skill.includes(`npx --yes ${pkg.name}@${pkg.version} init my-track --json`));
console.log('Verified local links in', guides.length, 'guides and the launch skill version.');
