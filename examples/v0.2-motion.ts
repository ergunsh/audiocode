import {
  beats,
  bipolar,
  cents,
  control,
  dB,
  dbtp,
  degrees,
  env,
  hat,
  hz,
  key,
  kick808,
  lfo,
  ms,
  norm,
  octaves,
  projectContext,
  s,
  standalone,
  subtractive,
} from "audiocode";

// Modulation: the same bassline twice, once with a filter that moves.
//
// A control is a typed value over time. Where a parameter takes `hz(600)` it
// also takes a `Control<Hz>`, and the engine evaluates that control per sample
// rather than freezing it at compile time.
const tonality = key("F", "minor");

// A voice-scoped control runs from each note's own NoteOn. `filterEnvelope`
// opens the cutoff by `envAmount` at the attack and closes it again over the
// envelope's decay, so every note gets its own sweep -- the classic acid bass
// shape, and the reason the control graph is per-voice rather than global.
const bass = subtractive({
  oscillators: [{ wave: "saw" }, { wave: "saw", detune: cents(9) }],
  filter: { cutoff: hz(220), envAmount: octaves(5), resonance: norm(0.55) },
  filterEnvelope: env.adsr({ attack: ms(3), decay: ms(180), sustain: norm(0.05), release: ms(60) }),
  ampEnvelope: env.adsr({ attack: ms(3), decay: ms(200), sustain: norm(0.6), release: ms(120) }),
}).voices(4).id("bass");

// A project-scoped control runs from project time zero and is shared by
// everything that reads it, so this pad drifts on one continuous LFO instead
// of restarting per note. `control.map` rescales the LFO's bipolar output into
// the unit the parameter expects -- units are checked at both boundaries.
const drift = control.map(lfo.triangle(hz(0.25)), {
  input: [bipolar(-1), bipolar(1)],
  output: [hz(400), hz(2600)],
  curve: "exponential",
});

const pad = subtractive({
  oscillators: [{ wave: "saw" }, { wave: "saw", detune: cents(-6) }, { wave: "sub" }],
  filter: { cutoff: drift, resonance: norm(0.2) },
  ampEnvelope: env.adsr({ attack: ms(180), decay: ms(400), sustain: norm(0.8), release: ms(700) }),
}).voices(6).id("pad");

export default standalone([
  s(kick808({ tune: hz(46) }).id("kick")).pattern("x ~ ~ x ~ ~ x ~").gain(dB(-9)).cycles(2).id("kick-part"),
  s(hat({ decay: ms(45), tone: norm(0.5) }).chokeGroup("hats").id("hats")).pattern("~ x ~ x").gain(dB(-24)).cycles(2).id("hat-part"),

  degrees("0 0 3 0 5 ~ 3 2", { key: tonality, octave: 2 })
    .sound(bass).gain(dB(-15)).cycles(2).id("bass-part"),

  degrees("<0 5>", { key: tonality, octave: 4, duration: beats(4) })
    .sound(pad).gain(dB(-26)).cycles(2).id("pad-part"),
], {
  ceiling: dbtp(-1),
  executionContext: projectContext(import.meta.url),
});
