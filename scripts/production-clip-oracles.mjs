import { fft } from "./production-spectral-oracles.mjs";

/** Independent Hann-windowed spectrum with zero padding and log-power peak
 * interpolation. Return the strongest non-DC component, not a peak chosen to
 * be near the expected answer. Callers supply only PCM and its sample rate. */
export function sustainedFrequency(samples, sampleRate) {
  const count = Math.min(sampleRate, Math.floor(samples.length * 0.6));
  if (count < 32) throw new Error("pitch oracle needs a sustained window");
  const start = Math.floor((samples.length - count) / 2);
  const size = 2 ** Math.ceil(Math.log2(count * 8));
  const window = new Float64Array(size);
  for (let i = 0; i < count; i++) {
    window[i] = samples[start + i] * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / (count - 1)));
  }
  const { real, imag } = fft(window);
  const power = i => real[i] ** 2 + imag[i] ** 2;
  let peak = Math.max(1, Math.ceil(10 * size / sampleRate));
  for (let i = peak + 1; i < size / 2 - 1; i++) if (power(i) > power(peak)) peak = i;
  if (!(power(peak) > 0)) throw new Error("pitch is unavailable for silence");
  const a = Math.log(power(peak - 1)), b = Math.log(power(peak)), c = Math.log(power(peak + 1));
  const fraction = 0.5 * (a - c) / (a - 2 * b + c);
  return (peak + fraction) * sampleRate / size;
}

/** Peak timing around a prescribed source-frame mapping. The search window
 * is deliberately much wider than the five-ms acceptance budget. */
export function transientPeak(samples, expectedFrame, sampleRate) {
  const radius = Math.ceil(sampleRate * 0.08);
  const first = Math.max(0, expectedFrame - radius);
  const end = Math.min(samples.length, expectedFrame + radius + 1);
  if (first >= end) throw new Error("transient window is outside the output");
  let frame = first;
  for (let i = first + 1; i < end; i++) if (Math.abs(samples[i]) > Math.abs(samples[frame])) frame = i;
  return { frame, amplitude: samples[frame], errorMs: 1000 * (frame - expectedFrame) / sampleRate };
}

/** First half-peak rise of an isolated musical attack, with a deliberately
 * broad search aperture. This detects the attack envelope rather than assuming
 * the largest carrier crest scales in time during pitch-preserving stretch.
 * Reject a prior tail already above threshold: its crossing is not an onset. */
export function transientAttack(samples, eventFrame, sampleRate) {
  const first = Math.max(0, eventFrame - Math.ceil(sampleRate * 0.04));
  const end = Math.min(samples.length, eventFrame + Math.ceil(sampleRate * 0.08));
  if (first >= end) throw new Error("attack window is outside the output");
  let peak = 0;
  for (let frame = first; frame < end; frame++) {
    if (!Number.isFinite(samples[frame])) throw new Error("non-finite attack samples");
    peak = Math.max(peak, Math.abs(samples[frame]));
  }
  if (!(peak > 0)) throw new Error("attack is unavailable for silence");
  const threshold = peak * 0.5;
  if (first > 0 && Math.abs(samples[first]) >= threshold)
    throw new Error("attack window starts inside an earlier event");
  let frame = first;
  while (frame < end && Math.abs(samples[frame]) < threshold) frame++;
  return { frame, amplitude: samples[frame], peak, threshold, errorMs: 1000 * (frame - eventFrame) / sampleRate };
}
