import {
  convolve,
  dB,
  hz,
  ms,
  norm,
  sample,
  sec,
  sine,
  standalone,
} from "audiocode";

const shortImpulse = sample("clips/tone")
  .slice(sec(0, 0.02))
  .fade({ out: ms(5) });

const resonantTone = convolve(
  sine(hz(220)).gain(dB(-12)),
  shortImpulse,
  { mix: norm(0.3) },
).id("convolved-tone");

export default standalone(resonantTone, {
  duration: sec(0.1),
  executionContext: { projectRoot: import.meta.dirname },
});
