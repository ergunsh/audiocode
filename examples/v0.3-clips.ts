import {
  arrange,
  audioClip,
  beats,
  bpm,
  bus,
  dB,
  master,
  ms,
  project,
  sample,
  sec,
  section,
} from "audiocode";

const sectionTone = audioClip(sample("clips/tone"), {
  sourceRange: sec(0, 0.1),
  start: beats(1),
  duration: beats(1),
  gain: dB(-3),
}).fade({ in: ms(5), out: ms(5) }).id("section-tone");

const directTone = audioClip(sample("clips/tone"), {
  sourceRange: sec(0, 0.1),
  start: beats(5),
  duration: beats(1),
}).id("direct-tone");

const pulse = section("pulse", {
  length: beats(2),
  layers: [sectionTone],
});

const song = arrange(pulse.repeat(2), directTone).id("clip-song");

export default project({
  arrangement: song,
  master: master({ input: bus({ id: "main", input: song }) }),
  tempo: bpm(120),
  executionContext: {
    projectRoot: import.meta.dirname,
  },
});
