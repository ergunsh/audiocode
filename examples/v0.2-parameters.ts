import {
  beats,
  dB,
  dbtp,
  degrees,
  env,
  hz,
  instrument,
  key,
  kick808,
  ms,
  norm,
  projectContext,
  q,
  s,
  saw,
  seq,
  standalone,
  svf12,
} from "audiocode";

// Custom instrument parameters: one voice, rebound per note.
//
// An instrument declares its own named parameters with typed defaults, and
// `ctx.param()` reads one during the voice like any other control. The unit is
// written once, in the declaration: `param("cutoff")` resolves to a
// `Control<Hz>` from it, and an undeclared name does not compile.
const tonality = key("A", "minor");

const lead = instrument((ctx) => svf12(saw(ctx.note), {
  mode: "lowpass",
  cutoff: ctx.param("cutoff"),
  q: q(3),
}), {
  parameters: [{ name: "cutoff", default: hz(500), min: hz(80), max: hz(9000) }],
  ampEnvelope: env.adsr({ attack: ms(4), decay: ms(160), sustain: norm(0.55), release: ms(140) }),
}).voices(4).id("lead");

// `.set()` rebinds that parameter per event. The value pattern is sampled at
// each note's own onset, so these four notes are the same pitch material
// through four different filter openings -- and a rest in the value pattern
// would simply leave the instrument's own default in place.
const line = degrees("0 2 4 2", { key: tonality, octave: 3, duration: beats(1) })
  .sound(lead)
  .set("cutoff", seq(hz(300), hz(900), hz(2600), hz(6000)))
  .gain(dB(-14))
  .cycles(2)
  .id("lead-part");

// An archetype declares its parameters the same way, so its own surface is
// bindable too: this kick keeps one pattern and drops a fifth on every second
// hit, which is one `.set()` rather than two instruments.
const kick = s(kick808({ tune: hz(48), decay: ms(240) }).voices(2).id("kick"))
  .pattern("x ~ x ~")
  .set("tune", seq(hz(48), hz(32)))
  .gain(dB(-10))
  .cycles(2)
  .id("kick-part");

export default standalone([
  kick,
  line,
], {
  ceiling: dbtp(-1),
  executionContext: projectContext(import.meta.url),
});
