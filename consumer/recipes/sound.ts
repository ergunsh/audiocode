import { dB, hz, projectContext, sec, sine, standalone } from "audiocode";
const tone = sine(hz(220)).lp(hz(1200)).gain(dB(-18)).id("tone");
export default standalone(tone, {
  duration: sec(1), executionContext: projectContext(import.meta.url),
});
