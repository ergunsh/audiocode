// Production Node CLI scenarios. Copy only score sources into fresh roots,
// never a developer's .audio directory or previously rendered artifacts.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, globSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { encodeWav } from '../../scripts/production-capture.mjs';
import { sha256 } from '../../scripts/engine-pair.mjs';

export const cli = 'dist/cli.js';

export function projects() {
  const full = { quality: 'final', intent: 'export', encoding: 'wav-pcm24', tail: 'auto' };
  return [
    { name: 'cli-tone', source: 'v0-tone.ts' },
    { name: 'tune', source: 'v0.2-tune.ts', hit: true },
    { name: 'tune-range', source: 'v0.2-tune.ts', options: { range: 'seconds:2.15..2.45' } },
    { name: 'routing-export', source: 'v0.3-routing.ts', options: full, hit: true },
    { name: 'routing-analysis', source: 'v0.3-routing.ts', hit: true, options: { intent: 'analysis' } },
    { name: 'effect-automation', source: 'v0.8-effect-automation.ts' },
    { name: 'nonlinear', source: 'v0.8-nonlinear-effects.ts', options: full },
    { name: 'stretch-pitch', source: 'v0.8-clip-adaptation.ts', samples: true, hit: true, options: full },
    { name: 'glasshouse', source: 'glasshouse/song.ts', options: full },
    { name: 'double-take', source: 'double-take/song.ts', options: full },
  ];
}

export function projectFiles(source) {
  const files = source.includes('/') ? globSync('examples/' + source.split('/')[0] + '/*.ts').sort() : ['examples/' + source];
  assert(files.length);
  return Object.fromEntries(files.map(path => [basename(path), sha256(readFileSync(path))]));
}

export function copyProject(item, root, env) {
  const folder = item.source.includes('/') ? 'examples/' + item.source.split('/')[0] : 'examples';
  for (const file of Object.keys(item.files)) copyFileSync(join(folder, file), join(root, file));
  const score = join(root, basename(item.source));
  if (item.samples) {
    // Two seconds of test signals. Import is setup. Decoding the imported
    // audio, adapting, mixing and measuring it are part of the timed request.
    const curve = Array.from({ length: 96000 }, (_, i) => 0.125 * Math.sin(i * 2 * Math.PI * 441 / 48000));
    const clicks = curve.map((x, i) => i % 6000 < 200 ? x : 0);
    for (const [name, channels] of [['drums', [clicks]], ['melody', [curve, clicks]]]) {
      const file = join(root, name + '.wav');
      writeFileSync(file, encodeWav(48000, channels));
      execFileSync(process.execPath, [cli, 'samples', 'import', file, '--project', score,
        '--as', 'clip-example/' + name, '--json'], { env });
    }
  }
  return score;
}

export function cliRequest(item, score) {
  const { range, quality, intent, seed, sampleRate, encoding, tail } = item.settings;
  return [cli, 'render', 'master', score, '--range', range, '--quality', quality, '--intent', intent,
    '--seed', String(seed), '--sample-rate', String(sampleRate), '--encoding', encoding, '--tail', tail, '--json'];
}

export function liveProjects() {
  const edits = [
    ['live-tune', 'v0.2-tune.ts', 'dB(-8)', 'dB(-12)'],
    ['live-routing', 'v0.3-routing.ts', 'gain: dB(-2)', 'gain: dB(-5)'],
    ['live-glasshouse', 'glasshouse/song.ts', 'dB(-11)', 'dB(-14)'],
    ['live-double-take', 'double-take/song.ts', 'gain:dB(-6)', 'gain:dB(-9)'],
  ];
  return edits.map(([name, source, before, after]) => ({name, source, edit: [before, after],
    options: {tail: 'auto', playbackMode: 'interactive'}}));
}
