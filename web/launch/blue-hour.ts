// Blue Hour · 4 bars in F minor. Switch the lead off at the bottom to hear take A.
import {
  beats, bpm, cents, dB, dbtp, degrees, env, hat, hz, key, kick808, ms, norm,
  octaves, projectContext, s, snare909, standalone, subtractive,
} from "audiocode";

const scale = key("F", "minor");
const kick = kick808({ tune: hz(50), decay: ms(230), pitchDrop: octaves(2) }).id("kick");
const hats = hat({ decay: ms(42), tone: norm(.38) }).id("hat");
const bass = subtractive({
  oscillators: [{ wave: "saw" }, { wave: "saw", detune: cents(9) }],
  filter: { cutoff: hz(320), resonance: norm(.25) },
  ampEnvelope: env.adsr({ attack: ms(8), decay: ms(160), sustain: norm(.5), release: ms(80) }),
}).voices(2).id("bass");
const keys = subtractive({
  oscillators: [{ wave: "triangle" }, { wave: "saw", detune: cents(6), level: dB(-9) }],
  filter: { cutoff: hz(1450), envAmount: octaves(1.6) },
  filterEnvelope: env.adsr({ attack: ms(3), decay: ms(96), sustain: norm(.1), release: ms(120) }),
  ampEnvelope: env.adsr({ attack: ms(6), decay: ms(200), sustain: norm(.18), release: ms(345) }),
}).voices(6).id("keys");

export function blueHour(withLead: boolean) {
  const rhythm = [
    s(kick).pattern("x ~ ~ x ~ ~ x ~").gain(dB(-8)).cycles(4).id("pulse"),
    s(snare909().id("snare")).pattern("~ x ~ x").gain(dB(-16)).cycles(4).id("backbeat"),
    s(hats).pattern("~ x ~ x ~ x ~ [x x]").gain(dB(-21)).cycles(4).id("offbeats"),
    degrees("<0 -2 2 -1> ~ 4 ~ ~ <7 5 9 6> ~ 4", { key: scale, octave: 2, duration: beats(.7) })
      .sound(bass).gain(dB(-15)).cycles(4).id("low-end"),
  ];
  const lead = degrees("~ <4 5 6 8> 7 <9 7 11 9> ~ 4 ~ <2 0 7 3>", {
    key: scale, octave: 4, duration: beats(.36),
  }).sound(keys).gain(dB(-16)).cycles(4).id("melody");
  return standalone(withLead ? [...rhythm, lead] : rhythm, {
    tempo: bpm(100), ceiling: dbtp(-1), executionContext: projectContext(import.meta.url),
  });
}

export default blueHour(true);
