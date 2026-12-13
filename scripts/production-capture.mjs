import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { decodeWav, verifyBasicMeasurements, verifyRange } from "./production-quality-oracles.mjs";

export const hash = bytes => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

export function encodeWav(rate, channels) {
  assert.ok(channels.length === 1 || channels.length === 2);
  const count = channels.length;
  const frames = channels[0].length;
  for (const channel of channels) assert.equal(channel.length, frames);
  const bytes = Buffer.alloc(44 + frames * count * 4);
  bytes.write("RIFF"); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(3, 20); bytes.writeUInt16LE(count, 22);
  bytes.writeUInt32LE(rate, 24); bytes.writeUInt32LE(rate * count * 4, 28);
  bytes.writeUInt16LE(count * 4, 32); bytes.writeUInt16LE(32, 34);
  bytes.write("data", 36); bytes.writeUInt32LE(frames * count * 4, 40);
  for (let n = 0; n < frames; n++) for (let channel = 0; channel < count; channel++) {
    assert.ok(Number.isFinite(channels[channel][n]));
    bytes.writeFloatLE(channels[channel][n], 44 + (n * count + channel) * 4);
  }
  return bytes;
}

export async function importRecipe(sdk, context, name, rate, channels) {
  await mkdir(context.projectRoot, { recursive: true });
  const bytes = encodeWav(rate, channels);
  const file = resolve(context.projectRoot, `${name.replaceAll("/", "-")}.wav`);
  await writeFile(file, bytes);
  await sdk.registry(context.projectRoot).import(file, { as: name });
  return { sourceWavHash: hash(bytes), rate, frames: channels[0].length };
}

export async function capture(sdk, name, project, rate, { infrastructure = true } = {}) {
  const build = await sdk.build(project);
  assert.equal(build.ok, true, `${name}: SDK build`);
  const irBytes = await readFile(resolve(project.executionContext.artifactRoot, "build", `${build.projectHash.slice(7)}.ir.json`));
  const options = { sampleRate: rate, quality: "final", intent: "export", tail: "truncate", seed: 7 };
  let renderRequests = 0;
  const request = async options => { renderRequests++; return sdk.render(project, "master", options); };
  const full = await request(options);
  assert.equal(full.cached, false, `${name}: owned cold root`);
  const wav = await readFile(full.path), audio = decodeWav(wav);
  const manifestBytes = await readFile(full.manifestPath), manifest = JSON.parse(manifestBytes);
  assert.equal(audio.rate, rate);
  assert.equal(audio.frames, manifest.range.endFrame - manifest.range.startFrame);
  assert.equal(hash(wav), full.encodedFileHash);
  const planar = Buffer.alloc(audio.frames * 8);
  for (let channel = 0; channel < 2; channel++) for (let frame = 0; frame < audio.frames; frame++)
    planar.writeFloatLE(audio.pcm[channel][frame], (channel * audio.frames + frame) * 4);
  assert.equal(hash(planar), full.nativePcmHash);
  assert.equal(full.measurements.detail, "full");
  assert.deepEqual(full.measurements, manifest.measurements);
  verifyBasicMeasurements(audio, full.measurements);
  if (infrastructure) {
  const warm = await request(options);
  assert.equal(warm.cached, true);
  assert.equal(warm.renderHash, full.renderHash);
  assert.equal(warm.nativePcmHash, full.nativePcmHash);
  assert.ok(wav.equals(await readFile(warm.path)));
  assert.ok(manifestBytes.equals(await readFile(warm.manifestPath)));
  assert.deepEqual(warm.measurements, full.measurements);
  // Scaled non-frame-aligned windows also work on short impulse/control probes.
  const seconds = audio.frames / rate;
  const ranges = [[0.000031, seconds * 0.231173], [seconds * 0.371331, seconds * 0.813773]];
  for (const [from, to] of ranges) {
    const part = await request({ ...options, range: sdk.sec(from, to) });
    const partManifest = JSON.parse(await readFile(part.manifestPath));
    verifyRange(audio, decodeWav(await readFile(part.path)), partManifest);
  }
  }
  return { audio, manifest, renderRequests, row: { name, rate, projectHash: build.projectHash, irFileHash: hash(irBytes),
    renderHash: full.renderHash, nativePcmHash: full.nativePcmHash, encodedFileHash: full.encodedFileHash,
    frames: audio.frames, renderOptions: options,
    integrity: { cold: true, warm: infrastructure, stereoRanges: infrastructure ? 2 : 0, finite: true, measurements: true } } };
}
