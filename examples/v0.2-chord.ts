import {
  beats,
  cents,
  dB,
  dbtp,
  env,
  hz,
  ms,
  norm,
  notes,
  projectContext,
  standalone,
  subtractive,
} from "audiocode";

// Voices sum without normalization and the engine never silently normalizes,
// so levels are the author's job: six saw oscillators (two per note, three
// notes) at unity would peak near +13 dBFS. `.gain()` sets this layer's level.
const bass = subtractive({
  oscillators: [
    { wave: "saw" },
    { wave: "saw", detune: cents(7) },
  ],
  filter: { cutoff: hz(1400) },
  // Without an amp envelope every note is a hard on/off gate, which clicks at
  // both ends. The release also extends the render so the tail is not cut off.
  ampEnvelope: env.adsr({ attack: ms(8), decay: ms(140), sustain: norm(0.7), release: ms(260) }),
}).voices(4).id("bass");

const chord = notes(["C4", "E4", "G4"], {
  duration: beats(2),
}).sound(bass).gain(dB(-19)).id("chord");

export default standalone(chord, {
  ceiling: dbtp(-1),
  executionContext: projectContext(import.meta.url),
});
