// Independent of installed engine toolchains. Keep the executable evidence,
// inputs and paired calculations verifiable after a backend is retired.
import assert from 'node:assert/strict';
import {compare, workloadTotals} from './stats.mjs';

// Keep the planned endpoints independent of the case builders, which need
// the compiled SDK. A valid single-case report is not a complete matrix job.
export const matrixWorkloads = {
  e2e: ['cli-tone', 'tune', 'tune-hit', 'tune-range', 'routing-export', 'routing-export-hit',
    'routing-analysis', 'routing-analysis-hit', 'effect-automation', 'nonlinear', 'stretch-pitch',
    'stretch-pitch-hit', 'glasshouse', 'double-take'],
  live: ['live-tune', 'live-routing', 'live-glasshouse', 'live-double-take'],
  pipeline: ['tone', 'routing', 'noise', 'oscillators', 'automation', 'filters', 'convolution',
    'preview', 'preview-hit', 'range', 'export', 'export-hit', 'voices'],
  routing: ['routing', 'mix', 'multiply', 'multiply-scalar', 'multiply-control', 'gain', 'pan-linear', 'pan-equal-power'],
  web: ['v0-tone', 'v0.2-beat', 'v0.2-tune', 'v0.3-routing'],
  companion: ['player-tune', 'player-routing', 'player-glasshouse', 'player-double-take'],
};

export function checkMatrixWorkloads({metadata, cases}) {
  assert.equal(metadata.comparison, 'standalone');
  const expected = matrixWorkloads[metadata.suite];
  assert.deepEqual(cases.map(row => row.name).toSorted(), expected.toSorted(), 'Incomplete ' + metadata.suite + ' job');
  for (const {name, hit} of cases) assert.equal(Boolean(hit), name.endsWith('-hit'), 'Wrong cache state for ' + name);
}

export function matrixJobs({pairs, rates, web}) {
  assert(Number.isInteger(pairs) && pairs >= 6 && pairs <= 200 && pairs % 2 === 0);
  assert(Array.isArray(rates) && rates.length && new Set(rates).size === rates.length);
  assert(rates.every(rate => [44100, 48000, 96000].includes(rate)));
  assert.equal(typeof web, 'boolean');
  const jobs = [];
  function add(suite, sampleRate, audit) {
    const id = [suite, sampleRate, audit ? 'profiled' : 'production'].join('-');
    jobs.push({id, suite, sampleRate, audit, pairs});
  }
  for (const rate of rates) {
    add('e2e', rate, false);
    add('live', rate, false);
    add('pipeline', rate, true);
    add('routing', rate, true);
    add('e2e', rate, true);
    add('live', rate, true);
  }
  if (web) {
    add('web', 48000, false);
    add('companion', 48000, false);
  }
  return jobs;
}

export function checkSamples({metadata, cases, totals}) {
  assert(cases.length && new Set(cases.map(row => row.name)).size === cases.length);
  for (const row of cases) {
    const {samples} = row;
    assert.equal(samples.length, metadata.pairs, row.name);
    if (metadata.suite === 'web') {
      const {rust, blood, frames, tracks, signal} = row.signature;
      assert(Number.isSafeInteger(frames) && frames > 0);
      assert.deepEqual(blood, rust, 'Mismatched Wasm output for ' + row.name);
      assert.match(rust.wavHash, /^sha256:[a-f0-9]{64}$/);
      assert.deepEqual(rust.planes.map(p => p.name),
        ['master', ...tracks.map(id => 'track:' + id), ...(signal ? ['signal'] : [])]);
      for (const plane of rust.planes) assert.match(plane.pcmHash, /^sha256:[a-f0-9]{64}$/);
      assert.equal(rust.planes[0].pcmHash, rust.pcmHash);
    }
    for (const side of ['rust','blood']) {
      assert.equal(samples.filter(x => x.first === side).length, metadata.pairs / 2, 'Unbalanced ' + row.name);
      for (const pair of samples) {
        assert(pair[side].elapsedMs > 0);
        if (metadata.suite === 'package') {
          const {elapsedMs, prepareMs, exportMs} = pair[side];
          assert(prepareMs > 0 && exportMs > 0);
          assert(Math.abs(prepareMs + exportMs - elapsedMs) < 1e-6);
          assert.equal(row.signature.frames, 1440000);
          assert.equal(row.signature.sources.length, 3);
          assert.match(metadata.archive, /^sha256:[a-f0-9]{64}$/);
        }
        if (metadata.suite === 'companion') {
          const {elapsedMs, responseMs, decodeMs, gaps, gapMs} = pair[side];
          assert(elapsedMs >= decodeMs && decodeMs >= responseMs && responseMs > 0);
          assert(Number.isSafeInteger(gaps) && gaps >= 0);
          assert.equal(gapMs === 0, gaps === 0);
          assert.equal(row.signature.frames, 96000);
          assert.match(row.signature.pcmHash, /^sha256:[a-f0-9]{64}$/);
        }
        if (metadata.suite === 'live') {
          const {packetTimesMs, packetMedianMs, packetP95Ms, packetTotalMs} = pair[side];
          assert.equal(packetTimesMs.length, 20);
          const sorted = packetTimesMs.toSorted((a, b) => a - b);
          assert.equal(packetMedianMs, (sorted[9] + sorted[10]) / 2);
          assert.equal(packetP95Ms, sorted[18]);
          assert.equal(packetTotalMs, packetTimesMs.reduce((a, b) => a + b, 0));
        }
      }
    }
    const metrics = Object.keys(samples[0].rust).filter(key => key !== 'packetTimesMs');
    const summary = Object.fromEntries(metrics.map(key => [key, compare(samples, key)]));
    assert.deepEqual(row.summary, summary, 'Statistics differ for ' + row.name);
  }
  assert.deepEqual(totals, workloadTotals(cases), 'Workload sums differ');
}

// Compare the same job with and without execution counters. Only profiled
// native renders expose the internal processing extent.
export function checkPairing(first, report) {
  const keys = ['revision', 'dirty', 'node', 'arch', 'cpu', 'platform', 'release', 'bloodc', 'rustc',
    'sdk', 'sdkRuntime', 'glibc', 'cpuList', 'cxx', 'cpuMax', 'memoryMax', 'parallelism', 'pairs', 'warmups', 'rustFlags', 'bloodCc'];
  if (report.metadata.suite !== 'web') {
    keys.push('bloodCpu', 'bloodThreads', 'bloodLtoRequested', 'bloodNoLto', 'rust', 'blood', 'rustBytes', 'bloodBytes');
    assert.deepEqual(report.metadata.engineProfiles, first.metadata.engineProfiles, 'Renderer profiles changed');
  }
  for (const key of keys) {
    assert.equal(report.metadata[key], first.metadata[key], 'Benchmark environment changed at ' + key);
  }
  if (report.metadata.suite !== first.metadata.suite || report.metadata.sampleRate !== first.metadata.sampleRate) return;
  const outputs = ({cases}) => cases.map(({name, input, settings, signature}) => {
    const {processingStart, processingEnd, ...result} = signature;
    return {name, input, settings, result};
  });
  assert.deepEqual(outputs(first), outputs(report), 'Profiling changed inputs or output');
}
