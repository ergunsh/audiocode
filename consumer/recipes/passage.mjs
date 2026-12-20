// node passage.mjs project.ts firstBar barCount [previousHash | --reference file --at seconds] [--inspect]
import { execFile } from 'node:child_process';
import { link, mkdtemp, readFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { bars, projectContext, render } from 'audiocode';
import { balance, inspect, lowEnd, matchedDelta } from './listening.mjs';
import { reference } from './reference.mjs';

const rate = 48000;
/** @param {string} text */
const positive = text => /^[1-9]\d*$/.test(text) && Number.isSafeInteger(Number(text));

/** @param {string[]} args */
function options(args) {
  const { positionals, values, tokens } = parseArgs({ args, allowPositionals: true, tokens: true, options: {
    reference: { type: 'string' }, at: { type: 'string' }, inspect: { type: 'boolean' },
    bus: { type: 'string' }, band: { type: 'string' },
  } });
  const flags = tokens.filter(t => t.kind === 'option').map(t => t.name);
  if (new Set(flags).size !== flags.length) throw new Error('Use each audition option once.');
  const [file, start = '', count = '', previous, ...extra] = positionals;
  const from = Number(start) - 1, to = from + Number(count);
  if (!file || !positive(start) || !positive(count) || !Number.isSafeInteger(to) || extra.length ||
      (previous !== undefined && !/^sha256:[a-f0-9]{64}$/.test(previous))) {
    throw new Error('Use a first bar (starting at 1), a bar count and optionally the previous render hash.');
  }
  if (values.reference === '' || (previous && values.reference)) {
    throw new Error('Compare with either a previous render hash or one reference file.');
  }
  const at = Number(values.at ?? 0);
  if (values.at !== undefined && (!values.reference || !values.at.trim() || !Number.isFinite(at) ||
      at < 0 || !Number.isSafeInteger(Math.round(at * rate)))) {
    throw new Error('Use --at with --reference and a non-negative offset in seconds.');
  }
  const [low, high] = (values.band ?? '20-120').split('-').map(Number);
  if (values.bus === '' || (values.band !== undefined && (!values.bus ||
      !/^\d+(?:\.\d+)?-\d+(?:\.\d+)?$/.test(values.band) || !(low >= 20 && low < high && high <= 20000)))) {
    throw new Error('Choose a bus with --bus ID and optionally --band low-high in Hz (20 to 20000).');
  }
  return { file, start, count, previous, from, to, low, high, ...values, offset: Math.round(at * rate) / rate };
}

/**
 * @param {string} path @param {import('audiocode').Measurements} measurements @param {string} hash
 */
function take(path, measurements, hash) {
  if (measurements.detail !== 'full') throw new Error('Missing full passage measurements.');
  const level = measurements.loudness.integrated.value?.value;
  const peak = measurements.peak.truePeak.value?.value;
  if (level == null || peak == null || !Number.isFinite(level) || !Number.isFinite(peak)) {
    throw new Error('Choose a longer, audible passage for comparison.');
  }
  return { path, level, peak, hash, measurements };
}

/** @param {string} dir @param {string} previous @param {import('audiocode').RenderResult} current
 * @param {{startFrame:number,endFrame:number}} range @param {string} quality @param {string} encoding */
async function savedTake(dir, previous, current, range, quality, encoding) {
  const baseline = join(dir, previous.slice(7));
  const before = JSON.parse(await readFile(baseline + '.manifest.json', 'utf8').catch(error => {
    if (error.code === 'ENOENT') throw new Error('Previous take missing. Save a new passage in this project first.');
    throw error;
  }));
  if (before.renderHash !== previous || before.target !== 'master' || before.sampleRate !== rate ||
      before.quality !== quality || before.output.encoding !== encoding ||
      before.range.startFrame !== range.startFrame || before.range.endFrame !== range.endFrame) {
    throw new Error('Choose a master take from the same time range at 48 kHz.');
  }
  if (before.output.nativePcmHash === current.nativePcmHash) throw new Error('These bars have identical audio.');
  return take(baseline + '-master.wav', before.measurements, before.output.encodedFileHash);
}

/** @param {string[]} args */
async function audition(args) {
  const opts = options(args);
  const { file, start, count, previous, from, to } = opts;
  const url = pathToFileURL(resolve(file));
  const { default: score } = await import(url.href);
  if (score?.kind !== 'audio-project-v0.1') throw new Error('Expected a default AudioProject export.');
  const music = score.executionContext ? score : { ...score, executionContext: projectContext(url) };
  // Only inspection needs the more expensive native route captures.
  const inspecting = opts.inspect || opts.bus !== undefined;
  const current = await render(music, 'master', { range: bars(from, to), sampleRate: rate,
    intent: inspecting ? 'analysis' : 'export', quality: 'final', tail: 'truncate' });
  const dir = dirname(current.manifestPath);
  const { range, quality, output } = JSON.parse(await readFile(current.manifestPath, 'utf8'));
  const frames = range.endFrame - range.startFrame;
  const after = take(current.path, current.measurements, current.encodedFileHash);
  const result = {
    wav: current.path, frames, renderHash: current.renderHash,
    lufs: after.level, balance: balance(after.measurements), manifest: current.manifestPath,
    compare: process.env.npm_lifecycle_event === 'audition'
      ? 'npm run audition -- ' + start + ' ' + count + ' ' + current.renderHash
      : [process.execPath, process.argv[1], file, start, count, current.renderHash],
  };
  if (!previous && !opts.reference && !inspecting) return result;

  // Stage next to the destination for atomic, no-overwrite publication.
  const scratch = await mkdtemp(join(dir, '.audition-'));
  try {
    const saved = previous ? await savedTake(dir, previous, current, range, quality, output.encoding) : undefined;
    const source = opts.reference ? await reference(opts.reference, opts.offset, frames, scratch) : undefined;
    const path = join(scratch, 'pair.wav');
    /** @param {ReturnType<typeof take>} t */
    const descriptor = ({ path, level, peak, hash }) => ({ path, level, peak, hash });
    const details = await processAudio({
      frames, after: descriptor(after), inspect: !!inspecting,
      first: saved ? { saved: descriptor(saved) } : source ? { reference: source } : undefined,
    }, path);
    const inspection = inspecting
      ? await inspect(music, current, details.rms, opts.bus, opts.low, opts.high) : undefined;
    if (!saved && !source) return { ...result, inspection };
    const first = saved?.measurements ?? details.measurements;
    const firstBalance = balance(first);
    const firstLufs = first.loudness.integrated.value.value;
    const offsetDb = firstLufs - after.level;
    const { hash, secondAt, targetLufs } = details.comparison;
    const wav = join(dir, 'comparison-' + hash.slice(7) + '.wav');
    try {
      await link(path, wav);
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
      if (!(await readFile(path)).equals(await readFile(wav))) throw error;
    }
    const priorLow = inspection && lowEnd(details.priorRms).levels;
    return { ...result, inspection, comparison: {
      wav, secondAt, targetLufs, first: opts.reference ? { reference: resolve(opts.reference), atSeconds: opts.offset } : { renderHash: previous },
      firstLufs, firstBalance,
      matchedDeltaDb: matchedDelta(firstBalance.bandsDbFS, result.balance.bandsDbFS, offsetDb),
      ...(inspection && priorLow && {
        firstLowPass120Hz: priorLow,
        matchedLowPass120HzDeltaDb: matchedDelta(priorLow, inspection.lowPass120Hz, offsetDb),
      }),
    } };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

// Resolve from the installed SDK, including hoisted and multi-host packages.
/** @param {object} request @param {string} path */
async function processAudio(request, path) {
  const module = new URL('./native-engine.js', import.meta.resolve('audiocode'));
  const { resolveNativeEngine } = await import(module.href);
  try {
    const { stdout } = await promisify(execFile)(resolveNativeEngine(), [
      'audition', '--options', JSON.stringify(request), '--output', path,
    ], { maxBuffer: 64 * 1024 * 1024 });
    return JSON.parse(stdout);
  } catch (error) {
    if (error instanceof Error && 'stdout' in error && typeof error.stdout === 'string' && error.stdout) {
      const { code, message } = JSON.parse(error.stdout).error;
      throw Object.assign(new Error(message), { code });
    }
    throw error;
  }
}

try {
  console.log(JSON.stringify(await audition(process.argv.slice(2))));
} catch (error) {
  const code = error instanceof Error && 'code' in error ? error.code : 'INVALID_AUDITION';
  const message = error instanceof Error ? error.message : String(error);
  console.log(JSON.stringify({ ok: false, error: { code, message } }));
  process.exitCode = 1;
}
