import assert from "node:assert/strict";
import {mkdtemp, readFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {resolve} from "node:path";
import test from "node:test";
import {sine, saw, square, tri, noise, mix, svf12, q, pan, clip, saturate, delay, norm, dbfs, bipolar, hz, ms, dB, sec, standalone, render} from "../packages/sdk/src/index.js";
import {inspectWav, channel, estimatedFrequency} from "./audio-helpers.js";

test("TypeScript IR renders real deterministic 440 Hz stereo PCM", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-tone-"));
  const project = standalone(sine(hz(440)).gain(dB(-12)).id("tone"), { duration: sec(0.25), executionContext: { projectRoot: root } });
  const first = await render(project, "master");
  const second = await render(project, "master");
  assert.equal(first.cached, false);
  assert.deepEqual(first.cache, { hits: [], misses: [`render:${first.renderHash}`] });
  assert.equal(second.cached, true);
  assert.deepEqual(second.cache, { hits: [`render:${second.renderHash}`], misses: [] });
  assert.equal(first.nativePcmHash, second.nativePcmHash);
  assert.equal(first.encodedFileHash, second.encodedFileHash);
  assert.equal(first.renderHash, second.renderHash);
  assert.equal(first.measurements.clipping.samples, 0);
  assert(Math.abs((first.measurements.peak.sample.value?.value ?? 0) - -12) < 0.01);
  const wav = inspectWav(await readFile(first.path));
  assert.equal(wav.channels, 2); assert.equal(wav.sampleRate, 48_000); assert.equal(wav.frames, 12_000);
  assert(Math.abs(estimatedFrequency(channel(wav), wav.sampleRate) - 440) < 5);
});

test("core DSP graph renders finite, bounded non-silent audio", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-dsp-"));
  const source = mix(saw(hz(110)), square(hz(220)), tri(hz(55)), noise("pink").gain(dB(-18))).gain(dB(-18));
  const filtered = svf12(source, { mode: "lowpass", cutoff: hz(1600), q: q(0.8) });
  const effected = pan(clip(saturate(delay(filtered, { time: ms(8), feedback: norm(0.25), damping: norm(0.2) }), norm(0.15)), { ceiling: dbfs(-1), mode: "soft" }), bipolar(-0.2));
  const result = await render(standalone(effected, { duration: sec(0.08), executionContext: { projectRoot: root } }), "master");
  const values = channel(inspectWav(await readFile(result.path)));
  assert(values.some((value) => value !== 0));
  assert(values.every(Number.isFinite));
  assert(Math.max(...values.map(Math.abs)) <= 1);
});

test("exact partial rendering equals the corresponding full-render slice", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-partial-"));
  const graph = delay(sine(hz(330)).gain(dB(-12)), { time: ms(13), feedback: norm(0.35) });
  const project = standalone(graph, { duration: sec(0.2), executionContext: { projectRoot: root } });
  const full = inspectWav(await readFile((await render(project, "master")).path));
  const partial = inspectWav(await readFile((await render(project, "master", { range: sec(0.05, 0.12) })).path));
  const fullChannel = channel(full); const partialChannel = channel(partial); const start = 2_400;
  assert.deepEqual([...partialChannel], [...fullChannel.slice(start, start + partialChannel.length)]);
});
