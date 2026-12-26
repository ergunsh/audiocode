import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {copyFileSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {arch, availableParallelism, cpus, platform, release} from 'node:os';
import {join, resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {hash} from '../../scripts/production-capture.mjs';
import {scratchDirectory} from '../../verification/support/workspace.mjs';
import {cases, routingCases} from './cases.mjs';
import {checkRender, compare} from './stats.mjs';
import {markdown} from './report.mjs';
import {dashboard} from './dashboard.mjs';

const {values} = parseArgs({options: {
  suite: {type: 'string', default: 'pipeline'},
  pairs: {type: 'string', default: '20'}, rate: {type: 'string', default: '48000'},
}});
const {suite} = values;
assert(['pipeline', 'routing'].includes(suite), 'Use --suite pipeline or --suite routing');
const pairs = Number(values.pairs);
const sampleRate = Number(values.rate);
assert(Number.isInteger(pairs) && pairs >= 6 && pairs <= 200 && pairs % 2 === 0,
  'Use an even --pairs count from 6 to 200');
assert([44100, 48000, 96000].includes(sampleRate), 'Unsupported --rate');
const warmups = 2;
const options = {encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 8 * 1024 * 1024};
const command = (bin, ...args) => execFileSync(bin, args, options).trim();
const renderOptions = {...options, env: {...process.env,
  AUDIOCODE_EXECUTION_AUDIT: '1', AUDIOCODE_RENDER_CACHE_MIB: '512'}};
const base = resolve('.audio/benchmarks/blood');
mkdirSync(base, {recursive: true});
await using scratch = await scratchDirectory(join(base, 'build-'));

// Copy each executable immediately. Cargo uses the same output path for both.
function build(backend) {
  const args = ['build', '--manifest-path', 'engine/Cargo.toml', '--release', '--locked',
    '--offline', '--bin', 'audio-engine', '--message-format=json-render-diagnostics'];
  if (backend === 'blood') args.push('--features', 'blood');
  const artifact = command('cargo', ...args).split('\n').map(line => JSON.parse(line))
    .find(m => m.reason === 'compiler-artifact' && m.target.name === 'audio-engine' && m.executable);
  assert(artifact && artifact.features.includes('blood') === (backend === 'blood'), 'Unexpected Cargo feature set');
  const bin = join(scratch.path, backend);
  copyFileSync(artifact.executable, bin);
  return {bin, sha256: hash(readFileSync(bin)), features: artifact.features};
}

const rust = build('rust');
const blood = build('blood');
assert.notEqual(rust.sha256, blood.sha256, 'Identical executables');
const metadata = {
  date: new Date().toISOString(), revision: command('git', 'rev-parse', 'HEAD'),
  dirty: Boolean(command('git', 'status', '--porcelain')),
  rust: rust.sha256, blood: blood.sha256, rustc: command('rustc', '--version'),
  bloodc: execFileSync('blood', ['--version'], {...options, cwd: 'engine/blood'}).trim(),
  platform: platform(), release: release(), arch: arch(), cpu: cpus()[0].model,
  parallelism: availableParallelism(), node: process.version, suite, sampleRate, pairs, warmups,
  rustFlags: process.env.RUSTFLAGS ?? null, bloodCpu: process.env.BLOOD_CPU ?? null,
};
const importImpulse = (bin, file, root) => JSON.parse(command(bin, 'import', '--source', file,
  '--as', 'bench/ir', '--project-root', root, '--artifact-root', root));

const scenarios = suite === 'routing' ? routingCases() : cases(scratch.path, (file, root) => importImpulse(rust.bin, file, root));
const rows = new Map();
for (const item of scenarios) {
  item.settings = {range: 'all', quality: 'preview', intent: 'preview', seed: 0,
    sampleRate, encoding: 'wav-f32', tail: 'truncate', ...item.options};
  item.irPath = join(scratch.path, item.name + '.json');
  item.optionsPath = join(scratch.path, item.name + '-options.json');
  writeFileSync(item.irPath, item.ir);
  writeFileSync(item.optionsPath, JSON.stringify(item.settings));
  for (const hit of item.hit ? [false, true] : [false]) {
    const name = item.name + (hit ? '-hit' : '');
    rows.set(name, {name, hit, settings: item.settings, irHash: hash(item.ir), samples: []});
  }
}

function render(item, root, bin, hit) {
  const args = ['render', '--ir', item.irPath, '--options', item.optionsPath,
    '--project-root', root, '--artifact-root', root, '--target', 'master'];
  const start = performance.now();
  const stdout = execFileSync(bin, args, renderOptions);
  const elapsedMs = performance.now() - start;
  const result = JSON.parse(stdout);
  assert.equal(hash(readFileSync(result.path)), result.encodedFileHash, 'WAV hash mismatch');
  const signature = checkRender(result, hit);
  const row = rows.get(item.name + (hit ? '-hit' : ''));
  row.signature ??= signature;
  assert.deepEqual(signature, row.signature, `Output or work changed for ${row.name} (${bin})`);
  if (hit) {
    const cold = rows.get(item.name).signature;
    assert.equal(signature.nativePcmHash, cold.nativePcmHash);
    assert.equal(signature.encodedFileHash, cold.encodedFileHash);
  }
  const {stages, peakRssBytes, processCpuMs} = result.executionAudit;
  return {elapsedMs, ...stages, dspCpuMs: stages.dspCpuMs ?? null,
    processCpuMs: processCpuMs ?? null, peakRssBytes: peakRssBytes ?? null};
}

// Rotate workload order and balance AB/BA within every case. Warm-ups use
// independent roots too. Only the explicit hit requests reuse artifacts.
for (let round = -warmups; round < pairs; round++) {
  for (let i = 0; i < scenarios.length; i++) {
    const index = (i + round + warmups) % scenarios.length;
    const item = scenarios[index];
    const order = (round + index) % 2 ? ['blood', 'rust'] : ['rust', 'blood'];
    await using workspace = await scratchDirectory(join(scratch.path, 'pair-'));
    const roots = {};
    for (const side of order) {
      roots[side] = join(workspace.path, side);
      mkdirSync(roots[side]);
      if (item.impulse) importImpulse(side === 'rust' ? rust.bin : blood.bin, item.impulse, roots[side]);
    }
    for (const hit of item.hit ? [false, true] : [false]) {
      const pair = {first: order[0]};
      for (const side of order) pair[side] = render(item, roots[side], side === 'rust' ? rust.bin : blood.bin, hit);
      if (round >= 0) rows.get(item.name + (hit ? '-hit' : '')).samples.push(pair);
    }
  }
  console.log(round < 0 ? 'Warm-up complete' : `Pair ${round + 1}/${pairs} complete`);
}
for (const row of rows.values()) {
  row.summary = Object.fromEntries(Object.keys(row.samples[0].rust).map(key => [key, compare(row.samples, key)]));
}
const report = {metadata, cases: [...rows.values()]};
const output = mkdtempSync(join(base, 'run-'));
writeFileSync(join(output, 'results.json'), JSON.stringify(report, null, 2) + '\n');
const text = markdown(report);
writeFileSync(join(output, 'report.md'), text);
writeFileSync(join(output, 'report.html'), dashboard([report]));
console.log(text, '\nReport and raw paired samples:', output);
