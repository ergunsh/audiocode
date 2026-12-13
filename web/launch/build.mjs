import assert from 'node:assert/strict';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import { scratchDirectory } from '../../verification/support/workspace.mjs';
import { buildDocs } from './docs/build.mjs';
import { buildBase, withBase } from './base.mjs';
import { makeShowcase } from './showcase.mjs';
import { initCommand } from './skill.mjs';

const root=resolve('web/launch');
const alternate=process.argv.includes('--alternate');
const outDir=alternate?resolve('.audio/verification/launch/alternate-site'):resolve(root,'dist');
await using workspace=await scratchDirectory(resolve('.audio/verification/launch/showcase-'));
const {tracks,files}=await makeShowcase(workspace.path,alternate);
await build({root,base:'./',configFile:false,plugins:[react()],
  build:{outDir,emptyOutDir:true},
  resolve:{alias:{'@':resolve('packages/companion/src')}},define:{
  __TRACKS__: JSON.stringify(tracks),
}});
for(const [name,path] of files)await cp(path,resolve(outDir,name));
await cp('web/dist',resolve(outDir,'play'),{recursive:true});
const credits=await Promise.all(['stock/README.md','web/launch/dokuz/README.md','web/launch/surge/README.md'].map(path=>readFile(path,'utf8')));
await writeFile(resolve(outDir,'SAMPLES.md'),credits.join('\n'));
await cp('third-party/THIRD_PARTY_NOTICES-0.1.0-0.1.2.txt', resolve(outDir,'THIRD_PARTY_NOTICES-0.1.0-0.1.2.txt'));
await cp('stock/CC0.txt', resolve(outDir,'CC0.txt'));

// One public, standalone skill. The installed skill is paired with an
// existing CLI and its installation record, which a first visit won't have.
const skill = await readFile('skills/audiocode/SKILL.md', 'utf8');
assert(skill.split('\n').includes(initCommand), 'Missing the title-based init command');
const description = skill.match(/^description: (.+)$/m)?.[1];
assert(description);
const target = resolve(outDir, '.well-known/agent-skills');
await mkdir(resolve(target, 'audiocode'), { recursive: true });
await writeFile(resolve(target, 'audiocode/SKILL.md'), skill);
await writeFile(resolve(target, 'index.json'), JSON.stringify({
  skills: [{ name: 'audiocode', description, files: ['SKILL.md'] }],
}) + '\n');

const base = await buildBase(outDir);
const home = resolve(outDir, 'index.html');
// Give the picker its final height before the player module arrives, even
// at widths where a title or a tempo wraps onto another line.
const escape = text => String(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const picker = tracks.map(({title, genre, tempo}) =>
  `<button type="button" disabled><b>${escape(title)}</b><span>${escape(genre)}<em> · </em><i>${escape(tempo)} BPM</i></span></button>`
).join('');
const html = withBase(await readFile(home, 'utf8'), base);
await writeFile(home, html.replace('{{tracks}}', () => picker));
await buildDocs(outDir, base);
