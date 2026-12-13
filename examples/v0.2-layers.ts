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
  note,
  notes,
  projectContext,
  standalone,
  subtractive,
} from "audiocode";

// Three instruments sounding together. `standalone` takes an array of playable
// layers; each keeps its own voice pool and they are summed into the master.
const kick = kick808({ tune: hz(48) }).id("kick");
const hats = hat({ decay: ms(60), tone: norm(0.35) }).chokeGroup("hats").id("hats");
const bass = subtractive({
  oscillators: [{ wave: "saw" }, { wave: "saw", detune: cents(9) }],
  filter: { cutoff: hz(900) },
  ampEnvelope: env.adsr({ attack: ms(5), decay: ms(90), sustain: norm(0.75), release: ms(220) }),
}).voices(4).id("bass");

export default standalone([
  note("C2", { duration: beats(2) }).sound(kick).gain(dB(-8)).id("kick-part"),
  note("A5", { duration: beats(2) }).sound(hats).gain(dB(-12)).id("hat-part"),
  notes(["C3", "G3"], { duration: beats(2) }).sound(bass).gain(dB(-17)).id("bass-part"),
], {
  // Voices sum without normalization and the engine never silently normalizes,
  // so balance is set per layer with `.gain()`. `ceiling` does not limit or
  // change the audio: it fails an export render that exceeds it, and warns on
  // a preview, so a too-hot mix cannot be shipped by accident.
  ceiling: dbtp(-1),
  executionContext: projectContext(import.meta.url),
});
