import {readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {encodeWav} from '../../scripts/production-capture.mjs';
import {compileProjectIr} from '../../dist-tests/packages/sdk/src/ir.js';
import {
  bipolar, convolve, dB, delay, env, hz, lfo, mix, ms, noise, norm, pan,
  q, sample, saw, sec, sine, square, standalone, svf12, tri,
} from '../../dist-tests/packages/sdk/src/index.js';

const fixture = name => readFileSync(`engine/tests/fixtures/${name}.ir.json`, 'utf8');
const graph = (source, seconds = 2, lock) =>
  compileProjectIr(standalone(source, {duration: sec(seconds)}), lock).canonicalJson;
const layers = (n, make) => mix(...Array.from({length: n}, (_, i) => make(i)));

// Synthetic signals exercise the production graph dispatcher, including
// parameter evaluation, state and FFI. These are not isolated kernel times.
export function cases(directory, importImpulse) {
  const impulse = join(directory, 'impulse.wav');
  const taps = Array.from({length: 128}, (_, i) => (i % 2 ? -1 : 1) / (i + 1));
  writeFileSync(impulse, encodeWav(48000, [taps, taps.map(x => x * 0.75)]));
  const asset = importImpulse(impulse, directory);
  const lock = {schemaVersion: '1', samples: {'bench/ir': asset}};
  const generated = fixture('checkpoint-generated-project');
  const input = sine(hz(417));
  const modulator = sine(hz(61));
  const ramp = env.curve([{at: ms(0), value: norm(0.1)}, {at: ms(2000), value: norm(0.9)}], {scope: 'project'});
  return [
    {name: 'tone', ir: fixture('tone-project')},
    {name: 'routing', ir: graph(layers(24, i =>
      pan(input.mul(modulator).mul((i + 1) / 400).gain(dB(-6 - i / 2)), bipolar(i / 12 - 1))))},
    {name: 'noise', ir: graph(layers(16, i =>
      noise(['white', 'pink', 'brown', 'blue'][i % 4]).randomStream(`noise-${i}`)).mul(1 / 32))},
    {name: 'oscillators', ir: graph(mix(saw(hz(175)), square(hz(227)), tri(hz(319))).mul(0.2), 1)},
    {name: 'automation', ir: graph(delay(input.mul(ramp).pan(lfo.sine(hz(2))), {
      time: env.curve([{at: ms(0), value: ms(2)}, {at: ms(2000), value: ms(12)}], {scope: 'project'}),
      feedback: norm(0.3), damping: norm(0.2), maxTail: ms(100),
    }))},
    {name: 'filters', ir: graph(layers(12, i => svf12(input, {
      mode: 'lowpass', cutoff: hz(800 + i * 95), q: q(0.75),
    })).mul(1 / 16))},
    {name: 'convolution', ir: graph(convolve(input, sample('bench/ir'), {mix: norm(0.6)}), 1, lock), impulse},
    {name: 'preview', ir: generated, hit: true},
    {name: 'range', ir: generated, options: {range: sec(2.15, 2.45)}},
    {name: 'export', ir: generated, hit: true,
      options: {quality: 'final', intent: 'export', encoding: 'wav-pcm24'}},
    // Instrument voices still run in Rust. This is a control for host variability.
    {name: 'voices', ir: fixture('playable-chord')},
  ];
}
