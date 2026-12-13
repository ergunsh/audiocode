// These stock placeholders demonstrate routing. Start your own piece with
// the passage you want the listener to remember. See audiocode docs sound-design.
import {
  arrange, bars, beats, bpm, bus, dB, degrees, env, hat, hz, key,
  kick808, master, ms, norm, project, projectContext, s, section, subtractive,
} from "audiocode";

const kick = s(kick808({ tune: hz(48), decay: ms(180) }).id("kick"))
  .pattern("x*4").id("kick-part");
const hats = s(hat({ decay: ms(45) }).id("hat"))
  .pattern("~ x ~ x ~ x ~ x").gain(dB(-12)).id("hat-part");
const bass = degrees("0 ~ 0 3 0 ~ 5 3", {
  key: key("D", "minor"), octave: 2, duration: beats(0.25),
}).sound(subtractive({
  oscillators: [{ wave: "saw", level: dB(-16) }],
  filter: { type: "svf12", cutoff: hz(600) },
  ampEnvelope: env.adsr({ attack: ms(3), decay: ms(80), sustain: norm(0.5), release: ms(50) }),
}).voices(1).id("bass")).id("bass-part");
const song = arrange(
  section("intro", { length: bars(1), layers: [kick, hats] }),
  section("verse", { length: bars(2), layers: [kick, hats, bass] }),
  section("outro", { length: bars(1), layers: [hats] }),
).id("song");
const drums = bus({ id: "drums", input: kick });
const tops = bus({ id: "tops", input: hats, gain: env.curve([
  { at: ms(0), value: dB(-4) }, { at: ms(2000), value: dB(0) },
], { scope: "project" }) });
const low = bus({ id: "low", input: bass, gain: dB(-3) });
export default project({
  tempo: bpm(128), arrangement: song,
  master: master({ input: bus({ id: "main", input: [drums, tops, low], gain: dB(-6) }) }).id("master"),
  executionContext: projectContext(import.meta.url),
});
