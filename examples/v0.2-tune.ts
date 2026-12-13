import {
  beats,
  cents,
  dB,
  dbtp,
  degrees,
  env,
  hat,
  hz,
  kick808,
  key,
  ms,
  norm,
  projectContext,
  s,
  snare909,
  standalone,
  subtractive,
} from "audiocode";

// Two bars of D minor: a bassline and a counter-melody written as scale
// degrees, over the drums. `0` is the tonic and degrees wrap through the scale
// carrying the octave, so a line keeps its shape wherever it is placed.
const tonality = key("D", "minor");

const bass = subtractive({
  oscillators: [{ wave: "saw" }, { wave: "saw", detune: cents(7) }],
  filter: { cutoff: hz(600) },
  ampEnvelope: env.adsr({ attack: ms(4), decay: ms(90), sustain: norm(0.7), release: ms(180) }),
}).voices(4).id("bass");

const lead = subtractive({
  oscillators: [{ wave: "triangle" }],
  filter: { cutoff: hz(2600) },
  ampEnvelope: env.adsr({ attack: ms(12), decay: ms(160), sustain: norm(0.5), release: ms(260) }),
}).voices(4).id("lead");

export default standalone([
  s(kick808({ tune: hz(48) }).id("kick")).pattern("x ~ ~ x ~ ~ x ~").gain(dB(-8)).cycles(2).id("kick-part"),
  s(snare909().id("snare")).pattern("~ ~ x ~").gain(dB(-14)).cycles(2).id("snare-part"),
  s(hat({ decay: ms(50), tone: norm(0.4) }).chokeGroup("hats").id("hats")).pattern("x*8").gain(dB(-22)).cycles(2).id("hat-part"),

  degrees("0 ~ 3 5 0 ~ 6 5", { key: tonality, octave: 2 })
    .sound(bass).gain(dB(-16)).cycles(2).id("bass-part"),

  // The same notation as the drums: `<a b>` alternates per cycle, so the
  // counter-melody answers itself across the two bars.
  degrees("<7 9> ~ 5 ~", { key: tonality, octave: 4 })
    .sound(lead).gain(dB(-22)).cycles(2).id("lead-part"),
], {
  ceiling: dbtp(-1),
  executionContext: projectContext(import.meta.url),
});
