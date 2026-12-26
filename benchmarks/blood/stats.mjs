import assert from 'node:assert/strict';

function median(sorted) {
  const mid = Math.floor(sorted.length / 2);
  return (sorted[mid] + sorted[sorted.length - 1 - mid]) / 2;
}

// Central distribution-free interval for the population median, using
// order statistics from paired changes. Exclude at most 2.5% per tail
// under Binomial(n, 1/2). No normality assumption for process start times.
export function medianInterval(sorted) {
  const n = sorted.length;
  assert(n >= 6 && n <= 200);
  let probability = 2 ** -n;
  let tail = 0;
  let k = 0;
  while (tail + probability <= 0.025) {
    tail += probability;
    probability *= (n - k) / (k + 1);
    k++;
  }
  return {low: sorted[k - 1], high: sorted[n - k], coverage: 1 - 2 * tail};
}

export function compare(pairs, metric) {
  const sorted = values => values.sort((a, b) => a - b);
  const values = backend => pairs.map(pair => pair[backend][metric]);
  const rust = values('rust');
  const blood = values('blood');
  if ([...rust, ...blood].every(v => v === null)) return null;
  assert([...rust, ...blood].every(v => Number.isFinite(v) && v >= 0), metric);
  // A cache hit skips DSP and encoding. Never turn 0/0 into a speedup.
  const changes = rust.every(v => v > 0) ? sorted(rust.map((v, i) => 100 * (blood[i] / v - 1))) : null;
  const interval = changes && medianInterval(changes);
  return {
    rust: median(sorted(rust)), blood: median(sorted(blood)),
    changePct: changes && median(changes), interval,
    verdict: !interval ? 'n/a' : interval.high < -5 ? 'lower' : interval.low > 5 ? 'higher' : 'unclear',
  };
}

export function checkRender(result, hit) {
  const {executionAudit: audit, nativePcmHash, encodedFileHash, measurements} = result;
  assert.equal(result.cached, hit, 'Unexpected cache state');
  assert.equal(audit.version, 'execution-audit-v1');
  for (const stage of ['commandSetupMs', 'planningAndCacheMs', 'dspMs', 'measurementAndEncodingMs', 'publicationMs']) {
    assert(Number.isFinite(audit.stages[stage]) && audit.stages[stage] >= 0, `Invalid ${stage}`);
  }
  assert.equal(audit.stages.dspMs === 0, hit, 'Unexpected DSP execution');
  assert(audit.emittedEndFrame > audit.requestedStartFrame, 'Empty render');
  assert(measurements && audit.work, 'Missing measurements or work counters');
  for (const digest of [nativePcmHash, encodedFileHash]) assert.match(digest, /^sha256:[a-f0-9]{64}$/);
  // Timing scopes are nested and vary by run. Only compare actual work.
  const {scopeMs, ...work} = audit.work;
  return {nativePcmHash, encodedFileHash, measurements, work,
    processingStart: audit.processingStartFrame, processingEnd: audit.processingEndFrame,
    frames: audit.emittedEndFrame - audit.requestedStartFrame};
}
