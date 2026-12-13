import {
  arrange,
  audioClip,
  beats,
  bipolar,
  bpm,
  bus,
  dB,
  dbtp,
  env,
  hz,
  master,
  mix,
  ms,
  noise,
  norm,
  project,
  projectContext,
  reverb,
  sine,
} from "audiocode";

// A peaceful, Tibetan-inspired gong: one soft mallet strike, slowly beating
// bronze resonances, and a long warm decay in a quiet room. Synthesized from
// ordinary SDK signals; these are authored modes, not a measured instrument.
//
// Render: node dist/cli.js render master examples/tibetan-gong.ts --intent export --json
// Audition: node dist/cli.js dev examples/tibetan-gong.ts
// Verify: node scripts/probe-project.mjs examples/tibetan-gong.ts

const strikeAt = 550;
const duration = 20000;

// A rounded attack followed by exponential decay. Upper modes die away sooner
// than the low body. The final two seconds gently close the remaining tail.
function resonance(attack: number, decay: number) {
  const times = [0, 4, 10, 20, 40, 65, 100, 160, 240];
  for (let time = 350; time < duration - strikeAt; time += 150) times.push(time);
  const points = [{ at: ms(0), value: norm(0) }];
  for (const time of times) {
    const closing = Math.min(1, Math.max(0, (duration - strikeAt - time) / 2000));
    const amplitude = (1 - Math.exp(-time / attack)) * Math.exp(-time / decay) * closing;
    // End inaudible modes at -100 dB, within the canonical decimal boundary.
    points.push({ at: ms(strikeAt + time), value: norm(amplitude < 0.00001 ? 0 : amplitude) });
  }
  points.push({ at: ms(duration), value: norm(0) });
  return env.curve(points, { scope: "project", interpolation: "linear" });
}

// Nearby mode pairs produce gentle acoustic beating. Inharmonic spacing,
// independent bloom times and unequal lifetimes keep the tone evolving.
const modes = [
  { frequency: 139, split: 0.24, level: 0.48, attack: 24, decay: 3300, pan: 0 },
  { frequency: 211.7, split: 0.38, level: 0.24, attack: 35, decay: 2900, pan: -0.08 },
  { frequency: 293.2, split: 0.61, level: 0.15, attack: 60, decay: 2400, pan: 0.10 },
  { frequency: 372.9, split: 0.83, level: 0.10, attack: 115, decay: 2150, pan: -0.14 },
  { frequency: 471.6, split: 1.07, level: 0.070, attack: 170, decay: 1800, pan: 0.16 },
  { frequency: 601.3, split: 1.41, level: 0.045, attack: 105, decay: 1500, pan: -0.18 },
  { frequency: 779.5, split: 1.73, level: 0.026, attack: 55, decay: 1100, pan: 0.20 },
  { frequency: 1047.8, split: 2.13, level: 0.014, attack: 20, decay: 760, pan: -0.12 },
].map(({ frequency, split, level, attack, decay, pan }, index) => {
  // The metal relaxes very slightly after the initial strike.
  const pitch = env.curve([
    { at: ms(0), value: hz(frequency * 1.0018) },
    { at: ms(strikeAt + 80), value: hz(frequency * 1.0018) },
    { at: ms(strikeAt + 1100), value: hz(frequency) },
  ], { scope: "project" });
  return mix(
    sine(pitch).mul(resonance(attack, decay)).mul(0.58)
      .pan(bipolar(pan - 0.06)),
    sine(pitch.plus(hz(split))).mul(resonance(attack * 1.18, decay * 0.94)).mul(0.42)
      .pan(bipolar(pan + 0.06)),
  ).mul(level).id(`gong-mode-${index}`);
});

const mallet = noise("brown").randomStream("gong-soft-mallet")
  .hp(hz(65)).lp(hz(850)).mul(resonance(3, 24)).mul(0.14).id("felt-mallet");
const bloom = noise("pink").randomStream("gong-metal-bloom")
  .hp(hz(650)).lp(hz(2600)).mul(resonance(95, 460)).mul(0.024).id("bronze-bloom");
const gong = mix(...modes, mallet, bloom).hp(hz(45))
  .gain(dB(-5)).id("peaceful-gong");

// A finite materialization makes replay and excerpt rendering reuse the gong.
const take = gong.freeze({ duration: ms(duration) }).id("gong-take");
const placement = audioClip(take, { duration: beats(40) }).id("gong-strike");
const arrangement = arrange(placement).id("gong-meditation");

export default project({
  tempo: bpm(120),
  arrangement,
  master: master({
    input: bus({ id: "gong-room", input: arrangement }),
    chain: [reverb({
      size: norm(0.78), decay: ms(3800), damping: norm(0.66),
      predelay: ms(24), mix: norm(0.20), maxTail: ms(3500),
    })],
    ceiling: dbtp(-1),
  }),
  executionContext: projectContext(import.meta.url),
});
