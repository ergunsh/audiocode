// Read the analysis through the native API as well as comparing the stored
// taps. Decimal decoding, selection and aggregation happen after rendering.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { sha256 } from './engine-pair.mjs';

const hz = value => ({ unit: 'hz', value });
const seconds = value => ({ unit: 'seconds', value });
const range = (start, end) => ({ kind: 'time-range', start: seconds(start), end: seconds(end) });

function queryResult(response, rendered) {
  if (response.status === 'unavailable') {
    assert.equal(response.value, null);
    assert.deepEqual(response.diagnostics, []);
    return response;
  }
  assert.equal(response.status, 'ok', JSON.stringify(response.error));
  const bytes = readFileSync(response.analysisManifestPath, 'utf8');
  const { identity, method, queryHash, schemaVersion } = JSON.parse(bytes);
  // Hash exactly what was written, preserving each serializer's numeric spelling.
  const text = bytes.slice('{"identity":'.length, bytes.lastIndexOf(',"method":'));
  assert.deepEqual(JSON.parse(text), identity);
  assert.equal(sha256(text), queryHash);
  assert.equal(basename(response.analysisManifestPath), queryHash.slice(7) + '.manifest.json');
  assert.equal(identity.renderHash, rendered.renderHash);
  assert.match(identity.engineProfileHash, /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(identity.value, response.value);
  const { tapReference, tapReferences, renderHash, engineProfileHash, ...common } = identity;
  const references = (tapReferences ?? [tapReference]).map(ref => {
    const source = rendered.analysisTaps.find(t => t.tapHash === ref.tapHash);
    assert(source);
    const { measurementsJson, ...actual } = source;
    assert.deepEqual(actual, ref);
    return ref.address;
  });
  return { status: response.status, method, schemaVersion, references, ...common };
}

export function verifyQueries(key, results, reference, query) {
  const sources = results.blood.analysisTaps.map(tap => tap.address).filter(address => address.summingPoint);
  if (!sources.length) return 0;
  const groups = Map.groupBy(sources, a => a.summingPoint);
  const [main] = [...groups.values()].sort((a, b) => b.length - a.length);
  const ids = sources.map(a => a.id);
  const [a, b] = [...main, ...sources].map(s => s.id)
    .filter((id, i, all) => all.indexOf(id) === i && ids.indexOf(id) === ids.lastIndexOf(id));
  const requests = [['contributors', { summingPoint: main[0].summingPoint,
    band: { kind: 'frequency-band', low: hz(57.5), high: hz(1050) } }]];
  if (new Set(ids).size === ids.length) requests.push(['occupancy', {}]);
  if (a) requests.push(['dynamics', { node: a }], ['transients', { node: b ?? a }]);
  if (b) requests.push(['spectral-overlap', { a, b }], ['phase-correlation', { pairs: [[a,b], [b,a]] }]);
  const spans = [{}];
  if (key.startsWith('arrangement-duck/')) {
    // Include a partially covered RMS series and a range too short for an FFT.
    spans.push({ range: range(.0035, .25) }, { range: range(.011, .031) });
  }
  for (const [command, options] of requests) {
    for (const [i, extra] of spans.entries()) {
      reference.verify(key + '/' + command + '/' + i, side =>
        queryResult(query(side, command, { ...options, ...extra }), results[side]));
    }
  }
  return requests.length * spans.length;
}
