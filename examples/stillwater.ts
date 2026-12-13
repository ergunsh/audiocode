import {
  arrange, audioClip, bars, beats, bpm, bus, cents, dB, dbtp,
  degrees, delayFx, env, eq, hz, instrument, key, kick808, master, mix,
  ms, noise, norm, note, notes, octaves, perc, player, project,
  projectContext, reverb, s, sample, sec, section, sine, subtractive,
} from "audiocode";

// "Stillwater" — 30 seconds of soft neoclassical electronica, 80 BPM, 4/4.
// Eight bars of Dbmaj7–Bbm7–Gbmaj7–Abadd9, then a two-bar tonic release.
// The gong, billiard ball and revised glass sound are the preceding examples.
//
// Prepare: node scripts/prepare-stillwater-example.mjs
// Render: node dist/cli.js render master examples/stillwater.ts --range seconds:0..30 --tail truncate --intent export --json
// Audition: node dist/cli.js dev examples/stillwater.ts
// Verify: node scripts/probe-project.mjs examples/stillwater.ts

const Db = key("Db", "major");
const bodyEnvelope = env.curve([
  { at: ms(0), value: norm(0) }, { at: ms(5), value: norm(1) },
  { at: ms(160), value: norm(0.66) }, { at: ms(600), value: norm(0.29) },
  { at: ms(1400), value: norm(0.055) }, { at: ms(2600), value: norm(0) },
]);
const hammerEnvelope = env.exp({ from: norm(1), to: norm(0), time: ms(260) });
const piano = instrument(voice => mix(
  sine(voice.note).mul(bodyEnvelope),
  sine(voice.note.times(2.001)).mul(hammerEnvelope).mul(0.26),
  sine(voice.note.times(3.004)).mul(hammerEnvelope).mul(0.065),
  noise("pink").randomStream("stillwater-felt")
    .mul(env.exp({ from: norm(1), to: norm(0), time: ms(18) })).mul(0.025),
).lp(hz(4200)), {
  ampEnvelope: env.adsr({ attack: ms(3), decay: ms(100), sustain: norm(0.82), release: ms(650) }),
}).voices(8).id("felt-keys");

const pad = subtractive({
  oscillators: [
    { wave: "triangle", level: dB(-3) },
    { wave: "saw", detune: cents(5), level: dB(-22) },
  ],
  filter: { cutoff: hz(1150), resonance: norm(0.05) },
  ampEnvelope: env.adsr({ attack: ms(410), decay: ms(900), sustain: norm(0.65), release: ms(1050) }),
}).voices(8).id("warm-strings");

const bass = instrument(voice => mix(
  sine(voice.note), sine(voice.note.times(2)).mul(0.08),
), {
  ampEnvelope: env.adsr({ attack: ms(28), decay: ms(200), sustain: norm(0.65), release: ms(260) }),
}).voices(2).id("round-bass");

const kick = s(kick808({ tune: hz(46), decay: ms(190), pitchDrop: octaves(1.45),
  drive: norm(0), level: dB(-6) }).voices(2).id("soft-kick"))
  .pattern("x x x x").gain(dB(-8)).id("four-on-the-floor");

// A real clack from the billiard take becomes a quiet backbeat.
const wood = s(player(sample("stillwater/billiards").slice(sec(0.939, 1.035))
  .fade({ in: ms(1), out: ms(24) })).voices(4).id("billiard-percussion"))
  .pattern("~ x ~ x").gain(dB(-22)).id("wood-backbeat");
const brush = s(perc({ noise: { type: "pink", decay: ms(32),
  filter: { frequency: hz(4200) } } }).voices(4).id("soft-brush"))
  .pattern("~ x ~ x ~ x ~ x").gain(dB(-34)).id("offbeat-air");

const harmony = [
  { chord: ["Db3", "F3", "Ab3", "C4"], root: "Db2", melody: "~ ~ 4 ~ 2 ~ 1 ~" },
  { chord: ["Db3", "F3", "Ab3", "Bb3"], root: "Bb1", melody: "0 ~ 2 4 5 ~ 4 ~" },
  { chord: ["Db3", "F3", "Gb3", "Bb3"], root: "Gb2", melody: "3 ~ 5 7 6 ~ 5 ~" },
  { chord: ["C3", "Eb3", "Ab3", "Bb3"], root: "Ab1", melody: "4 ~ 1 2 1 ~ ~ ~" },
  { chord: ["Db3", "F3", "Ab3", "Eb4"], root: "Db2", melody: "7 ~ 6 4 2 ~ 4 ~" },
  { chord: ["Db3", "F3", "Ab3", "Bb3"], root: "Bb1", melody: "5 ~ 4 2 0 ~ 2 ~" },
  { chord: ["Db3", "F3", "Gb3", "Bb3"], root: "Gb2", melody: "3 ~ 5 7 9 ~ 7 ~" },
  { chord: ["C3", "Eb3", "Ab3", "Bb3"], root: "Ab1", melody: "6 ~ 4 2 1 ~ ~ ~" },
];
const padParts = harmony.map(({ chord }, index) => notes(chord, {
  duration: beats(3.75), velocity: norm(0.64),
}).sound(pad).gain(dB(-25)).id(`chord-${index}`));
const bassParts = harmony.map(({ root }, index) => note(root, {
  duration: beats(3.5), velocity: norm(0.72),
}).sound(bass).gain(dB(-20)).id(`bass-${index}`));
const melodyParts = harmony.map(({ melody }, index) => degrees(melody, {
  key: Db, octave: 4, duration: beats(0.65), velocity: norm(0.72),
}).sound(piano).humanize({ timing: ms(5), seed: 31 + index })
  .gain(dB(index < 4 ? -17 : -16)).id(`melody-${index}`));

