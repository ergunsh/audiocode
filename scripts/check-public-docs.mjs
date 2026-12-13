import assert from 'node:assert/strict';
import {access, readFile, readdir} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';
import {initCommand} from '../web/launch/skill.mjs';

const guides = ['README.md', 'SECURITY.md', 'stock/README.md', 'web/launch/surge/README.md', 'skills/audiocode/SKILL.md'];
for (const name of await readdir('consumer', {recursive:true})) {
  if (name.endsWith('.md')) guides.push(join('consumer', name));
}
for (const guide of guides) {
  const text = await readFile(guide, 'utf8');
  for (const [, target] of text.matchAll(/\[[^\]]+\]\(([^ )#]+)(?:#[^)]*)?\)/g)) {
    if (!/^[a-z]+:/i.test(target)) await access(resolve(dirname(guide), target));
  }
}
for (const name of ['README.md', 'web/launch/docs/start.md', 'consumer/initialization.md', 'consumer/topics/dev.md']) {
  assert((await readFile(name, 'utf8')).includes('Only run projects you trust.'), 'Missing score trust warning in ' + name);
}
const skill = await readFile('skills/audiocode/SKILL.md', 'utf8');
assert(skill.split('\n').includes(initCommand), 'Missing the title-based init command');
console.log('Verified local links in', guides.length, 'guides and the launch skill command.');
