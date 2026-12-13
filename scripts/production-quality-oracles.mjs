// Verification-only oracles. No production DSP or measurement imports.
import assert from "node:assert/strict";

export function decodeWav(bytes) {
  assert.equal(bytes.toString("ascii", 0, 4), "RIFF");
  assert.equal(bytes.readUInt32LE(4) + 8, bytes.length);
  assert.equal(bytes.toString("ascii", 8, 12), "WAVE");
  let format, data;
  for (let offset = 12; offset + 8 <= bytes.length;) {
    const size = bytes.readUInt32LE(offset + 4);
    assert.ok(offset + 8 + size <= bytes.length, "complete WAV chunk");
    const chunk = bytes.subarray(offset + 8, offset + 8 + size);
    const name = bytes.toString("ascii", offset, offset + 4);
    if (name === "fmt ") format = chunk;
    if (name === "data") { assert.equal(data, undefined); data = chunk; }
    offset += 8 + size + (size & 1);
  }
  assert.ok(format && data);
  assert.equal(format.readUInt16LE(0), 3, "IEEE float WAV");
  assert.equal(format.readUInt16LE(14), 32);
  const channels = format.readUInt16LE(2), rate = format.readUInt32LE(4);
  assert.equal(channels, 2);
  assert.equal(format.readUInt16LE(12), channels * 4);
  assert.equal(data.length % (channels * 4), 0);
  const frames = data.length / (channels * 4);
  const pcm = Array.from({ length: channels }, (_, channel) =>
    Float64Array.from({ length: frames }, (_, frame) => data.readFloatLE((frame * channels + channel) * 4)));
  assert.ok(pcm.every(channel => channel.every(Number.isFinite)), "finite stereo PCM");
  return { rate, frames, pcm, data };
}

// Direct sine/cosine projection, rectangular coherent window. Peak amplitude,
// not RMS: factor 2/N for non-DC/non-Nyquist frequencies.
export function amplitude(pcm, rate, frequency, start, end) {
  let real = 0, imaginary = 0;
  for (let frame = start; frame < end; frame++) {
    const phase = 2 * Math.PI * frequency * frame / rate;
    real += pcm[frame] * Math.cos(phase);
    imaginary -= pcm[frame] * Math.sin(phase);
  }
  return 2 * Math.hypot(real, imaginary) / (end - start);
}

export function db(value) {
  assert.ok(Number.isFinite(value) && value >= 0);
  return value === 0 ? null : 20 * Math.log10(value);
}

export function verifyRange(full, part, manifest) {
  assert.equal(part.rate, full.rate);
  const { startFrame, endFrame } = manifest.range;
  assert.equal(part.frames, endFrame - startFrame);
  assert.ok(startFrame >= 0 && endFrame <= full.frames);
  // Compare encoded f32 bits, including signed zero, in both channels.
  assert.ok(part.data.equals(full.data.subarray(startFrame * 8, endFrame * 8)), "exact both-channel range PCM");
}

export function verifyBasicMeasurements(audio, measurements) {
  let peak = 0, clipping = 0;
  for (const channel of audio.pcm) for (const value of channel) {
    peak = Math.max(peak, Math.abs(value));
    if (Math.abs(value) > 1) clipping++;
  }
  assert.equal(measurements.clipping.samples, clipping);
  if (peak > 0) assert.ok(Math.abs(measurements.peak.sample.value.value - db(peak)) < 1e-5);
  else assert.equal(measurements.peak.sample.value, null);
}