const phrase = harmony.map((_, index) => section(`bar-${index + 1}`, {
  length: bars(1), layers: [padParts[index]!, bassParts[index]!, melodyParts[index]!,
    kick, ...(index > 0 ? [wood, brush] : [])],
}));
const closingChord = notes(["Db3", "F3", "Ab3", "Eb4"], {
  duration: beats(5.5), velocity: norm(0.52),
}).cycle(bars(2)).sound(pad).gain(dB(-27)).id("closing-chord");
const closingMelody = degrees("4 ~ 2 ~ 1 0 ~ ~", {
  key: Db, octave: 4, duration: beats(0.9), velocity: norm(0.58),
}).cycle(bars(2)).sound(piano).gain(dB(-19)).id("closing-melody");
const closingBass = note("Db2", { duration: beats(4), velocity: norm(0.55) })
  .cycle(bars(2)).sound(bass).gain(dB(-24)).id("closing-bass");
const outro = section("exhale", { length: bars(2), layers: [closingChord, closingMelody, closingBass] });

// Long gong bed plus quiet, recognizable fragments at the phrase boundary.
// Glass stays behind the music; its brittle top end is softened on the bus.
const gong = audioClip(sample("stillwater/gong"), {
  sourceRange: sec(0.5, 23.5), start: beats(0), duration: beats(32), gain: dB(-7),
}).fade({ in: ms(12), out: ms(1800) }).id("opening-gong");
const endingGong = audioClip(sample("stillwater/gong"), {
  sourceRange: sec(0.5, 6.5), start: beats(32), duration: beats(8), gain: dB(-16),
}).fade({ in: ms(12), out: ms(2600) }).id("closing-gong");
const stairFill = audioClip(sample("stillwater/billiards"), {
  sourceRange: sec(4.4, 6.4), start: beats(14), duration: beats(3), gain: dB(-25),
}).fade({ in: ms(5), out: ms(250) }).id("rolling-phrase-fill");
const glassRise = audioClip(sample("stillwater/glass").slice(sec(0.32, 0.72)).reverse(), {
  start: beats(15.5), duration: beats(0.5), gain: dB(-31),
}).fade({ in: ms(150), out: ms(35) }).id("glass-breath");
const glass = audioClip(sample("stillwater/glass"), {
  sourceRange: sec(0.318, 2.2), start: beats(16), duration: beats(3), gain: dB(-27),
}).fade({ in: ms(4), out: ms(350) }).id("glass-phrase-change");
const found = [gong, endingGong, stairFill, glassRise, glass];
const arrangement = arrange(...phrase, outro, ...found).id("stillwater");

const music = bus({ id: "keys-and-strings", input: [...padParts, ...melodyParts, closingChord, closingMelody],
  chain: [
    eq([{ type: "highpass", frequency: hz(120) }, { type: "lowpass", frequency: hz(4600) }]),
    delayFx({ time: ms(562.5), feedback: norm(0.18), damping: norm(0.6), mix: norm(0.09), maxTail: ms(1400) }),
    reverb({ size: norm(0.62), decay: ms(1800), damping: norm(0.64), predelay: ms(19), mix: norm(0.18), maxTail: ms(2400) }),
  ],
});
const low = bus({ id: "bass", input: [...bassParts, closingBass] });
const drums = bus({ id: "drums", input: [kick, wood, brush] });
const atmosphere = bus({ id: "found-sounds", input: found, chain: [
  eq([{ type: "highpass", frequency: hz(105) }, { type: "lowpass", frequency: hz(4200) }]),
] });
const endFade = env.curve([
  { at: ms(0), value: dB(0) }, { at: ms(26000), value: dB(0) },
  { at: ms(27750), value: dB(-5) }, { at: ms(29100), value: dB(-24) },
  { at: ms(30000), value: dB(-100) },
], { scope: "project" });
const output = bus({ id: "output", input: [music, low, drums, atmosphere], gain: endFade });

export default project({
  tempo: bpm(80), meter: [4, 4], arrangement,
  master: master({ input: output, ceiling: dbtp(-1) }),
  executionContext: projectContext(import.meta.url),
});
