// The same native measurements describe the master, a reference, and each tap.
// Keep summaries compact. Preserve nulls and full time series in the detail file.
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { arrange, audioClip, bpm, bus, contributors, eq, hz, master, project, render, sample } from 'audiocode';

/** @typedef {Extract<import('audiocode').Measurements, { detail: 'full' }>} Full */
/** @param {number | null | undefined} x */
const round = x => x == null ? null : Number(x.toFixed(3));
/** @param {number} x */
const db = x => x > 0 ? round(20 * Math.log10(x)) : null;

/** @param {Full} m */
export function balance(m) {
  return {
    bandsDbFS: Object.fromEntries(m.spectrum.bands.map(({ band, energy }) =>
      [band.low.value + '-' + band.high.value, round(energy.value?.value)])),
    truePeakDbTP: round(m.peak.truePeak.value?.value),
    clippedSamples: m.clipping.samples,
    crestDb: db(m.crestFactor.value ?? 0),
    loudnessRangeLU: round(m.loudness.range.value?.value),
    stereoCorrelation: round(m.stereo.correlation.value),
    sideToMidDb: round(m.stereo.midSideBalance.value?.value),
    transientsPerSecond: round(m.transients.densityPerSecond),
  };
}

/** @param {Record<string, number | null>} first @param {Record<string, number | null>} current @param {number} offset */
export function matchedDelta(first, current, offset) {
  return Object.fromEntries(Object.entries(current).map(([band, level]) => {
    const other = first[band];
    return [band, level == null || other == null ? null : round(level - other + offset)];
  }));
}

/** @param {string} path @param {Buffer} bytes */
async function publish(path, bytes) {
  try {
    await writeFile(path, bytes, { flag: 'wx' });
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
    if (!(await readFile(path)).equals(bytes)) throw error;
  }
}

// Measure the native 50 ms RMS envelope after a low-pass on an isolated copy.
// No beat or tempo assumptions about external audio.
/** @param {string} root @param {string} name */
export async function lowEnd(root, name) {
  const song = arrange(audioClip(sample(name))).id('listen');
  const low = bus({ id: 'low', input: song, chain: [eq([{ type: 'lowpass', frequency: hz(120) }])] });
  const score = project({ tempo: bpm(60), arrangement: song, executionContext: { projectRoot: root },
    master: master({ input: low }) });
  const { measurements: m } = await render(score, 'master', { sampleRate: 48000, intent: 'export', tail: 'truncate' });
  if (m.detail !== 'full') throw new Error('Missing low-pass measurements.');
  const rms = m.envelope.rms;
  const values = rms.values.filter(x => x !== null).sort((a, b) => a - b);
  /** @param {number} q */
  const percentile = q => db(values[Math.floor(q * (values.length - 1))] ?? 0);
  return { rms, levels: { quietDbFS: percentile(.1), loudDbFS: percentile(.9) } };
}

/**
 * @param {import('audiocode').AudioProject} score
 * @param {import('audiocode').RenderResult} take
 * @param {string} scratch
 * @param {string | undefined} point
 * @param {number} from @param {number} to
 */
export async function inspect(score, take, scratch, point, from, to) {
  const { analysisTaps, renderHash, manifestPath } = take;
  const buses = analysisTaps.filter(t => t.address.kind === 'bus').map(t => t.address.id);
  if (point && !buses.includes(point)) throw new Error('Choose a captured bus. Available: ' + buses.join(', '));
  const shares = point ? await contributors(score, { renderHash, summingPoint: point, band: hz(from, to) }) : undefined;
  const report = join(dirname(manifestPath), 'inspection-v1-' + renderHash.slice(7) + '.json');
  const { rms, levels } = await lowEnd(scratch, 'after');
  // Include inputIndex and summingPoint. A signal can appear on multiple routes.
  const detail = { renderHash, lowPass120HzRms: rms,
    taps: analysisTaps.map(({ address, measurements }) => ({
      address, ...balance(measurements), rms: measurements.envelope.rms,
      loudness: measurements.loudness, transients: measurements.transients,
    })) };
  await publish(report, Buffer.from(JSON.stringify(detail) + '\n'));
  return { report, buses, lowPass120Hz: levels,
    ...(shares && { contributions: { bus: point, bandHz: [from, to], ...shares } }) };
}
