// Independent deterministic stereo test signals. Compute the expected
// planar hash from each source word before either engine imports it.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sha256 } from './engine-pair.mjs';
import { sampleProjects } from './sample-projects.mjs';
import { encodeWav } from './production-capture.mjs';

function testSource({ channels, frames, logicalName, sampleRate }, format) {
  const pulse = logicalName === 'irs/short';
  const channel = ch => Array.from({length: frames}, (_, i) => {
    if (pulse) return i === ch ? .375 : i === 51 + ch * 7 ? -.25 : 0;
    // Use different periods and asymmetric signed ramps to detect channel,
    // indexing, sign extension and resampling errors.
    const period = ch ? 113 : 157;
    return .4 * ((i * 3 + ch) % period) / period - .2;
  });
  const samples = [channel(0), channel(1)];
  assert.equal(channels, samples.length);
  const bytes = encodeWav(sampleRate, samples);
  const pcm = Buffer.alloc(frames * channels * 4);
  const size = format === 'float' ? 4 : format / 8;
  const stride = channels * size;
  const wav = bytes.subarray(0, 44 + frames * stride);
  if (format !== 'float') {
    wav.writeUInt32LE(wav.length - 8, 4);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt32LE(sampleRate * stride, 28);
    wav.writeUInt16LE(stride, 32);
    wav.writeUInt16LE(format, 34);
    wav.writeUInt32LE(frames * stride, 40);
  }
  for (const [ch, data] of samples.entries()) {
    for (const [i, x] of data.entries()) {
      let value = x;
      if (format !== 'float') {
        const scale = 2 ** (format - 1);
        const word = Math.round(x * scale);
        wav.writeIntLE(word, 44 + i * stride + ch * size, size);
        value = word / scale;
      }
      pcm.writeFloatLE(value, (ch * frames + i) * 4);
    }
  }
  return { wav, entry: { channels, frames, logicalName, sampleRate,
    sourceHash: sha256(wav), pcmHash: sha256(pcm) } };
}

// Exercise checked-in user processors without compiling Rust at test time.
// A time-varying input also tests the control binding across packet splits.
async function processorProjects({ bus, defineEffect, env, hz, master, ms, norm, project, sine }) {
  const { default: glass } = await import('../examples/glasshouse/glass.dsp.ts');
  const { default: oxide } = await import('../examples/double-take/oxide.dsp.ts');
  const chamber = defineEffect(glass, { name: 'Glass', maxTail: ms(900), parameters: {
    pitch: { default: hz(220), min: 110, max: 660 }, ring: { default: norm(.9), min: .4, max: .99 },
    light: { default: norm(.72), min: 0, max: 1 }, mix: { default: norm(.62), min: 0, max: 1 },
  } });
  const tape = defineEffect(oxide, { name: 'Tape', maxTail: ms(10), parameters: {
    wear: { default: norm(.4), min: 0, max: 1 }, drift: { default: norm(.3), min: 0, max: 1 },
  } });
  const movement = env.curve([{ at: ms(0), value: norm(.25) }, { at: ms(205), value: norm(.65) }],
    { scope: 'project' });
  const score = chain => project({ duration: ms(360),
    master: master({ input: bus({ id: 'guest-input', input: sine(hz(311)).mul(.125), chain }) }) });
  return {
    'guest-glass': score([chamber({ light: movement }).id('glass')]),
    'guest-tape': score([tape({ drift: movement }).id('tape-a'), tape({ wear: norm(.9) }).id('tape-b')]),
  };
}

// A filtered layer inside a mix forces the ordered graph path. A single
// filtered noise layer uses the specialized voice path. Both are gated
// instruments with source decay, separate from the note-off envelope.
function percussionProject({ bpm, dB, hz, ms, norm, perc, s, standalone }) {
  const brush = perc({ noise: { type:'pink', decay:ms(32), filter:{frequency:hz(4200)} } }).id('brush');
  const struck = perc({
    noise:{type:'metallic', decay:ms(32.2), level:norm(.31), filter:{frequency:hz(2612)}},
    body:{type:'sine', tune:hz(214.5), level:norm(.233), decay:ms(10.2)}, mix:dB(-3.2),
  }).id('struck');
  return standalone([
    s(brush).pattern('x ~ x ~').gain(dB(-18)).id('brush-part'),
    s(struck).pattern('~ x ~ x').gain(dB(-18)).id('struck-part'),
  ], {tempo:bpm(107)});
}

// Choke during an ordinary release, followed by two more note-ons
// inside the 3 ms ramp. The graph reads both the gate and a voice ADSR.
function interruptedReleases({ beats, bpm, dB, env, instrument, mix, ms, norm, note, sine, standalone, tri }) {
  const shape = env.adsr({ attack:ms(.8), decay:ms(14.55), sustain:norm(.65), release:ms(85) });
  const parts = [0,48,50,52].map((at,i) => {
    const voice = instrument(v => mix(tri(v.note).mul(shape),sine(v.note).mul(v.gate)), {ampEnvelope:shape})
      .voices(3).id('interrupted-' + i).chokeGroup('kit');
    return note('A1', {duration:beats(.07),velocity:norm(.8)}).sound(voice)
      .nudge(ms(at)).gain(dB(-21-i)).id('layer-' + i);
  });
  return standalone(parts, {tempo:bpm(120)});
}

