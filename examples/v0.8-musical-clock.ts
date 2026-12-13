import {
  arrange, bars, beats, bipolar, bpm, bus, control, dB, degrees, delayFx,
  env, hz, key, lfo, master, meterMap, ms, norm, project, projectContext,
  section, seq, subtractive, tempoMap,
} from "audiocode";

// Each repeated phrase occupies one bar of the meter at that placement.
const phrase = degrees("0 2 4 ~ 7 4 2 ~", { key: key("D", "minor"), octave: 3 })
  .sound(subtractive({
    oscillators: [{ wave: "triangle" }],
    filter: { cutoff: control.map(lfo.sine(beats(2)), {
      input: [bipolar(-1), bipolar(1)], output: [hz(600), hz(3600)],
    }) },
    ampEnvelope: env.adsr({ attack: ms(4), decay: ms(60), sustain: norm(.4), release: ms(120) }),
  })).gain(dB(-18)).id("phrase");
const song = arrange(section("theme", { length: bars(1), layers: [phrase] }).repeat(4));
const output = bus({
  id: "output", input: song,
  gain: seq(dB(-6), dB(0)).cycle(bars(2)).toControl({ interpolation: "linear" }),
  chain: [delayFx({ time: beats(.5), feedback: norm(.3), mix: norm(.2), maxTail: ms(900) })],
});
export default project({
  arrangement: song, master: master({ input: output }),
  tempoMap: tempoMap([
    { at: beats(0), bpm: bpm(120) },
    { at: beats(4), bpm: bpm(150) },
    { at: beats(8), bpm: bpm(90) },
  ]),
  meterMap: meterMap([
    { at: beats(0), numerator: 4, denominator: 4 },
    { at: beats(8), numerator: 3, denominator: 4 },
  ]),
  executionContext: projectContext(import.meta.url),
});
