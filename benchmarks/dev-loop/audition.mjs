// Run after npm run build. Time the installed command, including npm startup.
// Optional second argument is a local reference WAV, MP3 or FLAC (at least 4 s).
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { scratchDirectory } from '../../verification/support/workspace.mjs';

const runs = Number(process.argv[2] ?? 5);
assert(Number.isSafeInteger(runs) && runs > 0, 'Expected a positive run count');
const reference = process.argv[3] && resolve(process.argv[3]);
await using scratch = await scratchDirectory(join(tmpdir(), 'audiocode-audition-'));
const cwd = join(scratch.path, 'song');
const entry = join(cwd, 'audiocode.project.ts');
const env = { ...process.env, AUDIOCODE_ENGINE: '', npm_config_cache: join(scratch.path, 'cache') };
const exec = promisify(execFile);
const init = await exec(process.execPath, [resolve('dist/cli.js'), 'init', cwd, '--offline', '--json'],
  { cwd: scratch.path, env });
const sketch = await readFile(join(cwd, JSON.parse(init.stdout).firstPreview.recipe), 'utf8');
assert(sketch.includes('gain: dB(-6)'));
const timings = new Map();
const digest = async path => createHash('sha256').update(await readFile(path)).digest('hex');

async function audition(name, ...args) {
  const started = performance.now();
  const { stdout } = await exec('npm', ['run', '--silent', 'audition', '--', '1', '2', ...args], { cwd, env });
  const elapsed = performance.now() - started;
  const result = JSON.parse(stdout);
  assert.equal(result.frames, 192000);
  if (!timings.has(name)) timings.set(name, []);
  timings.get(name).push(Math.round(elapsed));
  return result;
}

for (let run = 0; run < runs; run++) {
  // Distinct gains force cache misses for both original and revised renders.
  const save = gain => writeFile(entry, sketch.replace('gain: dB(-6)', 'gain: dB(' + gain + ')'));
  await save(-6 - run / runs);
  const original = await audition('Fresh take');
  const repeated = await audition('Repeat');
  assert.equal(repeated.renderHash, original.renderHash);
  await save(-9 - run / runs);
  const edit = await audition('Edit and compare', original.renderHash);
  assert(Math.abs(edit.lufs - original.lufs + 3) < 0.001);
  const hash = await digest(edit.comparison.wav);
  const pair = await audition('Repeat comparison', original.renderHash);
  assert.equal(await digest(pair.comparison.wav), hash);
  const inspected = await audition('Edit with inspection', original.renderHash, '--inspect');
  assert.equal(await digest(inspected.comparison.wav), hash);
  if (reference) {
    const other = await audition('Reference on cached take', '--reference', reference);
    assert.equal(other.comparison.secondAt, 4.25);
  }
}
console.table([...timings].map(([name, times]) => {
  const sorted = times.toSorted((a, b) => a - b);
  const middle = Math.floor(runs / 2);
  return { name, medianMs: (sorted[middle] + sorted[runs - 1 - middle]) / 2, runsMs: times.join(' ') };
}));
