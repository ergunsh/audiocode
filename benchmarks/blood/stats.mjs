import assert from 'node:assert/strict';

function median(sorted) {
  const mid = Math.floor(sorted.length / 2);
  return (sorted[mid] + sorted[sorted.length - 1 - mid]) / 2;
}

// Central distribution-free interval for the population median, using
// order statistics from paired changes. Exclude at most 2.5% per tail
// under Binomial(n, 1/2). No normality assumption for process start times.
// For several endpoints, Bonferroni divides the tail budget across
// them. It does not require the different workloads to be independent.
export function medianInterval(sorted, familySize = 1) {
  assert(Number.isSafeInteger(familySize) && familySize >= 1);
  const n = sorted.length;
  assert(n >= 6 && n <= 200);
  let probability = 2 ** -n;
  let tail = 0;
  let k = 0;
  while (tail + probability <= 0.025 / familySize) {
    tail += probability;
    probability *= (n - k) / (k + 1);
    k++;
  }
  if (k === 0) return null; // Too few pairs for a finite simultaneous interval.
  return {low: sorted[k - 1], high: sorted[n - k], coverage: 1 - 2 * tail};
}

export function compare(pairs, metric, familySize = 1) {
  const sorted = values => values.sort((a, b) => a - b);
  const values = backend => pairs.map(pair => pair[backend][metric]);
  const rust = values('rust');
  const blood = values('blood');
  if ([...rust, ...blood].every(v => v === null)) return null;
  assert([...rust, ...blood].every(v => Number.isFinite(v) && v >= 0), metric);
  // A cache hit skips DSP and encoding. Never turn 0/0 into a speedup.
  const changes = rust.every(v => v > 0) ? sorted(rust.map((v, i) => 100 * (blood[i] / v - 1))) : null;
  const interval = changes && medianInterval(changes, familySize);
  return {
    rust: median(sorted(rust)), blood: median(sorted(blood)),
    changePct: changes && median(changes), interval,
    verdict: !interval ? 'n/a' : interval.high < -5 ? 'lower' : interval.low > 5 ? 'higher' : 'unclear',
  };
}

export function checkRender(result, hit, unauditedRange) {
  const {executionAudit: audit, nativePcmHash, encodedFileHash, measurements} = result;
  assert.equal(result.cached, hit, 'Unexpected cache state');
  for (const digest of [nativePcmHash, encodedFileHash]) assert.match(digest, /^sha256:[a-f0-9]{64}$/);
  if (unauditedRange) {
    assert(audit == null, 'Unexpected execution counters');
    const frames = unauditedRange.endFrame - unauditedRange.startFrame;
    assert(Number.isSafeInteger(frames) && frames > 0 && measurements, 'Empty or unmeasured render');
    return {nativePcmHash, encodedFileHash, measurements, frames};
  }
  assert.equal(audit.version, 'execution-audit-v1');
  for (const stage of ['commandSetupMs', 'planningAndCacheMs', 'dspMs', 'measurementAndEncodingMs', 'publicationMs']) {
    assert(Number.isFinite(audit.stages[stage]) && audit.stages[stage] >= 0, `Invalid ${stage}`);
  }
  assert.equal(audit.stages.dspMs === 0, hit, 'Unexpected DSP execution');
  assert(audit.emittedEndFrame > audit.requestedStartFrame, 'Empty render');
  assert(measurements && audit.work, 'Missing measurements or work counters');
  // Timing scopes are nested and vary by run. Only compare actual work.
  const {scopeMs, ...work} = audit.work;
  return {nativePcmHash, encodedFileHash, measurements, work,
    processingStart: audit.processingStartFrame, processingEnd: audit.processingEndFrame,
    frames: audit.emittedEndFrame - audit.requestedStartFrame};
}

// Preserve pairing when reporting a fixed mix of workloads. A round runs
// each request exactly once per engine. Add times inside the round before
// computing medians, with cold requests and cache hits kept separate.
export function workloadTotals(cases, familySize = 1) {
  // Percentiles, per-packet medians and resident set sizes are not additive.
  const durations = ['elapsedMs', 'commandSetupMs', 'planningAndCacheMs', 'dspMs',
    'measurementAndEncodingMs', 'publicationMs', 'dspCpuMs', 'processCpuMs',
    'firstAudioMs', 'openMs', 'packetTotalMs', 'editToAudioMs', 'seekToAudioMs', 'responseMs', 'decodeMs'];
  const groups = [];
  for (const hit of [false, true]) {
    const rows = cases.filter(c => Boolean(c.hit) === hit);
    if (rows.length < 2) continue;
    const count = rows[0].samples.length;
    assert(rows.every(row => row.samples.length === count), 'Missing benchmark rounds');
    const samples = Array.from({length: count}, (_, i) => {
      const pair = {rust: {}, blood: {}};
      for (const key of durations) {
        if (!rows.every(row => Number.isFinite(row.samples[i].rust[key]) && Number.isFinite(row.samples[i].blood[key]))) continue;
        for (const side of ['rust', 'blood']) {
          pair[side][key] = rows.reduce((time, row) => time + row.samples[i][side][key], 0);
        }
      }
      assert(Object.hasOwn(pair.rust, 'elapsedMs'), 'Missing elapsed time');
      return pair;
    });
    const summary = Object.fromEntries(Object.keys(samples[0].rust).map(key => [key, compare(samples, key, familySize)]));
    groups.push({hit, cases: rows.map(r => r.name), summary});
  }
  return groups;
}
