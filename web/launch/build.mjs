import assert from 'node:assert/strict';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { build } from 'vite';
import { render } from '../../dist/index.js';
import { compileProjectIr } from '../../dist/ir.js';
import { blueHour } from './blue-hour.ts';

// The landing page plays two short native takes. Only the editor needs Wasm.
const root = resolve('web/launch');
const artifactRoot = resolve('.audio/verification/launch');
await mkdir(artifactRoot, {recursive:true});
const takes = [];
for (const lead of [false, true]) {
  const score = blueHour(lead);
  const result = await render({...score, executionContext: {projectRoot:root, artifactRoot}},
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
  assert(Math.max(...peaks) > 10);
  takes.push({wav, peaks, duration:frames/48000, name:result.encodedFileHash.slice(-16)+'.wav'});
}
// The lead rings out after the last beat. Play through the longer tail.
assert(takes.every(take => take.duration >= 9.6 && take.duration < 11));
assert(!takes[0].wav.equals(takes[1].wav));
const duration = Math.max(...takes.map(take => take.duration));
// Display the actual notes in the second take. The first omits the keys.
const {ir} = compileProjectIr(blueHour(true));
const seconds = beat => 60 / ir.tempoMap.points[0].bpm.value * Number(beat.numerator) / Number(beat.denominator);
const lanes = Object.fromEntries(Object.values(ir.patterns).map(pattern => [
  pattern.instrument,
  pattern.events.map(({onset, duration, pitch}) => [seconds(onset), seconds(duration), pitch.midi]),
]));
await build({root, base:'./', configFile:false, define:{
  __LANES__: JSON.stringify(lanes),
  __DURATION__: JSON.stringify(duration),
  __TAKES__: JSON.stringify(takes.map(({name, peaks, duration: length}) => ({
    name, peaks, width: 960*length/duration, duration,
  }))),
}});
for (const {wav,name} of takes) await writeFile(resolve(root,'dist',name), wav);
await cp('web/dist',resolve(root,'dist/play'),{recursive:true});

// One public, standalone skill. The installed skill is paired with an
// existing CLI and its installation record, which a first visit won't have.
const skill = await readFile(resolve(root, 'audiocode/SKILL.md'), 'utf8');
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
