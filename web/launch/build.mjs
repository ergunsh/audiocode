import assert from 'node:assert/strict';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { build } from 'vite';
import { makeShowcase } from './showcase.mjs';

const root=resolve('web/launch');
const {tracks,files}=await makeShowcase();
await build({root,base:'./',configFile:false,define:{
  __TRACKS__: JSON.stringify(tracks),
}});
for(const [name,path] of files)await cp(path,resolve(root,'dist',name));
await cp('web/dist',resolve(root,'dist/play'),{recursive:true});
await cp('stock/README.md', resolve(root,'dist/SAMPLES.md'));
await cp('stock/CC0.txt', resolve(root,'dist/CC0.txt'));

// One public, standalone skill. The installed skill is paired with an
// existing CLI and its installation record, which a first visit won't have.
const skill = await readFile('skills/audiocode/SKILL.md', 'utf8');
const pkg = JSON.parse(await readFile('package.json', 'utf8'));
assert(skill.includes(`npx --yes ${pkg.name}@${pkg.version} init my-track --json`));
const description = skill.match(/^description: (.+)$/m)?.[1];
assert(description);
const target = resolve(root, 'dist/.well-known/agent-skills');
await mkdir(resolve(target, 'audiocode'), { recursive: true });
await writeFile(resolve(target, 'audiocode/SKILL.md'), skill);
await writeFile(resolve(target, 'index.json'), JSON.stringify({
  skills: [{ name: 'audiocode', description, files: ['SKILL.md'] }],
}) + '\n');
