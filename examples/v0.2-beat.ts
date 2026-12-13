import {
  beats,
  cents,
  dB,
  dbtp,
  env,
  hat,
  hz,
  kick808,
  ms,
  norm,
  notes,
  projectContext,
  s,
  snare909,
  standalone,
  subtractive,
} from "audiocode";

// A two-bar beat. `s(instrument).pattern(text)` reads mini-notation: `x` is a
// hit, `~` a rest, `*n` repeats within the slot, and `(p,s)` is a Euclidean
// rhythm. Each string spans one cycle — one bar here — and `.cycles(n)`
// repeats it.
const kick = s(kick808({ tune: hz(48) }).id("kick"))
  .pattern("x ~ ~ x ~ ~ x ~")
  .gain(dB(-8))
  .cycles(2)
  .id("kick-part");

const snare = s(snare909().id("snare"))
  .pattern("~ ~ x ~")
  .gain(dB(-13))
  .cycles(2)
  .id("snare-part");

const hats = s(hat({ decay: ms(50), tone: norm(0.4) }).chokeGroup("hats").id("hats"))
  .pattern("x*8")
  .gain(dB(-20))
  .cycles(2)
  .id("hat-part");

// Held notes still come from `notes(...)`, and mix with pattern layers.
const bass = subtractive({
  oscillators: [{ wave: "saw" }, { wave: "saw", detune: cents(9) }],
  filter: { cutoff: hz(700) },
  ampEnvelope: env.adsr({ attack: ms(4), decay: ms(120), sustain: norm(0.7), release: ms(200) }),
}).voices(4).id("bass");

export default standalone([
  kick,
  snare,
  hats,
  notes(["C2", "G2"], { duration: beats(8) }).sound(bass).gain(dB(-17)).id("bass-part"),
], {
  ceiling: dbtp(-1),
  executionContext: projectContext(import.meta.url),
});
