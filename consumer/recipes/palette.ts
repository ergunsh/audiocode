// Six designed sounds, one technique each. These are demonstrations, not a
// preset bank: a track that copies these numbers sounds like every other copy.
// Keep the methods, then choose every frequency, time and level for your brief.
import {
  arrange, bars, beats, bipolar, bpm, bus, cents, control, dB, degrees, delay, distortion, env, hz,
  instrument, key, lfo, master, mix, ms, noise, norm, pitch, player, project,
  projectContext, q, rand, s, saturate, saw, section, sine, square, svf12,
} from "audiocode";

const bi = [bipolar(-1), bipolar(1)] as const;
// Baked sounds have no voice, so their envelopes are project-scoped curves.
const shape = (points: [number, number][]) => env.curve(
  points.map(([at, level]) => ({ at: ms(at), value: norm(level) })), { scope: "project" });
const sweep = (points: [number, number][]) => env.curve(
  points.map(([at, f]) => ({ at: ms(at), value: hz(f) })), { scope: "project", interpolation: "exponential" });
const adsr = (a: number, d: number, sus: number, r: number) =>
  env.adsr({ attack: ms(a), decay: ms(d), sustain: norm(sus), release: ms(r) });

// 1. Baked one-shot (freeze + player): the full signal graph, including
// saturate/delay/clip, rendered once and triggered like a sample.
const kickBody = sine(sweep([[0, 240], [6, 120], [40, 58], [260, 49]]))
  .mul(shape([[0, 0], [1, 1], [70, .6], [260, 0]]));
const kickClick = noise("white").randomStream("kick-click").hp(hz(2200)).lp(hz(8000))
  .mul(shape([[0, .3], [6, 0]]));
export const kick = player(saturate(mix(kickBody, kickClick), norm(.35), { kind: "tape" })
  .hp(hz(28)).mul(.6).freeze({ duration: ms(280) }), { mode: "one-shot" }).voices(2).id("designed-kick");

// 2. FM, baked at a root note and replayed chromatically. A fixed-rate audio
// LFO mapped to Hz is the modulator: carrier 4f, modulator f, so every sideband
// is a harmonic of f. A bright high-index layer decays into a duller one.
const f = 43.65; // F1
const fm = (deviation: number) => sine(control.map(lfo.sine(hz(f)).scope("project"),
  { input: bi, output: [hz(4 * f - deviation), hz(4 * f + deviation)] }));
const fmTone = mix(
  fm(150).mul(shape([[0, .5], [70, .12], [300, 0]])),
  fm(45).mul(shape([[0, .2], [300, .1]])), sine(hz(f)).mul(.45),
).mul(shape([[0, 0], [3, 1], [220, .6], [330, 0]]));
export const fmBass = player(fmTone.lp(hz(2400)).freeze({ duration: ms(340) }),
  { rootNote: pitch("F1"), mode: "one-shot" }).voices(2).id("fm-donk-bass");

// 3. Voice graph: pulse-width motion, detune and a filter whose opening
// follows each note's velocity.
export const pwmLead = instrument(ctx => {
  const width = control.map(lfo.triangle(hz(.9)), { input: bi, output: [norm(.2), norm(.8)] });
  const raw = mix(square(ctx.note.transpose(cents(-9)), { width }).mul(.3),
    saw(ctx.note.transpose(cents(8))).mul(.25));
  const open = control.map(ctx.velocity, { input: [norm(0), norm(1)], output: [hz(700), hz(5200)], curve: "exponential" });
  return svf12(raw, { mode: "lowpass", cutoff: open, q: q(3) });
}, { ampEnvelope: adsr(3, 160, .35, 120) }).voices(6).id("pwm-lead");

// 4. Products of inharmonic sines (ring modulation) make metal; band-passed
// noise adds air and an exponential envelope shapes the hit.
export const metalHat = instrument(() => mix(
  sine(hz(3571)).mul(sine(hz(4937))).mul(.5), sine(hz(5173)).mul(sine(hz(6841))).mul(.3),
  svf12(noise("white"), { mode: "bandpass", cutoff: hz(8600), q: q(2) }).mul(.4),
).hp(hz(5000)).mul(env.exp({ from: norm(.35), to: norm(0), time: ms(38) })),
  { mode: "one-shot" }).voices(4).id("ring-metal-hat");

// 5. A damped feedback delay is a resonator: a noise burst becomes a plucked
// or struck body whose pitch is 1000 / time(ms).
const burst = noise("pink").randomStream("pluck-burst").lp(hz(4200)).mul(shape([[0, 1], [4, 0]]));
export const pluck = player(delay(burst, { time: ms(1000 / 220), feedback: norm(.93), damping: norm(.35), maxTail: ms(700) })
  .hp(hz(120)).mul(2.5).freeze({ duration: ms(700) }), { rootNote: pitch("A3"), mode: "one-shot" }).voices(8).id("cavity-pluck");

// 6. Parallel band-passes are formants; a seeded walk moves one of them.
export const vowelPad = instrument(ctx => {
  const src = mix(saw(ctx.note.transpose(cents(-6))), saw(ctx.note.transpose(cents(7)))).mul(.12);
  const drift = control.map(rand.walk({ rate: hz(3), step: norm(.25), interpolation: "smooth" }).scope("project"),
    { input: bi, output: [hz(900), hz(1900)] });
  return mix(svf12(src, { mode: "bandpass", cutoff: hz(520), q: q(6) }),
    svf12(src, { mode: "bandpass", cutoff: drift, q: q(8) }).mul(.7));
}, { ampEnvelope: adsr(180, 400, .7, 600) }).voices(8).id("vowel-pad");

// Pitches and held beats for audition.mjs; unlisted sounds get one trigger.
export const auditionNotes = { fmBass: "F1", pwmLead: "F3", pluck: "A3", vowelPad: "F3" };
export const auditionDurations = { vowelPad: 4 };

const fMinor = key("F", "minor");
const line = (steps: string, octave: number) => degrees(steps, { key: fMinor, octave, duration: beats(.25) });
const kickPart = s(kick).pattern("x*4").id("kick-part");
const hatPart = s(metalHat).pattern("~ x ~ x ~ x ~ [x x]").gain(dB(-14)).id("hat-part");
const bassPart = line("~ 0 ~ 0 ~ 2 ~ 0", 1).sound(fmBass).id("bass-part");
const leadPart = line("0 ~ 2 ~ 4 ~ 3 ~", 3).sound(pwmLead).gain(dB(-10)).id("lead-part");
const pluckPart = line("~ 4 ~ 0 ~ ~ 2 ~", 4).sound(pluck).gain(dB(-12)).id("pluck-part");
const padPart = degrees("0", { key: fMinor, octave: 3, duration: beats(15.5) })
  .sound(vowelPad).cycle(bars(4)).gain(dB(-12)).id("pad-part");
const song = arrange(section("demo", { length: bars(4), layers: [kickPart, hatPart, bassPart, leadPart, pluckPart, padPart] })).id("song");
// Saturation is not a voice node: add harmonics on the bus, or bake them as in 1.
const low = bus({ id: "low", input: bassPart, gain: dB(-4), chain: [distortion({ kind: "tube", drive: norm(.4), mix: norm(.6) })] });
export default project({
  tempo: bpm(126), arrangement: song,
  master: master({ input: bus({ id: "main", input: [kickPart, hatPart, low, leadPart, pluckPart, padPart], gain: dB(-8) }) }).id("master"),
  executionContext: projectContext(import.meta.url),
});
