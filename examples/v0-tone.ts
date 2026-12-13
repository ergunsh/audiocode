import {
  dB,
  hz,
  projectContext,
  sec,
  sine,
  standalone,
} from "audiocode";

const tone = sine(hz(440))
  .gain(dB(-12))
  .id("tone");

export default standalone(tone, {
  duration: sec(1),
  executionContext: projectContext(import.meta.url),
});
