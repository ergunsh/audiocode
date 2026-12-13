import assert from 'node:assert/strict';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { build } from 'vite';
import { render } from '../../dist/index.js';
import { addStock } from '../../dist/stock.js';
import nightFerry from './night-ferry.ts';
import neapTide from '../../consumer/recipes/tide.ts';
import sideStreet from '../../consumer/recipes/stock.ts';

// The score and its source come from the same file. Import its bundled
// recordings in an isolated registry so the user's music stays untouched.
const root = resolve('web/launch');
const projectRoot = resolve('.audio/verification/launch/showcase');
await mkdir(projectRoot, {recursive:true});
const tracks = [];
for (const [title, genre, file, score] of [
  ['Night Ferry', 'Deep house', 'web/launch/night-ferry.ts', nightFerry],
  ['Neap Tide', 'Ambient', 'consumer/recipes/tide.ts', neapTide],
  ['Side Street', 'Jazz house', 'consumer/recipes/stock.ts', sideStreet],
]) {
  const code = await readFile(file, 'utf8');
  const imports = code.match(/^\/\/ audiocode samples add (.+)$/m);
  assert(imports);
  await addStock(projectRoot, imports[1].split(' '));
  const result = await render({...score, executionContext: {projectRoot}},
    'master', {intent:'export', encoding:'wav-pcm24', sampleRate:48000});
  const wav = await readFile(result.path);
  assert.equal(wav.readUInt16LE(22), 2);
  assert.equal(wav.readUInt16LE(34), 24);
  assert.equal(result.measurements.clipping.samples, 0);
  const frames = (wav.length - 44) / 6;
  const peaks = Array.from({length: 240}, (_, i) => {
    let peak = 0;
    for (let j = Math.floor(frames*i/240); j < Math.floor(frames*(i+1)/240); j++) {
      for (const channel of [0, 3]) peak = Math.max(peak, Math.abs(wav.readIntLE(44+6*j+channel, 3)));
    }
    return Math.round(100 * Math.sqrt(peak / 8388608));
  });
  assert(Math.max(...peaks) > 10 && frames > 15*48000);
  const tempo = code.match(/tempo:\s*bpm\((\d+)\)/)[1];
  const name = result.encodedFileHash.slice(-16)+'.wav';
  console.log({title, tempo, frames, name, peak:result.measurements.peak.truePeak.value.value,
    lufs:result.measurements.loudness.integrated.value.value});
  tracks.push({wav, name, title, genre, tempo, peaks, duration:frames/48000, code});
}
await build({root, base:'./', configFile:false, define:{
  __TRACKS__: JSON.stringify(tracks.map(({wav, ...info}) => info)),
}});
for (const {wav,name} of tracks) await writeFile(resolve(root,'dist',name), wav);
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
