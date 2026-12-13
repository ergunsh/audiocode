import {
  arrange, bars, beats, bpm, bus, chord, dB, env, hz, master, ms,
  norm, notes, NotePattern, project, projectContext, reverb, section, send, seq, subtractive,
} from "audiocode";

// Eight bars at 120 BPM: Dm7 for two bars, F(add9) for two, repeated.
const tempo = 120;
const beatMs = 60000 / tempo;
const padVoice = subtractive({
  oscillators: [{ wave: "triangle", level: dB(-22) }],
  filter: { type: "svf12", cutoff: hz(1600) },
  ampEnvelope: env.adsr({ attack: ms(20), decay: ms(100), sustain: norm(0.6), release: ms(100) }),
}).voices(8).id("pad-voice");
const pad = NotePattern.from(seq(
  notes(chord("Dm7", { octave: 3 }).pitches, { duration: beats(7.5) }),
  // add9 syntax is unavailable; spell the intended notes, without a seventh.
  notes(["F3", "A3", "C4", "G4"], { duration: beats(7.5) }),
  notes(chord("Dm7", { octave: 3 }).pitches, { duration: beats(7.5) }),
  notes(["F3", "A3", "C4", "G4"], { duration: beats(7.5) }),
)).cycle(bars(8)).sound(padVoice).id("pad-part");
const song = arrange(section("progression", { length: bars(8), layers: [pad] })).id("song");
const dry = bus({ id: "pad-bus", input: pad, gain: env.curve([
  { at: ms(0), value: dB(-8) }, { at: ms(16 * beatMs), value: dB(-3) },
  { at: ms(32 * beatMs), value: dB(-12) },
], { scope: "project" }) });
const space = send({ id: "space", source: dry, level: dB(-16), chain: [
  reverb({ size: norm(0.6), decay: ms(400), damping: norm(0.4), mix: norm(1), maxTail: ms(500) }),
] });
export default project({
  tempo: bpm(tempo), arrangement: song,
  master: master({ input: bus({ id: "main", input: [dry, space], gain: dB(-3) }) }).id("master"),
  executionContext: projectContext(import.meta.url),
});
