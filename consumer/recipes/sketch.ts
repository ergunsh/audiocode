// Adapt the title, pulse and hook to the brief before opening the preview.
// No sample imports. Add sections and refine these sounds in the same project.
import {
  arrange, bars, beats, bpm, bus, dB, degrees, env, hat, hz, key, kick808,
  master, ms, norm, project, projectContext, s, section, subtractive,
} from "audiocode";

export const songTitle = "Low Tide";
const pulse = s(kick808({ tune: hz(52), decay: ms(155) }))
  .pattern("x ~ ~ x ~ ~ x ~").id("pulse");
const ticks = s(hat({ decay: ms(32) }))
  .pattern("~ x ~ [x x] ~ x ~ x").gain(dB(-13)).id("ticks");
const hook = degrees("0 ~ 4 2 ~ 0 <5 3> ~", {
  key: key("G", "minor"), octave: 3, duration: beats(.32),
}).sound(subtractive({
  oscillators: [{ wave: "triangle", level: dB(-10) }],
  ampEnvelope: env.adsr({ attack: ms(4), decay: ms(96), sustain: norm(.3), release: ms(45) }),
})).id("hook");

const layers = [pulse, ticks, hook];
export default project({
  tempo: bpm(120),
  arrangement: arrange(section("theme", { length: bars(2), layers })),
  master: master({ input: bus({ id: "main", input: layers, gain: dB(-6) }) }),
  executionContext: projectContext(import.meta.url),
});
