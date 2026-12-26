import assert from 'node:assert/strict';
import test from 'node:test';
import {checkRender, compare, medianInterval} from '../benchmarks/blood/stats.mjs';

const pair = (a, b) => ({rust: {ms: a}, blood: {ms: b}});

test('Blood benchmark uses paired changes, independent of order and outliers', () => {
  const values = [pair(1, 2), pair(2, 1), pair(4, 2), pair(8, 4), pair(16, 8), pair(32, 16)];
  const result = compare(values, 'ms');
  assert.equal(result.rust, 6);
  assert.equal(result.blood, 3);
  assert.equal(result.changePct, -50);
  assert.equal(result.verdict, 'unclear'); // the six-pair interval still includes +100%
  assert.deepEqual(compare(values.reverse(), 'ms'), result);
  assert.equal(compare(Array(20).fill(pair(10, 8)), 'ms').verdict, 'lower');
  assert.equal(compare(Array(20).fill(pair(8, 10)), 'ms').verdict, 'higher');
  assert.equal(compare(Array(20).fill(pair(100, 103)), 'ms').verdict, 'unclear');
});

test('Blood benchmark interval uses conservative binomial order statistics', () => {
  const interval = medianInterval(Array.from({length: 20}, (_, i) => i + 1));
  assert.equal(interval.low, 6);
  assert.equal(interval.high, 15);
  assert.equal(interval.coverage, 1 - 2 * (1 + 20 + 190 + 1140 + 4845 + 15504) / 2 ** 20);
  assert.throws(() => medianInterval([1, 2, 3]));
});

test('Blood benchmark refuses invalid samples and skips ratios for cache-only stages', () => {
  assert.throws(() => compare([pair(1, NaN)], 'ms'));
  assert.equal(compare(Array(20).fill(pair(0, 0)), 'ms').changePct, null);
  assert.equal(compare(Array(20).fill(pair(null, null)), 'ms'), null);
  const digest = 'sha256:' + '0'.repeat(64);
  const hit = {cached: true, measurements: {}, nativePcmHash: digest, encodedFileHash: digest,
    executionAudit: {version: 'execution-audit-v1', stages: {
      commandSetupMs: 1, planningAndCacheMs: 2, dspMs: 0, measurementAndEncodingMs: 0, publicationMs: 1,
    }, work: {graphFrames: 0},
      emittedEndFrame: 200, requestedStartFrame: 50}};
  assert.equal(checkRender(hit, true).frames, 150);
  assert.throws(() => checkRender(hit, false), /cache state/);
  assert.throws(() => checkRender({...hit, cached: false}, false), /DSP execution/);
  hit.executionAudit.stages.dspMs = NaN;
  assert.throws(() => checkRender(hit, true), /Invalid dspMs/);
});

test('Blood benchmark keeps paired samples out of the standalone chart and escapes metadata', async () => {
  const {dashboard} = await import('../benchmarks/blood/dashboard.mjs');
  const metadata = {date: '2026-01-01T12:00:00Z', pairs: 20, sampleRate: 44100, revision: '01234567',
    cpu: '</script><img src=x>', bloodCpu: 'generic'};
  const report = {metadata, cases: [{name: 'noise', summary: {}, samples: ['raw-sample']}]};
  const page = dashboard([report, {...report, metadata: {...metadata, sampleRate: 48000, bloodCpu: null}}]);
  assert.match(page, /44\.1 kHz · Blood CPU generic/);
  assert.match(page, /48 kHz · Blood CPU default/);
  assert.doesNotMatch(page, /raw-sample|<img/);
  assert.equal(page.match(/<\/script>/g).length, 1);
});
