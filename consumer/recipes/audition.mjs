// Run from the consumer project directory: node audition.mjs ./sounds.ts [exportName ...]
// Renders every exported Instrument alone and prints one line of facts for each,
// so a sound can be compared with its written target and with the other sounds.
// Optional exports: `auditionNotes` maps names to pitches (others get one trigger)
// and `auditionDurations` maps names to held beats (default 1) for pads and risers.
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { Instrument, beats, note, projectContext, render, s, standalone } from 'audiocode';
const [file = './audiocode.project.ts', ...only] = process.argv.slice(2);
const module = await import(pathToFileURL(resolve(file)).href);
function selectInstruments() {
  const available = Object.keys(module).filter(name => module[name] instanceof Instrument);
  const missing = only.filter(name => !available.includes(name));
  if (available.length && !missing.length) return available.filter(name => !only.length || only.includes(name));
  const message = missing.length ? `Unknown Instrument export: ${missing.join(', ')}`
    : 'No Instrument exports. Use the passage recipe to hear the mix.';
  console.log(JSON.stringify({ ok: false, error: { code: 'INVALID_AUDITION', message } }));
  process.exitCode = 1;
  return [];
}
const executionContext = projectContext(pathToFileURL(resolve('audiocode.project.ts')));
/** @param {import('audiocode').Metric<number | { value: number }>} metric */
function round(metric, digits = 1) {
  const value = metric.value;
  if (metric.status !== 'ok' || value === null) return null;
  return Number((typeof value === 'number' ? value : value.value).toFixed(digits));
}
for (const name of selectInstruments()) {
  const pitch = module.auditionNotes?.[name] ?? null, held = module.auditionDurations?.[name] ?? null;
  const voice = module[name].id(`audition-${name}`);
  const part = (pitch || held ? note(pitch ?? 'C4', { duration: beats(held ?? 1) }).sound(voice)
    : s(voice).pattern('x')).id(`audition-${name}-part`);
  const { measurements: m, path } = await render(standalone(part, { executionContext }), 'master', { intent: 'analysis' });
  if (m.detail !== 'full') throw new Error('Solo audition needs full analysis.');
  const rms = m.envelope.rms.values;
  const top = rms.reduce((highest, level) => Math.max(highest ?? 0, level ?? 0), 0) ?? 0;
  const peakIndex = rms.indexOf(top);
  const fallen = rms.findIndex((level, index) => top > 0 && index > peakIndex && level !== null && level <= top / 10);
  console.log(JSON.stringify({
    name, pitch, beats: held, peakDbfs: round(m.peak.sample), lufs: round(m.loudness.integrated),
    centroidHz: round(m.spectrum.centroid, 0), attackMs: m.envelope.attack?.value ?? null,
    timeToPeakRmsMs: top > 0 ? peakIndex * m.envelope.rms.hop.value : null,
    decayTo20dBMs: fallen < 0 ? null : (fallen - peakIndex) * m.envelope.rms.hop.value,
    crest: round(m.crestFactor),
    // Energy in dBFS per band, keyed by the band's lower edge in Hz.
    bands: Object.fromEntries(m.spectrum.bands.map(band => [band.band.low.value, round(band.energy, 0)])),
    wav: path,
  }));
}
