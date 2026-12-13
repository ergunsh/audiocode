import assert from "node:assert/strict";
export interface Wav { sampleRate: number; channels: number; frames: number; dataOffset: number; bytes: Buffer }
export function inspectWav(bytes: Buffer): Wav {
  assert.equal(bytes.toString("ascii", 0, 4), "RIFF");
  assert.equal(bytes.toString("ascii", 8, 12), "WAVE");
  const channels = bytes.readUInt16LE(22); const sampleRate = bytes.readUInt32LE(24); const bits = bytes.readUInt16LE(34);
  assert.equal(bits, 32);
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const id = bytes.toString("ascii", offset, offset + 4); const size = bytes.readUInt32LE(offset + 4);
    if (id === "data") return { sampleRate, channels, frames: size / (channels * 4), dataOffset: offset + 8, bytes };
    offset += 8 + size + (size % 2);
  }
  throw new Error("data chunk missing");
}
export function channel(wav: Wav, channelIndex = 0): Float32Array {
  const values = new Float32Array(wav.frames);
  for (let frame = 0; frame < wav.frames; frame += 1) values[frame] = wav.bytes.readFloatLE(wav.dataOffset + (frame * wav.channels + channelIndex) * 4);
  return values;
}
export function estimatedFrequency(values: Float32Array, sampleRate: number): number {
  let crossings = 0;
  for (let index = 1; index < values.length; index += 1) if (values[index - 1]! < 0 && values[index]! >= 0) crossings += 1;
  return crossings / (values.length / sampleRate);
}