// An 85 ms envelope has a fractional last frame at 48 kHz. Keep the
// source active beyond it so the comparison checks its actual value.
function gatedSamples({ beats, bpm, dB, env, ms, norm, note, pitch, player, sample, standalone }) {
  const ampEnvelope = env.adsr({ attack:ms(2), decay:ms(190), sustain:norm(.65), release:ms(85) });
  const voice = player(sample('kit/gated'), {mode:'gated',rootNote:pitch('A1'),ampEnvelope});
  const bass = note('A1', {duration:beats(.43)}).sound(voice).nudge(beats(.5)).id('bass');
  const stops = [0,35,36].map((at,i) =>
    note('A1', {duration:beats(.07)}).sound(voice.id('short-' + i).chokeGroup('hats'))
      .nudge(ms(at)).gain(dB(-15-i)).id('short-part-' + i));
  return standalone([bass,...stops], {tempo:bpm(124)});
}

// A grouped bank after a separate input exercises floating-point order in
// retained playback. The open hat starts while the closed hat is decaying.
function groupedBank({ arrange, bank, bars, bpm, bus, dB, hat, hz, kick808, master, ms, norm, project, s, section }) {
  const pulse = s(kick808({tune:hz(48),decay:ms(183),drive:norm(.2)}).id('thump'))
    .pattern('x*4').gain(dB(-1)).id('pulse');
  const hats = bank({
    closed:hat({decay:ms(36),tone:norm(.58)}).id('tick'),
    open:hat({decay:ms(152),tone:norm(.43)}).id('air'),
  });
  const rhythm = s(hats).pattern('x:closed ~ x:open ~ x:closed ~ x:open ~ x:closed ~ x:open ~ x:closed ~ x:open ~')
    .nudge(ms(7)).gain(dB(-11)).id('hats');
  const arrangement = arrange(section('bank', {length:bars(1),layers:[pulse,rhythm]})).id('grouped-bank');
  return project({tempo:bpm(125), arrangement, master:master({input:bus({id:'drums',input:[pulse,rhythm]})})});
}

// Reuse a band-limited pitch across short and long placements. The
// window is applied in song time even when a pattern begins with silence.
function sparsePlacements({ arrange, beats, bpm, bus, dB, hz, instrument, master, norm, note, project,
  section, square, transition }) {
  const pulse = instrument(v => square(hz(181)).mul(v.gate));
  const part = (id, length, offset) => note('A3', {duration:beats(length),velocity:norm(.5)})
    .sound(pulse).nudge(beats(offset)).gain(dB(-24)).id(id);
  const arrangement = arrange(
    section('tick', {length:beats(.5),layers:[part('short',.117,.067)]}).repeat(3),
    section('rise', {length:beats(.75),layers:[part('long',.64,.11)],
      transitionOut:transition.overlap({duration:beats(.23)})}),
    section('end', {length:beats(1),layers:[part('last',.76,.051)],
      transitionOut:transition.fade({duration:beats(.36)})}),
  );
  return project({tempo:bpm(120),arrangement,master:master({input:bus({id:'sparse',input:arrangement})})});
}

export async function extraProjects(scratch, installed) {
  const dist = resolve(installed ?? '.', 'dist');
  const sdk = await import(pathToFileURL(join(dist, 'index.js')));
  const { compileProjectIr } = await import(pathToFileURL(join(dist, 'ir.js')));
  const imports = new Map();
  function imported(name, make, asset, format) {
    const { wav, entry } = testSource(asset, format);
    const source = join(scratch, name + '.wav');
    const path = join(scratch, 'imported-' + name + '.ir.json');
    const lock = { schemaVersion: '1', samples: { [entry.logicalName]: entry } };
    const compiled = compileProjectIr(make(), lock);
    writeFileSync(source, wav);
    writeFileSync(path, compiled.canonicalJson + '\n');
    imports.set(path, { source, entry });
  }
  for (const [name, make] of Object.entries(sampleProjects(sdk))) {
    const ref = JSON.parse(readFileSync('engine/tests/fixtures/' + name + '.ir.json'));
    const [asset] = Object.values(ref.assets);
    imported(name, make, asset, ['float', 16, 24, 32][imports.size % 4]);
  }
  imported('gated-samples', () => gatedSamples(sdk),
    {logicalName:'kit/gated', channels:2, frames:16000, sampleRate:48000}, 'float');
  function score(name, project) {
    const path = join(scratch, name + '.ir.json');
    writeFileSync(path, compileProjectIr(project).canonicalJson + '\n');
    return path;
  }
  const guests = Object.entries(await processorProjects(sdk)).map(([name, project]) => score(name, project));
  const instruments = [
    score('gated-percussion', percussionProject(sdk)),
    score('interrupted-releases', interruptedReleases(sdk)),
    score('sparse-placements', sparsePlacements(sdk)),
    score('grouped-bank', groupedBank(sdk)),
    // Standalone playback passes the graph straight through. Adding +0 at
    // a bus here changes the sign bit on the negative half of the silent wave.
    score('signed-silence', sdk.standalone(sdk.sine(sdk.hz(440)).mul(0), {duration:sdk.ms(150)})),
    // Darwin's paired sin/cos can round differently from two separate calls.
    score('equal-power-pan', sdk.standalone(sdk.mix(
      sdk.sine(sdk.hz(417)).mul(.25).pan(sdk.bipolar(-5 / 12)),
      sdk.sine(sdk.hz(61)).mul(.25).pan(sdk.lfo.sine(sdk.hz(2))),
    ), {duration:sdk.ms(250)})),
  ];
  return { imports, guests, instruments };
}

export function importSource(invoke, side, root, source) {
  if (!source) return [];
  const { entry } = source;
  const result = invoke(side, ['import', '--source', source.source, '--as', entry.logicalName,
    '--project-root', process.cwd(), '--artifact-root', root]);
  assert.deepEqual(result, entry);
  const lock = JSON.parse(readFileSync(join(root, 'manifest.lock')));
  assert.deepEqual(lock.samples[entry.logicalName], entry);
  return ['assets', 'manifest.lock'];
}
