// Compact, host-specific regression corpus. Never record the candidate as its
// own reference. A new corpus is written only after every comparison passes.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { sha256 } from './engine-pair.mjs';

const version = 'audiocode-render-reference-v1';
const host = process.platform + '-' + process.arch;
function fingerprint(value) {
  // Object key order and float formatting belong to the serializers. Arrays,
  // PCM and encoded digests, normalized numbers and every public field matter.
  return sha256(JSON.stringify(value, (_, x) => x && typeof x === 'object' && !Array.isArray(x)
    ? Object.fromEntries(Object.keys(x).sort().map(key => [key, x[key]])) : x));
}

export function renderReference({ record, replay }) {
  assert(!(record && replay), 'Choose either --record or --replay');
  if (record) assert(!existsSync(record), 'Choose a new reference path');
  const expected = replay ? JSON.parse(readFileSync(replay, 'utf8')) : null;
  if (replay) {
    assert.equal(expected.version, version);
    assert.equal(expected.host, host, 'Use a reference captured on this host platform');
    assert.match(expected.rust, /^sha256:[a-f0-9]{64}$/);
  }
  const checks = Object.create(null);
  function verify(key, run) {
    assert(!Object.hasOwn(checks, key), 'Duplicate comparison ' + key);
    const original = replay ? null : run('rust');
    const actual = run('blood');
    if (!replay) assert.deepEqual(actual, original, 'Engine mismatch at ' + key);
    if (replay || record) {
      const digest = fingerprint(replay ? actual : original);
      if (replay) assert.equal(digest, expected.checks[key], 'Reference mismatch at ' + key);
      checks[key] = digest;
    }
    return actual;
  }
  function finish(rust, profiles) {
    if (replay) {
      assert.deepEqual(profiles, expected.profiles, 'Rendering profiles changed');
      assert.deepEqual(Object.keys(checks).sort(), Object.keys(expected.checks).sort(), 'Fixture coverage changed');
    }
    if (record) {
      assert.match(rust, /^sha256:[a-f0-9]{64}$/);
      writeFileSync(record, JSON.stringify({ version, host, rust, profiles, checks }, null, 2) + '\n', { flag:'wx' });
    }
    return { reference: replay ? 'recorded' : 'live', fingerprints:Object.keys(checks).length };
  }
  return { verify, finish };
}
