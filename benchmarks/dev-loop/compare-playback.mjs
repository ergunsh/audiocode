// After npm run build, compare a saved engine with the working build on a
// trusted score. Example from the repository root with Node 24+
// node --experimental-transform-types benchmarks/dev-loop/compare-playback.mjs examples/v0.2-beat.ts /tmp/old-engine engine/target/release/audio-engine
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {prepareProject} from '../../dist/runtime.js';
import {NativeDevSession} from '../../dist/dev/native-session.js';

const {positionals, values} = parseArgs({
  allowPositionals: true,
  options: {rate: {type: 'string', default: '48000'}, 'budget-mib': {type: 'string'}},
});
assert.equal(positionals.length, 3, 'Expected a score path and two engine paths');
const [score, ...engines] = positionals;
const rate = Number(values.rate);
assert([44100, 48000, 96000].includes(rate), 'Unsupported sample rate');
const budget = values['budget-mib'] === undefined ? undefined : Number(values['budget-mib']) * 1024 ** 2;
assert(budget === undefined || (Number.isSafeInteger(budget) && budget > 0), 'Invalid memory budget');
const {default: project} = await import(pathToFileURL(resolve(score)).href);
const {prepared} = await prepareProject(project);

function summary(engine, times) {
  const sorted = times.toSorted((a, b) => a - b);
  const quantile = p => sorted[Math.ceil(sorted.length * p) - 1].toFixed(2);
  return {
    engine, packets: times.length,
    meanMs: (times.reduce((a, b) => a + b, 0) / times.length).toFixed(2),
    medianMs: quantile(.5), p95Ms: quantile(.95), over100Ms: times.filter(t => t > 100).length,
  };
}

// Alternate which process renders first. Only time the native session round
// trip, leaving preparation and the comparison outside the measurement.
const sessions = [];
const times = [[], []];
try {
  for (const engine of engines) {
    process.env.AUDIOCODE_ENGINE = resolve(engine);
    sessions.push(await NativeDevSession.open(prepared, rate, 'interactive', undefined, budget));
  }
  const {durationFrames, firstAdvanceFrames, maxAdvanceFrames} = sessions[0].opened;
  assert.equal(sessions[1].opened.durationFrames, durationFrames);
  let start = 0;
  while (start < durationFrames) {
    const end = Math.min(durationFrames, start + (start ? maxAdvanceFrames : firstAdvanceFrames));
    const packets = [];
    for (const i of times[0].length % 2 ? [1, 0] : [0, 1]) {
      const before = performance.now();
      packets[i] = await sessions[i].advanceFrames(start, end);
      times[i].push(performance.now() - before);
    }
    assert.equal(packets[0].contentHash, packets[1].contentHash, `Audio differs at frame ${start}`);
    assert.deepEqual(packets[0].channelPeaks, packets[1].channelPeaks, `Meters differ at frame ${start}`);
    start = end;
  }
  console.log(`Matched audio and meters for ${durationFrames} frames at ${rate} Hz`);
  console.table(engines.map((engine, i) => summary(engine, times[i])));
} finally {
  await Promise.all(sessions.map(session => session.close()));
}
