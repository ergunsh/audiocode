import {assetObjectHash} from "../packages/sdk/src/ir.js";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import {
  AudioCodeError, build, cents, contributors, convolve, dB, dbfs, dc, delay, delayFx, distortion, dynamics, env, estimate, hat, hz, impulse, kick808, kick909, mix, ms, noise, norm, occupancy, pan, perc, rand, registry, render, sample,
  saturate, sec, sine, snare909, spectralOverlap, phaseCorrelation, standalone, subBass, subtractive, svf12, q, clip, saw, square, transients, tri, bipolar, note, notes, beats, dbtp, s, bpm, degrees, degreePitch, key, instrument,
  arrange, audioClip, bank, bars, bus, compile, compressor, control, eq, freeze, lfo, limiter, master, octaves, project, ratio, reverb, section, send, seq,
} from "../packages/sdk/src/index.js";
import type { Beats, EqBand, FrequencyBand, Hz, Ms } from "../packages/sdk/src/index.js";
import { canonicalStringify } from "../packages/sdk/src/canonical.js";
import { nativeEnginePath, prepareProject } from "../packages/sdk/src/runtime.js";

const execFileAsync = promisify(execFile);

import { inspectWav, channel, estimatedFrequency, type Wav } from "./audio-helpers.js";
function toneAmplitude(values: Float32Array, sampleRate: number, frequency: number): number {
  let real = 0; let imaginary = 0;
  for (let index = 0; index < values.length; index += 1) {
    const phase = 2 * Math.PI * frequency * index / sampleRate;
    real += values[index]! * Math.cos(phase);
    imaginary -= values[index]! * Math.sin(phase);
  }
  return 2 * Math.hypot(real, imaginary) / values.length;
}

function periodicHannBandDbfs(
  wav: Wav,
  low: number,
  high: number,
  localStart = 0,
  localEnd = wav.frames,
): number | null {
  const size = 4096; const hop = 2048;
  const windows = wav.frames < size ? [] : Array.from(
    { length: Math.floor((wav.frames - size) / hop) + 1 },
    (_, index) => index * hop,
  ).filter((start) => start >= localStart && start + size <= localEnd);
  if (windows.length === 0) return null;
  const hann = Array.from({ length: size }, (_, index) => 0.5 - 0.5 * Math.cos(2 * Math.PI * index / size));
  const windowEnergy = hann.reduce((sum, value) => sum + value * value, 0);
  const bins = Array.from({ length: Math.floor(size / 2) + 1 }, (_, bin) => bin)
    .filter((bin) => bin * wav.sampleRate / size >= low && bin * wav.sampleRate / size < high);
  const channels = Array.from({ length: wav.channels }, (_, index) => channel(wav, index));
  let aggregate = 0;
  for (const start of windows) {
    for (const values of channels) {
      for (const bin of bins) {
        let real = 0; let imaginary = 0;
        for (let index = 0; index < size; index += 1) {
          const phase = 2 * Math.PI * bin * index / size;
          const sample = values[start + index]! * hann[index]!;
          real += sample * Math.cos(phase);
          imaginary -= sample * Math.sin(phase);
        }
        const oneSided = bin === 0 || bin === size / 2 ? 1 : 2;
        aggregate += oneSided * (real * real + imaginary * imaginary) / (size * windowEnergy * 2);
      }
    }
  }
  const meanPower = aggregate / windows.length;
  return meanPower > 0 ? 10 * Math.log10(meanPower) : null;
}

function energyFluxTransientPositions(wav: Wav): number[] {
  const windowFrames = wav.sampleRate / 100;
  assert.equal(Number.isInteger(windowFrames), true);
  const windows = Math.floor(wav.frames / windowFrames);
  const channels = [channel(wav, 0), channel(wav, 1)];
  const powers = Array.from({ length: windows }, (_, index) => {
    let sum = 0;
    for (let frame = index * windowFrames; frame < (index + 1) * windowFrames; frame += 1) {
      sum += (channels[0]![frame]! ** 2 + channels[1]![frame]! ** 2) * 0.5;
    }
    return sum / windowFrames;
  });
  const peak = powers.reduce((maximum, power) => Math.max(maximum, power), 0);
  if (windows === 0 || peak <= 0) return [];
  const positions: number[] = [];
  const strengths = powers.map((power, index) => Math.max(0, power - (powers[index - 1] ?? 0)));
  let last: number | undefined;
  for (let index = 0; index < windows; index += 1) {
    const baselineValues = strengths.slice(Math.max(0, index - 10), index);
    const baseline = baselineValues.reduce((sum, value) => sum + value, 0) / (baselineValues.length || 1);
    const strength = strengths[index]!;
    const aboveBaseline = baseline === 0 ? strength > 0 : strength > baseline * 3;
    if (strength >= peak * 0.1
      && aboveBaseline
      && strength > (strengths[index - 1] ?? 0)
      && strength >= (strengths[index + 1] ?? 0)
      && (last === undefined || index >= last + 5)) {
      positions.push(index * 10);
      last = index;
    }
  }
  return positions;
}

function rmsEnvelope(wav: Wav): number[] {
  const windowFrames = wav.sampleRate / 20;
  const hopFrames = wav.sampleRate / 100;
  assert.equal(Number.isInteger(windowFrames), true);
  assert.equal(Number.isInteger(hopFrames), true);
  if (wav.frames < windowFrames) return [];
  const channels = [channel(wav, 0), channel(wav, 1)];
  return Array.from(
    { length: Math.floor((wav.frames - windowFrames) / hopFrames) + 1 },
    (_, index) => {
      let energy = 0;
      const start = index * hopFrames;
      for (let frame = start; frame < start + windowFrames; frame += 1) {
        energy += (channels[0]![frame]! ** 2 + channels[1]![frame]! ** 2) * 0.5;
      }
      return Math.sqrt(energy / windowFrames);
    },
  );
}


test("estimates and renders bound aggregate random walk histories before processing", async t => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-replay-"));
  t.after(() => rm(root, {recursive:true, force:true}));
  // Every individual control is legal at one million steps. Ten such
  // histories fit in a project. The next one must fail before synthesis.
  const source = (count: number) => standalone(mix(...Array.from({length: count}, (_, i) =>
    sine(hz(300 + i)).pan(rand.walk({rate:hz(1_000_000), step:norm(0.25)})
      .randomStream("motion-" + i)).mul(0.015))), {
    duration: sec(1), executionContext:{projectRoot:root},
  });
  assert.equal((await estimate(source(10), "master")).audioSecondsToProcess, 1);
  const over = source(11);
  await assert.rejects(estimate(over, "master"), {code:"RESOURCE_LIMIT"});
  await assert.rejects(render(over, "master"), {code:"RESOURCE_LIMIT"});
});

test("offline delay rings share the checkpoint allowance even on short renders", async t => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-delay-capacity-"));
  t.after(() => rm(root, {recursive:true, force:true}));
  const signal = sine(hz(330));
  const line = (time: number) => delay(signal, {time:ms(time), feedback:norm(0.4), damping:norm(0.1)});
  const options = {duration:sec(0.01), executionContext:{projectRoot:root}};
  const pair = standalone(mix(line(2600), line(2700)), options);
  // A plan only needs the delay geometry. Executing it also reserves
  // enough space to save both complete rings at the selected sample rate.
  assert.equal((await estimate(pair, "master", {sampleRate:48000})).audioSecondsToProcess, 0.01);
  await assert.rejects(render(pair, "master", {sampleRate:48000}), {code:"RESOURCE_LIMIT"});
  const accepted = await render(pair, "master", {sampleRate:44100});
  assert.equal(inspectWav(await readFile(accepted.path)).frames, 441);
  await render(standalone(line(5250), options), "master", {sampleRate:48000});
});

test("estimate previews cold, partial, analysis, and warm render work without publishing audio", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-estimate-"));
  const authored = standalone(sine(hz(440)).gain(dB(-12)).id("estimated-tone"), {
    duration: sec(1), executionContext: { projectRoot: root },
  });
  const cold = await estimate(authored, "master");
  assert.equal(cold.cacheHits, 0);
  assert.equal(cold.cacheMisses, 1);
  assert.equal(cold.audioSecondsToProcess, 1);
  assert.equal(cold.preroll, undefined);
  assert.equal(cold.inspectionFiles, undefined);
  assert(cold.estimatedWallClockMs > 0);
  assert.deepEqual((await readdir(resolve(root, ".audio"))).sort(), ["build"]);

  const partial = await estimate(authored, "master", { range: sec(0.25, 0.5), tail: ms(100) });
  assert.equal(partial.audioSecondsToProcess, 0.6);
  assert.deepEqual(partial.preroll, ms(250));
  const analysis = await estimate(authored, "master", { intent: "analysis" });
  assert.equal(analysis.inspectionFiles, 1);
  assert.equal(analysis.cacheHits, 0);
  assert.equal(analysis.cacheMisses, 2);
  assert(analysis.estimatedWallClockMs > cold.estimatedWallClockMs);

  await render(authored, "master", { intent: "analysis" });
  const warmAnalysis = await estimate(authored, "master", { intent: "analysis" });
  assert.equal(warmAnalysis.cacheHits, 2);
  assert.equal(warmAnalysis.cacheMisses, 0);
  assert.equal(warmAnalysis.audioSecondsToProcess, 0);

  await render(authored, "master");
  const warm = await estimate(authored, "master");
  assert.equal(warm.cacheHits, 1);
  assert.equal(warm.cacheMisses, 0);
  assert.equal(warm.audioSecondsToProcess, 0);
  assert(warm.estimatedWallClockMs < cold.estimatedWallClockMs);
});

test("full render intents measure every current full group over emitted PCM", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-loudness-"));
  const authored = standalone(sine(hz(1_000)).gain(dB(-20)).id("loudness-tone"), {
    duration: sec(4), executionContext: { projectRoot: root },
  });
  const preview = await render(authored, "master");
  assert.equal(preview.measurements.detail, "basic");
  assert.equal("loudness" in preview.measurements, false);
  assert.equal("loudnessStandard" in preview.measurements.profile, false);
  assert.equal("loudness" in preview.measurements.profile.algorithmVersions, false);
  assert.equal("spectrum" in preview.measurements.profile.algorithmVersions, false);
  assert.equal("stereo" in preview.measurements.profile.algorithmVersions, false);
  assert.equal("envelope" in preview.measurements.profile.algorithmVersions, false);
  assert.equal("transients" in preview.measurements.profile.algorithmVersions, false);
  assert.deepEqual(preview.analysisTaps, []);

  const full = await render(authored, "master", { intent: "analysis" });
  if (full.measurements.detail !== "full") assert.fail("analysis intent must request full measurements");
  assert.equal(full.cached, false);
  assert.equal(full.measurements.profile.loudnessStandard, "ITU-R-BS.1770-4");
  assert.equal(full.measurements.profile.loudnessRangeStandard, "EBU-Tech-3342");
  assert.equal(full.measurements.profile.algorithmVersions.loudness,
    "itu-r-bs.1770-4-ebu-tech-3342-v2");
  assert.equal(full.measurements.profile.algorithmVersions.spectrum,
    "radix2-periodic-hann4096-hop2048-power-v2");
  assert.equal(full.measurements.profile.algorithmVersions.stereo,
    "whole-buffer-orthonormal-ms-v2");
  assert.equal(full.measurements.profile.algorithmVersions.envelope,
    "stereo-rms50ms-hop10ms-crossings-v1");
  assert.equal(full.measurements.profile.algorithmVersions.transients,
    "energy-flux10ms-baseline100ms-refractory50ms-v1");
  assert(Math.abs(full.measurements.loudness.integrated.value!.value - -20) < 0.1);
  assert.equal(full.measurements.loudness.integrated.value!.unit, "lufs");
  assert.equal(full.measurements.loudness.momentary.values.length, 37);
  assert.deepEqual(full.measurements.loudness.momentary.start, { unit: "ms", value: 0 });
  assert.deepEqual(full.measurements.loudness.momentary.window, { unit: "ms", value: 400 });
  assert.deepEqual(full.measurements.loudness.momentary.hop, { unit: "ms", value: 100 });
  assert.equal(full.measurements.loudness.shortTerm.values.length, 11);
  assert.deepEqual(full.measurements.loudness.shortTerm.window, { unit: "ms", value: 3_000 });
  assert.equal(full.measurements.loudness.range.status, "unavailable");
  assert.equal(full.measurements.loudness.range.reason, "zero-variance");
  assert.equal(full.measurements.spectrum.bands.length, 10);
  assert(Math.abs(full.measurements.spectrum.centroid.value!.value - 1_000) < 1);
  const toneBand = full.measurements.spectrum.bands.find(({ band }) => band.low.value === 1_000)!;
  assert.deepEqual(toneBand.band, {
    kind: "frequency-band", low: { unit: "hz", value: 1_000 }, high: { unit: "hz", value: 2_000 },
  });
  const totalBandPower = full.measurements.spectrum.bands.reduce(
    (sum, band) => sum + 10 ** (band.energy.value!.value / 10), 0,
  );
  assert(Math.abs(10 * Math.log10(totalBandPower) - -23.0103) < 0.01);
  assert(full.measurements.spectrum.flatness.value!.value < 0.001);
  assert.equal(full.measurements.stereo.correlation.value, 1);
  assert.deepEqual(full.measurements.stereo.width.value, { unit: "norm", value: 0 });
  assert.equal(full.measurements.stereo.midSideBalance.status, "unavailable");
  assert.equal(full.measurements.stereo.midSideBalance.reason, "zero-variance");
  assert.equal(full.measurements.envelope.rms.values.length, 396);
  assert.deepEqual(full.measurements.envelope.rms.start, { unit: "ms", value: 0 });
  assert.deepEqual(full.measurements.envelope.rms.window, { unit: "ms", value: 50 });
  assert.deepEqual(full.measurements.envelope.rms.hop, { unit: "ms", value: 10 });
  assert(Math.abs(full.measurements.envelope.rms.values[0]! - 0.1 / Math.sqrt(2)) < 1e-6);
  assert.equal("attack" in full.measurements.envelope, false);
  assert.equal("decay" in full.measurements.envelope, false);
  assert.deepEqual(full.measurements.transients, {
    count: 1, densityPerSecond: 0.25,
    positions: [{ unit: "ms", value: 0 }],
  });
  assert.equal(full.analysisTaps.length, 1);
  assert.deepEqual(full.analysisTaps[0]!.address, { kind: "master", id: "master" });
  assert.equal(full.analysisTaps[0]!.key, `analysis-tap:${full.analysisTaps[0]!.tapHash}`);
  assert.match(full.analysisTaps[0]!.reportHash, /^sha256:[0-9a-f]{64}$/);
  assert.match(full.analysisTaps[0]!.measurementsHash, /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(full.analysisTaps[0]!.measurements, full.measurements);

  const manifest = JSON.parse(await readFile(full.manifestPath, "utf8")) as {
    measurementDetail: string; measurements: unknown;
    analysisTaps: Array<{ key: string; tapHash: string; address: unknown }>;
  };
  assert.equal(manifest.measurementDetail, "full");
  assert.deepEqual(manifest.measurements, full.measurements);
  assert.deepEqual(manifest.analysisTaps, full.analysisTaps.map(({ measurements: _, ...reference }) => reference));
  const warm = await render(authored, "master", { intent: "analysis" });
  assert.equal(warm.cached, true);
  assert.deepEqual(warm.measurements, full.measurements);
  assert.deepEqual(warm.analysisTaps, full.analysisTaps);

  const partial = await render(authored, "master", { range: sec(1, 4), intent: "inspection" });
  if (partial.measurements.detail !== "full") assert.fail("inspection intent must request full measurements");
  assert(Math.abs(partial.measurements.loudness.integrated.value!.value
    - full.measurements.loudness.integrated.value!.value) < 0.001,
  "measurement filtering must start at the emitted-PCM boundary and remain level-equivalent");
  assert.equal(partial.measurements.loudness.shortTerm.values.length, 1);
  assert(Math.abs(partial.measurements.spectrum.centroid.value!.value
    - full.measurements.spectrum.centroid.value!.value) < 0.001);
  assert.deepEqual(partial.measurements.stereo, full.measurements.stereo);
  assert.equal(partial.measurements.envelope.rms.values.length, 296);
  assert(Math.abs(partial.measurements.envelope.rms.values[0]!
    - full.measurements.envelope.rms.values[0]!) < 1e-9);
  assert.deepEqual(partial.measurements.transients, {
    count: 1, densityPerSecond: 1 / 3,
    positions: [{ unit: "ms", value: 0 }],
  });
  assert.equal(partial.analysisTaps.length, 1);
  assert.notEqual(partial.analysisTaps[0]!.tapHash, full.analysisTaps[0]!.tapHash);
  assert.deepEqual(partial.analysisTaps[0]!.measurements, partial.measurements);

  const hardLeft = await render(standalone(
    pan(sine(hz(750)).gain(dB(-12)), bipolar(-1), { law: "linear" }),
    { duration: sec(0.1), executionContext: { projectRoot: root } },
  ), "master", { intent: "analysis" });
  if (hardLeft.measurements.detail !== "full") assert.fail("analysis intent must request full measurements");
  assert.equal(hardLeft.measurements.stereo.correlation.reason, "zero-variance");
  assert(Math.abs(hardLeft.measurements.stereo.width.value!.value - 0.5) < 1e-12);
  assert(Math.abs(hardLeft.measurements.stereo.midSideBalance.value!.value) < 1e-12);
  assert.equal(hardLeft.measurements.envelope.rms.values.length, 6);
  assert(Math.abs(hardLeft.measurements.envelope.rms.values[0]!
    - 10 ** (-12 / 20) / 2) < 1e-5);
  assert.deepEqual(hardLeft.measurements.transients, {
    count: 1, densityPerSecond: 10,
    positions: [{ unit: "ms", value: 0 }],
  });
  assert.deepEqual(hardLeft.analysisTaps[0]!.address, { kind: "master", id: "master" });

  const exported = await render(authored, "master", { intent: "export" });
  assert.equal(exported.measurements.detail, "full");
  assert.deepEqual(exported.analysisTaps, []);
});

test("inspection aliases analysis for new requests and preserves previous render hashes for queries", async t => {
  const projectRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-intent-alias-"));
  t.after(() => rm(projectRoot, { recursive: true, force: true }));
  const part = note("A3", { duration: beats(2) })
    .sound(instrument(voice => sine(voice.note).gain(dB(-12))).id("synth")).id("lead");
  const arrangement = arrange(section("verse", { length: beats(2), layers: [part] }));
  const authored = project({
    arrangement, master: master({ input: bus({ id: "main", input: part }) }),
    executionContext: { projectRoot },
  });
  const { prepared } = await prepareProject(authored);
  const range = sec(0.1, 0.6);
  // Bypass SDK normalization to write the same native request as a pinned
  // pre-alias package. The resulting immutable manifest must remain usable.
  const optionsPath = resolve(projectRoot, "legacy.json");
  await writeFile(optionsPath, JSON.stringify({
    range, intent: "inspection", quality: "preview", sampleRate: 48000, encoding: "wav-f32", seed: 0, tail: "truncate",
  }));
  const { stdout } = await execFileAsync(nativeEnginePath(), [
    "render", "--ir", prepared.irPath, "--target", "main", "--project-root", prepared.projectRoot,
    "--artifact-root", prepared.artifactRoot, "--options", optionsPath,
  ]);
  const legacy = JSON.parse(stdout);
  const original = await readFile(legacy.manifestPath, "utf8");
  assert.equal(JSON.parse(original).intent, "inspection");

  const compiled = await compile(authored);
  const alias = await compiled.render("main", { range, intent: "inspection" });
  assert.notEqual(alias.renderHash, legacy.renderHash);
  assert.equal(alias.nativePcmHash, legacy.nativePcmHash);
  const canonical = await render(authored, "main", { range, intent: "analysis" });
  assert.equal(canonical.cached, true);
  assert.equal(canonical.renderHash, alias.renderHash);
  assert.equal(canonical.manifestPath, alias.manifestPath);
  assert.deepEqual(canonical.analysisTaps, alias.analysisTaps);
  const manifest = JSON.parse(await readFile(alias.manifestPath, "utf8"));
  assert.equal(manifest.intent, "analysis");
  assert.equal(manifest.quality, "preview");
  assert.equal(manifest.target, "main");
  const plan = await compiled.estimate("main", { range, intent: "inspection" });
  assert.deepEqual(plan, await estimate(authored, "main", { range, intent: "analysis" }));
  assert.equal(plan.cacheMisses, 0);
  assert.equal(plan.inspectionFiles, canonical.analysisTaps.length);
  assert.ok(canonical.analysisTaps.length > 0);

  const query = (renderHash: string) => contributors(authored, { renderHash, summingPoint: "main", band: hz(100, 1000) });
  const previous = await query(legacy.renderHash);
  assert.equal(previous.status, "ok", JSON.stringify(previous));
  assert.deepEqual(previous.value, (await query(canonical.renderHash)).value);
  assert.equal(await readFile(legacy.manifestPath, "utf8"), original);
});

test("concurrent analysis publishers converge on render and target-tap objects", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-cache-race-"));
  const project = standalone(
    delay(sine(hz(220)).gain(dB(-12)), { time: ms(7), feedback: norm(0.2) }),
    { duration: sec(0.15), executionContext: { projectRoot: root } },
  );
  const results = await Promise.all(Array.from({ length: 4 }, (_, index) => render(project, "master", {
    intent: index % 2 === 0 ? "analysis" : "inspection",
  })));
  assert.equal(results.filter((result) => !result.cached).length, 1);
  assert.equal(results.filter((result) => result.cached).length, 3);
  assert.equal(new Set(results.map((result) => result.renderHash)).size, 1);
  assert.equal(new Set(results.map((result) => result.nativePcmHash)).size, 1);
  assert.equal(new Set(results.map((result) => result.encodedFileHash)).size, 1);
  for (const result of results) {
    const key = `render:${result.renderHash}`;
    const tapKey = result.analysisTaps[0]!.key;
    assert.deepEqual(result.cache, result.cached
      ? { hits: [tapKey, key], misses: [] }
      : { hits: [], misses: [tapKey, key] });
    assert.deepEqual(result.analysisTaps[0]!.measurements, result.measurements);
  }
});

test("render cache identity follows semantic options but ignores roots and unused seeds", async () => {
  const projectRootA = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-cache-project-a-"));
  const projectRootB = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-cache-project-b-"));
  const artifactRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-cache-artifacts-"));
  const makeProject = (projectRoot: string) => standalone(sine(hz(180)).gain(dB(-15)), {
    duration: sec(0.1), executionContext: { projectRoot, artifactRoot },
  });
  const baseline = await render(makeProject(projectRootA), "master");
  const rebuilt = await render(makeProject(projectRootB), "master", { seed: 9876 });
  assert.equal(rebuilt.renderHash, baseline.renderHash,
    "an equivalent canonical project, another capability root, and an unused seed must reuse the object");
  assert.equal(rebuilt.cached, true);

  for (const options of [
    { range: sec(0.01, 0.08) },
    { sampleRate: 44_100 as const },
    { encoding: "wav-pcm24" as const },
    { quality: "final" as const },
    { intent: "analysis" as const },
    { tail: "truncate" as const },
  ]) {
    const changed = await render(makeProject(projectRootA), "master", options);
    assert.equal(changed.cached, false);
    assert.notEqual(changed.renderHash, baseline.renderHash);
    const warm = await render(makeProject(projectRootB), "master", options);
    assert.equal(warm.cached, true);
    assert.equal(warm.renderHash, changed.renderHash);
    assert.equal(warm.nativePcmHash, changed.nativePcmHash);
    assert.equal(warm.encodedFileHash, changed.encodedFileHash);
  }

  const seeded = (seed: number) => render(standalone(noise().randomStream("cache-seed"), {
    duration: sec(0.02), executionContext: { projectRoot: projectRootA, artifactRoot },
  }), "master", { seed });
  const seededOne = await seeded(1);
  const seededTwo = await seeded(2);
  assert.notEqual(seededOne.renderHash, seededTwo.renderHash);
  assert.equal(seededOne.cached, false);
  assert.equal(seededTwo.cached, false);
  assert.equal((await seeded(1)).cached, true);
});

test("lazy signal materialization renders once, reuses exactly, and repairs corrupt objects", async () => {
  const projectRootA = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-materialization-a-"));
  const projectRootB = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-materialization-b-"));
  const artifactRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-materialization-store-"));
  const graph = delay(sine(hz(330)).gain(dB(-12)), {
    time: ms(13), feedback: norm(0.35), damping: norm(0),
  });
  const frozen = freeze(graph, { duration: ms(80), tail: ms(40) }).id("frozen-tone");
  const authored = standalone(frozen, {
    executionContext: { projectRoot: projectRootA, artifactRoot },
  });
  const projectedCold = await estimate(authored, "master");
  assert.equal(projectedCold.cacheHits, 0);
  assert.equal(projectedCold.cacheMisses, 2);
  assert.equal(projectedCold.audioSecondsToProcess, 0.12);
  const cold = await render(authored, "master");
  const materializationKey = cold.cache.misses.find((key) => key.startsWith("materialization:"));
  assert(materializationKey);
  assert(cold.cache.misses.includes(`render:${cold.renderHash}`));
  assert.equal(cold.cached, false);
  assert.equal(inspectWav(await readFile(cold.path)).frames, 5_760);

  const direct = await render(standalone(graph, {
    duration: sec(0.08), executionContext: { projectRoot: projectRootB, artifactRoot },
  }), "master", { tail: ms(40) });
  assert.equal(cold.nativePcmHash, direct.nativePcmHash,
    "playing a materialization once must match the same finite direct graph render");

  const renamed = freeze(graph, { duration: ms(80), tail: ms(40) }).id("renamed-frozen-tone");
  const renamedProject = standalone(renamed, {
    executionContext: { projectRoot: projectRootB, artifactRoot },
  });
  const projectedReuse = await estimate(renamedProject, "master", { encoding: "wav-pcm24" });
  assert.equal(projectedReuse.cacheHits, 1);
  assert.equal(projectedReuse.cacheMisses, 1);
  const reused = await render(renamedProject, "master", { encoding: "wav-pcm24" });
  assert.equal(reused.cached, false, "a dependency hit is not a complete target hit");
  assert(reused.cache.hits.includes(materializationKey));
  assert(reused.cache.misses.includes(`render:${reused.renderHash}`));
  assert.equal(reused.nativePcmHash, cold.nativePcmHash);
  const directTarget = await render(renamedProject, renamed, { quality: "final" });
  assert.equal(directTarget.target, "renamed-frozen-tone");
  assert(directTarget.cache.hits.includes(materializationKey));
  assert.equal(directTarget.nativePcmHash, cold.nativePcmHash);

  const schemaRoot = resolve(artifactRoot, "cache/schema-2_28");
  const profile = (await readdir(schemaRoot)).find((name) => name.startsWith("profile-"));
  assert(profile);
  const digest = materializationKey.slice("materialization:sha256:".length);
  const object = resolve(schemaRoot, profile, "materializations", digest);
  assert.deepEqual((await readdir(object)).sort(), ["manifest.json", "native.pcm"]);

  await writeFile(resolve(object, "native.pcm"), "broken");
  const repairedPcm = await render(renamedProject, "master", { intent: "analysis" });
  assert(repairedPcm.cache.misses.includes(materializationKey));
  assert.equal(repairedPcm.nativePcmHash, cold.nativePcmHash);
  assert(repairedPcm.diagnostics.some((diagnostic) =>
    diagnostic.code === "CACHE_CORRUPT" && diagnostic.details?.cacheKey === materializationKey));

  await writeFile(resolve(object, "manifest.json"), "{}");
  const repairedManifest = await render(renamedProject, "master", { tail: "truncate" });
  assert(repairedManifest.cache.misses.includes(materializationKey));
  assert.equal(repairedManifest.nativePcmHash, cold.nativePcmHash);
  assert(repairedManifest.diagnostics.some((diagnostic) => diagnostic.code === "CACHE_CORRUPT"));
});

test("instrument materialization matches one direct voice and binds note, velocity, tail, and seed", async () => {
  const projectRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-instrument-materialization-"));
  const artifactRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-instrument-materialization-store-"));
  const context = { projectRoot, artifactRoot };
  const voice = subtractive({
    oscillators: [{ wave: "sine" }],
    ampEnvelope: env.adsr({ attack: ms(0), decay: ms(0), sustain: norm(1), release: ms(40) }),
  }).id("materialized-voice");
  const frozen = freeze(voice, {
    note: hz(220), velocity: norm(0.65), duration: ms(80), tail: ms(40),
  }).id("frozen-note");
  const projectWithFrozenVoice = standalone(frozen, { executionContext: context });
  const materialized = await render(projectWithFrozenVoice, "master", { seed: 17 });
  // The instrument's own graph precedes the source graph in canonical IR.
  // Both estimate and render must resolve the alias against the main input.
  const projected = await estimate(projectWithFrozenVoice, "frozen-note", { seed: 17, tail: "auto" });
  assert.equal(projected.audioSecondsToProcess, 0.12);
  const byName = await render(projectWithFrozenVoice, "frozen-note", { seed: 17, tail: "auto" });
  assert.equal(byName.nativePcmHash, materialized.nativePcmHash);
  const direct = await render(standalone(
    note("A3", { duration: beats(1), velocity: norm(0.65) }).sound(voice).id("direct-note"),
    { tempo: bpm(750), executionContext: context },
  ), "master", { seed: 17 });
  assert.equal(materialized.nativePcmHash, direct.nativePcmHash,
    "one NoteOn at frame zero and NoteOff at 80 ms must equal the ordinary playable voice path");
  assert.equal(inspectWav(await readFile(materialized.path)).frames, 5_760);

  const materializationKey = (result: Awaited<ReturnType<typeof render>>) =>
    [...result.cache.hits, ...result.cache.misses].find((key) => key.startsWith("materialization:"));
  const firstKey = materializationKey(materialized);
  assert(firstKey);
  const schemaRoot = resolve(artifactRoot, "cache/schema-2_28");
  const profile = (await readdir(schemaRoot)).find((name) => name.startsWith("profile-"));
  assert(profile);
  const manifest = JSON.parse(await readFile(resolve(
    schemaRoot,
    profile,
    "materializations",
    firstKey.slice("materialization:sha256:".length),
    "manifest.json",
  ), "utf8")) as Record<string, unknown>;
  assert.equal(manifest.schemaVersion, "4");
  assert.equal(manifest.kind, "materialization");
  assert.equal(manifest.templateKind, "instrument");
  assert.equal(manifest.noteHz, 220);
  assert.equal(manifest.velocity, 0.65);
  assert.deepEqual(manifest.parameters, { kind: "parameter-binding-v1", values: {} });
  assert.match(manifest.voiceRandomStream as string, /^sha256:[0-9a-f]{64}$/);
  const renamed = await render(standalone(freeze(voice, {
    note: hz(220), velocity: norm(0.65), duration: ms(80), tail: ms(40),
  }).id("renamed-note"), { executionContext: context }), "master", { seed: 99, encoding: "wav-pcm24" });
  assert.equal(materializationKey(renamed), firstKey);
  assert(renamed.cache.hits.includes(firstKey));
  const renamedInstrument = await render(standalone(freeze(voice.id("renamed-materialized-voice"), {
    note: hz(220), velocity: norm(0.65), duration: ms(80), tail: ms(40),
  }), { executionContext: context }), "master", { seed: 17, encoding: "wav-pcm24" });
  assert.equal(materializationKey(renamedInstrument), firstKey,
    "an instrument alias must not move its materialized dependency identity");
  assert.equal(renamedInstrument.nativePcmHash, materialized.nativePcmHash);
  assert(renamedInstrument.cache.hits.includes(firstKey));

  const boundVoice = instrument((event) => sine(event.note)
    .mul(event.param("level")), {
    ampEnvelope: env.adsr({ attack: ms(0), decay: ms(0), sustain: norm(1), release: ms(40) }),
    parameters: [{ name: "level", default: norm(0.5), min: norm(0), max: norm(1) }],
  }).id("bound-materialized-voice");
  const bound = await render(standalone(boundVoice.freeze(
    { level: norm(0.25) },
    { note: hz(220), velocity: norm(0.8), duration: ms(80), tail: ms(40) },
  ), { executionContext: context }), "master", { seed: 17 });
  const directBound = await render(standalone(
    note("A3", { duration: beats(1), velocity: norm(0.8) })
      .sound(boundVoice)
      .set("level", norm(0.25))
      .id("direct-bound-note"),
    { tempo: bpm(750), executionContext: context },
  ), "master", { seed: 17 });
  assert.equal(bound.nativePcmHash, directBound.nativePcmHash,
    "a materialized parameter binding must reach the same native voice slot as ordinary .set()");
  const boundKey = materializationKey(bound);
  assert(boundKey);
  const boundManifest = JSON.parse(await readFile(resolve(
    schemaRoot,
    profile,
    "materializations",
    boundKey.slice("materialization:sha256:".length),
    "manifest.json",
  ), "utf8")) as Record<string, unknown>;
  assert.deepEqual(boundManifest.parameters, {
    kind: "parameter-binding-v1",
    values: { level: norm(0.25) },
  });
  const changedBinding = await render(standalone(boundVoice.freeze(
    { level: norm(0.75) },
    { note: hz(220), velocity: norm(0.8), duration: ms(80), tail: ms(40) },
  ), { executionContext: context }), "master", { seed: 17 });
  assert.notEqual(materializationKey(changedBinding), boundKey);
  assert.notEqual(changedBinding.nativePcmHash, bound.nativePcmHash);

  const frozenArchetype = await render(standalone(kick808().freeze(
    { decay: ms(60), drive: norm(0.25) },
    { duration: ms(80), tail: ms(40), seed: 5 },
  ), { executionContext: context }), "master");
  const archetypeKey = materializationKey(frozenArchetype);
  assert(archetypeKey);
  const archetypeManifest = JSON.parse(await readFile(resolve(
    schemaRoot,
    profile,
    "materializations",
    archetypeKey.slice("materialization:sha256:".length),
    "manifest.json",
  ), "utf8")) as Record<string, unknown>;
  assert.deepEqual(archetypeManifest.parameters, {
    kind: "parameter-binding-v1",
    values: { decay: ms(60), drive: norm(0.25) },
  });
  assert((frozenArchetype.measurements.peak.sample.value?.value ?? -Infinity) > -Infinity,
    "an archetype binding must traverse the complete renderer and produce measured PCM");

  const truncated = await render(standalone(freeze(voice, {
    note: hz(220), velocity: norm(0.65), duration: ms(80), tail: ms(10),
  }), { executionContext: context }), "master", { seed: 17 });
  const truncatedPcm = channel(inspectWav(await readFile(truncated.path)));
  const completePcm = channel(inspectWav(await readFile(materialized.path)));
  assert.equal(truncatedPcm.length, 4_320);
  assert.deepEqual(truncatedPcm, completePcm.slice(0, 4_320));
  assert(truncatedPcm.slice(-100).some((sample) => Math.abs(sample) > 1.0e-4),
    "an insufficient explicit tail must truncate an otherwise-active release");

  const silent = await render(standalone(freeze(voice, {
    note: hz(220), velocity: norm(0), duration: ms(80), tail: ms(40), seed: 7,
  }), { executionContext: context }), "master");
  assert([...channel(inspectWav(await readFile(silent.path)))].every((sample) => sample === 0));

  const seededVoice = hat({ decay: ms(25) }).randomStream("materialized-hat");
  const inherited = (seed: number) => render(standalone(freeze(seededVoice, {
    duration: ms(30), tail: ms(10), seed: "inherit",
  }), { executionContext: context }), "master", { seed });
  const inheritedOne = await inherited(1);
  const inheritedTwo = await inherited(2);
  assert.notEqual(inheritedOne.nativePcmHash, inheritedTwo.nativePcmHash);
  assert.notEqual(materializationKey(inheritedOne), materializationKey(inheritedTwo));

  const local = (seed: number, encoding: "wav-f32" | "wav-pcm24" = "wav-f32") => render(standalone(freeze(seededVoice, {
    duration: ms(30), tail: ms(10), seed: 9,
  }), { executionContext: context }), "master", { seed, encoding });
  const localOne = await local(1);
  const localTwo = await local(2, "wav-pcm24");
  assert.equal(localOne.nativePcmHash, localTwo.nativePcmHash);
  assert.equal(materializationKey(localOne), materializationKey(localTwo));
  assert(localTwo.cache.hits.includes(materializationKey(localOne)!));

  const implicitStreamOne = await render(standalone(freeze(hat({ decay: ms(25) }).id("hat-alias-a"), {
    duration: ms(30), tail: ms(10), seed: 9,
  }), { executionContext: context }), "master");
  const implicitStreamTwo = await render(standalone(freeze(hat({ decay: ms(25) }).id("hat-alias-b"), {
    duration: ms(30), tail: ms(10), seed: 9,
  }), { executionContext: context }), "master", { encoding: "wav-pcm24" });
  assert.equal(materializationKey(implicitStreamOne), materializationKey(implicitStreamTwo));
  assert.equal(implicitStreamOne.nativePcmHash, implicitStreamTwo.nativePcmHash);
  assert(implicitStreamTwo.cache.hits.includes(materializationKey(implicitStreamOne)!));
});

test("materialization identity resolves seed and asset content and concurrent publishers converge", async () => {
  const projectRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-materialization-identity-"));
  const artifactRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-materialization-identity-store-"));
  const context = { projectRoot, artifactRoot };
  const materializationKey = (result: Awaited<ReturnType<typeof render>>) =>
    [...result.cache.hits, ...result.cache.misses].find((key) => key.startsWith("materialization:"));

  const pureOne = await render(standalone(
    freeze(sine(hz(220)), { duration: ms(20), seed: "inherit" }).id("pure-one"),
    { executionContext: context },
  ), "master", { seed: 1 });
  const pureTwo = await render(standalone(
    freeze(sine(hz(220)), { duration: ms(20), seed: "inherit" }).id("pure-two"),
    { executionContext: context },
  ), "master", { seed: 99, encoding: "wav-pcm24" });
  assert.equal(materializationKey(pureTwo), materializationKey(pureOne));
  assert(pureTwo.cache.hits.includes(materializationKey(pureOne)!));
  assert.equal(pureTwo.nativePcmHash, pureOne.nativePcmHash);

  const inherited = (id: string) => standalone(
    freeze(noise().randomStream("frozen-noise"), { duration: ms(20) }).id(id),
    { executionContext: context },
  );
  const inheritedOne = await render(inherited("inherited-one"), "master", { seed: 1 });
  const inheritedTwo = await render(inherited("inherited-two"), "master", { seed: 2 });
  assert.notEqual(materializationKey(inheritedOne), materializationKey(inheritedTwo));
  assert.notEqual(inheritedOne.nativePcmHash, inheritedTwo.nativePcmHash);

  const local = (id: string) => standalone(
    freeze(noise().randomStream("local-noise"), { duration: ms(20), seed: 7 }).id(id),
    { executionContext: context },
  );
  const localOne = await render(local("local-one"), "master", { seed: 1 });
  const localTwo = await render(local("local-two"), "master", { seed: 2, encoding: "wav-pcm24" });
  assert.equal(materializationKey(localTwo), materializationKey(localOne));
  assert(localTwo.cache.hits.includes(materializationKey(localOne)!));
  assert.equal(localTwo.nativePcmHash, localOne.nativePcmHash);

  const raceArtifactRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-materialization-race-"));
  const raceContext = { projectRoot, artifactRoot: raceArtifactRoot };
  const requests = [
    {},
    { encoding: "wav-pcm24" as const },
    { quality: "final" as const },
    { intent: "analysis" as const },
  ];
  const raced = await Promise.all(requests.map((options, index) => render(standalone(
    freeze(delay(sine(hz(180)), { time: ms(5), feedback: norm(0.2) }), {
      duration: ms(30), tail: ms(10),
    }).id(`race-${index}`),
    { executionContext: raceContext },
  ), "master", options)));
  const raceKeys = raced.map((result) => materializationKey(result));
  assert.equal(new Set(raceKeys).size, 1);
  assert.equal(raced.filter((result) => result.cache.misses.includes(raceKeys[0]!)).length, 1);
  assert.equal(raced.filter((result) => result.cache.hits.includes(raceKeys[0]!)).length, 3);
  assert.equal(new Set(raced.map((result) => result.nativePcmHash)).size, 1);

  const sourceRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-materialization-asset-source-"));
  const source = await render(standalone(sine(hz(300)).gain(dB(-9)), {
    duration: sec(0.03), executionContext: { projectRoot: sourceRoot },
  }), "master");
  const assetRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-materialization-assets-"));
  const firstEntry = await registry(assetRoot).import(source.path, { as: "tones/first" });
  const secondEntry = await registry(assetRoot).import(source.path, { as: "tones/alias" });
  assert.equal(firstEntry.pcmHash, secondEntry.pcmHash);
  const assetContext = { projectRoot: assetRoot };
  const firstAsset = await render(standalone(
    freeze(convolve(impulse(), sample("tones/first"), { mix: norm(1) }), {
      duration: ms(30),
    }).id("first-asset"),
    { executionContext: assetContext },
  ), "master");
  const secondAsset = await render(standalone(
    freeze(convolve(impulse(), sample("tones/alias"), { mix: norm(1) }), {
      duration: ms(30),
    }).id("aliased-asset"),
    { executionContext: assetContext },
  ), "master", { encoding: "wav-pcm24" });
  assert(firstAsset.cache.misses.includes(`decoded-asset:${assetObjectHash(firstEntry)}`));
  assert.equal(materializationKey(secondAsset), materializationKey(firstAsset),
    "resolved asset content, not its logical alias, belongs in materialization identity");
  assert(secondAsset.cache.hits.includes(materializationKey(firstAsset)!));
  assert.equal(secondAsset.nativePcmHash, firstAsset.nativePcmHash);
});

test("root seed is ignored for pure graphs and changes seeded PCM", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-seed-"));
  const context = { projectRoot: root };
  const pure = standalone(sine(hz(200)), { duration: sec(0.02), executionContext: context });
  assert.equal((await render(pure, "master", { seed: 1 })).renderHash, (await render(pure, "master", { seed: 99 })).renderHash);
  const seeded = standalone(noise().randomStream("stable").gain(dB(-18)), { duration: sec(0.02), executionContext: context });
  assert.notEqual((await render(seeded, "master", { seed: 1 })).nativePcmHash, (await render(seeded, "master", { seed: 2 })).nativePcmHash);
});



test("verified delay checkpoints restore exact unaligned partial renders and repair corruption", async () => {
  const projectRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-checkpoint-delay-"));
  const artifactRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-checkpoint-delay-store-"));
  const context = { projectRoot, artifactRoot };
  const authored = standalone(delay(dc(0.1), {
    time: ms(13), feedback: norm(0.35), damping: norm(0.2),
  }).id("checkpoint-delay"), { duration: sec(3), executionContext: context });
  const full = await render(authored, "master");
  assert.equal(full.cache.misses.filter((key) => key.startsWith("checkpoint:")).length, 2);
  assert.deepEqual(full.cache.misses, [...full.cache.misses].sort());
  const fullPcm = channel(inspectWav(await readFile(full.path)));
  const fullManifest = JSON.parse(await readFile(full.manifestPath, "utf8"));
  assert.equal(fullManifest.schemaVersion, "1.9");
  assert.equal(fullManifest.renderIdentityVersion, "3");
  assert.equal(fullManifest.checkpoint, null);
  const partial = await render(authored, "master", { range: sec(1.337, 2.113) });
  const checkpointKey = partial.cache.hits.find((key) => key.startsWith("checkpoint:"));
  assert(checkpointKey);
  const partialManifest = JSON.parse(await readFile(partial.manifestPath, "utf8"));
  assert.equal(partialManifest.checkpoint, checkpointKey.slice("checkpoint:".length));
  assert.equal(partial.temporalAccuracy.processedFrom.value, 1_000);
  assert(Math.abs(partial.temporalAccuracy.effectivePreroll.value - 337) < 1.0e-9);
  const partialPcm = channel(inspectWav(await readFile(partial.path)));
  assert.deepEqual(partialPcm, fullPcm.slice(Math.round(1.337 * 48_000), Math.round(2.113 * 48_000)));

  const originRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-checkpoint-origin-"));
  const originOnly = standalone(delay(dc(0.1), {
    time: ms(13), feedback: norm(0.35), damping: norm(0.2),
  }).id("origin-only-delay"), {
    duration: sec(11), executionContext: { projectRoot, artifactRoot: originRoot },
  });
  const originPcm = channel(inspectWav(await readFile((await render(originOnly, "master")).path)));
  assert.deepEqual(fullPcm, originPcm.slice(0, fullPcm.length),
    "interval publication must be byte-identical to one uninterrupted origin execution");

  const aliased = standalone(delay(dc(0.1), {
    time: ms(13), feedback: norm(0.35), damping: norm(0.2),
  }).id("author-only-alias"), { duration: sec(3), executionContext: context });
  const aliasResult = await render(aliased, "master", {
    range: sec(1.337, 2.113), encoding: "wav-pcm24",
  });
  assert(aliasResult.cache.hits.includes(checkpointKey),
    "author aliases must not enter checkpoint dependency identity");
  assert.equal(aliasResult.nativePcmHash, partial.nativePcmHash);

  const changed = standalone(delay(dc(0.1), {
    time: ms(13), feedback: norm(0.36), damping: norm(0.2),
  }), { duration: sec(3), executionContext: context });
  const changedResult = await render(changed, "master", { range: sec(1.337, 2.113) });
  const changedKey = changedResult.cache.misses.find((key) => key.startsWith("checkpoint:"));
  assert(changedKey);
  assert.notEqual(changedKey, checkpointKey, "an audible dependency edit must move checkpoint identity");

  const multiDelay = standalone(mix(
    delay(dc(0.1), { time: ms(11), feedback: norm(0.2) }),
    delay(dc(0.05), { time: ms(17), feedback: norm(0.3) }),
  ), { duration: sec(3), executionContext: context });
  const multiDelayPartial = await render(multiDelay, "master", {
    range: sec(1.337, 2.113),
  });
  assert(![...multiDelayPartial.cache.hits, ...multiDelayPartial.cache.misses]
    .some((key) => key.startsWith("checkpoint:")));
  assert.equal(multiDelayPartial.temporalAccuracy.processedFrom.value, 0,
    "an ineligible graph must remain an exact origin-replay render");
  const fromSecondCheckpoint = await render(authored, "master", {
    range: sec(2.337, 2.713), intent: "inspection",
  });
  assert.equal(fromSecondCheckpoint.temporalAccuracy.processedFrom.value, 2_000);
  assert.deepEqual(
    channel(inspectWav(await readFile(fromSecondCheckpoint.path))),
    fullPcm.slice(Math.round(2.337 * 48_000), Math.round(2.713 * 48_000)),
  );

  const at44100 = await render(authored, "master", { sampleRate: 44100 });
  const partial44100 = await render(authored, "master", {
    sampleRate: 44100, range: sec(1.111, 2.222),
  });
  assert(partial44100.cache.hits.some((key) => key.startsWith("checkpoint:")));
  assert.deepEqual(
    channel(inspectWav(await readFile(partial44100.path))),
    channel(inspectWav(await readFile(at44100.path))).slice(
      Math.round(1.111 * 44_100),
      Math.round(2.222 * 44_100),
    ),
  );

  const schemaRoot = resolve(artifactRoot, "cache/schema-2_28");
  const profile = (await readdir(schemaRoot)).find((name) => name.startsWith("profile-"));
  assert(profile);
  const checkpointObject = resolve(
    schemaRoot,
    profile,
    "states",
    checkpointKey.slice("checkpoint:sha256:".length),
  );
  await writeFile(resolve(checkpointObject, "state.json"), "{}\n");
  const repaired = await render(authored, "master", {
    range: sec(1.337, 2.113), encoding: "wav-pcm24",
  });
  assert(repaired.cache.misses.includes(checkpointKey));
  assert(!repaired.cache.hits.includes(checkpointKey));
  assert(repaired.diagnostics.some((diagnostic) =>
    diagnostic.code === "CACHE_CORRUPT" && diagnostic.details?.cacheKey === checkpointKey));
  assert.equal(repaired.nativePcmHash, partial.nativePcmHash);
  assert.equal(repaired.temporalAccuracy.processedFrom.value, 0);
  const reused = await render(authored, "master", {
    range: sec(1.337, 2.113), quality: "final", seed: 99,
  });
  assert(reused.cache.hits.includes(checkpointKey));
  assert.equal(reused.nativePcmHash, partial.nativePcmHash);
  assert.equal(reused.temporalAccuracy.processedFrom.value, 1_000);

  const raceArtifactRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-checkpoint-race-"));
  const race = standalone(delay(dc(0.1), {
    time: ms(13), feedback: norm(0.35), damping: norm(0.2),
  }).id("checkpoint-delay"), {
    duration: sec(3), executionContext: { projectRoot, artifactRoot: raceArtifactRoot },
  });
  const raced = await Promise.all([
    render(race, "master", { range: sec(1.337, 2.113) }),
    render(race, "master", { range: sec(1.337, 2.113), encoding: "wav-pcm24" }),
  ]);
  const racedKeys = raced.map((result) => [...result.cache.hits, ...result.cache.misses]
    .find((key) => key.startsWith("checkpoint:")));
  assert.equal(new Set(racedKeys).size, 1);
  assert.equal(racedKeys[0], checkpointKey, "artifact roots must not enter checkpoint identity");
  assert.equal(raced.filter((result) => result.cache.misses.includes(racedKeys[0]!)).length, 1);
  assert.equal(raced.filter((result) => result.cache.hits.includes(racedKeys[0]!)).length, 1);
  assert.equal(raced[0]!.nativePcmHash, raced[1]!.nativePcmHash);
});

test("generated processor checkpoints preserve oscillators, noise colors, impulses, and filters", async () => {
  const projectRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-checkpoint-generated-"));
  const artifactRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-checkpoint-generated-store-"));
  const context = { projectRoot, artifactRoot };
  const cases = [
    ["sine", "white", "lowpass"],
    ["saw", "pink", "highpass"],
    ["square", "brown", "bandpass"],
    ["triangle", "blue", "notch"],
  ] as const;
  const makeProject = (
    wave: (typeof cases)[number][0],
    color: (typeof cases)[number][1],
    mode: (typeof cases)[number][2],
    alias: string,
  ) => {
    const frequency = control.map(lfo.sine(hz(0.7)), {
      input: [bipolar(-1), bipolar(1)],
      output: [hz(170), hz(310)],
      curve: "exponential",
    });
    const tone = wave === "sine" ? sine(frequency)
      : wave === "saw" ? saw(frequency)
        : wave === "square" ? square(frequency)
          : tri(frequency);
    const cutoff = control.map(lfo.triangle(hz(0.43)), {
      input: [bipolar(-1), bipolar(1)],
      output: [hz(500), hz(2_500)],
      curve: "exponential",
    });
    return standalone(delay(svf12(mix(
      tone.gain(dB(-18)),
      noise(color).randomStream("generated-checkpoint-noise").gain(dB(-30)),
      impulse().gain(dB(-24)),
    ), { mode, cutoff, q: q(0.9) }), {
      time: ms(19), feedback: norm(0.27), damping: norm(0.31),
    }).id(alias), { duration: sec(2.4), executionContext: context });
  };

  let firstCheckpoint = "";
  let firstPartialHash = "";
  for (let index = 0; index < cases.length; index += 1) {
    const [wave, color, mode] = cases[index]!;
    const sampleRate = index === cases.length - 1 ? 96_000 : 48_000;
    const seed = 10 + index;
    const authored = makeProject(wave, color, mode, `generated-${index}`);
    const fullResult = await render(authored, "master", { sampleRate, seed });
    const full = channel(inspectWav(await readFile(fullResult.path)));
    const start = index < 2 ? 1.137 : 2.137;
    const end = index < 2 ? 2.111 : 2.311;
    const partial = await render(authored, "master", { sampleRate, seed, range: sec(start, end) });
    const checkpointKey = partial.cache.hits.find((key) => key.startsWith("checkpoint:"));
    assert(checkpointKey, `${wave}/${color}/${mode} must restore a verified checkpoint`);
    assert.equal(partial.temporalAccuracy.processedFrom.value, index < 2 ? 1_000 : 2_000);
    assert.deepEqual(
      channel(inspectWav(await readFile(partial.path))),
      full.slice(Math.round(start * sampleRate), Math.round(end * sampleRate)),
      `${wave}/${color}/${mode} checkpoint output must equal the full-render slice`,
    );
    if (index === 0) {
      firstCheckpoint = checkpointKey;
      firstPartialHash = partial.nativePcmHash;
    }
  }

  const aliased = makeProject("sine", "white", "lowpass", "renamed-generated-root");
  const aliasResult = await render(aliased, "master", {
    seed: 10, range: sec(1.137, 2.111), encoding: "wav-pcm24",
  });
  assert(aliasResult.cache.hits.includes(firstCheckpoint));
  assert.equal(aliasResult.nativePcmHash, firstPartialHash);

  const changedSeed = await render(makeProject("sine", "white", "lowpass", "generated-seed"), "master", {
    seed: 99, range: sec(1.137, 2.111),
  });
  const changedCheckpoint = changedSeed.cache.misses.find((key) => key.startsWith("checkpoint:"));
  assert(changedCheckpoint);
  assert.notEqual(changedCheckpoint, firstCheckpoint);
  assert.notEqual(changedSeed.nativePcmHash, firstPartialHash);
  assert.equal(changedSeed.temporalAccuracy.processedFrom.value, 0);
  const reusedSeed = await render(makeProject("sine", "white", "lowpass", "generated-seed-alias"), "master", {
    seed: 99, range: sec(1.137, 2.111), encoding: "wav-pcm24",
  });
  assert(reusedSeed.cache.hits.includes(changedCheckpoint));
  assert.equal(reusedSeed.nativePcmHash, changedSeed.nativePcmHash);
});

test("authored master delay checkpoints restore exact arranged PCM and reject stale routes", async () => {
  const projectRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-effect-checkpoint-"));
  const makeProject = (options: {
    artifactRoot: string;
    alias: string;
    time: Ms | Beats;
    feedback: number;
    damping: number;
    stereo: "mono" | "ping-pong";
    mix: number;
    maxTail?: Ms | undefined;
    tempo?: number | undefined;
    gain?: number | undefined;
    onBus?: boolean | undefined;
  }) => {
    const voice = instrument((context) => sine(context.note).mul(context.gate))
      .randomStream("authored-checkpoint-voice")
      .id(`voice-${options.alias}`);
    const part = s(voice).pattern("x ~ x x").id(`part-${options.alias}`);
    const song = arrange(section(`section-${options.alias}`, {
      length: bars(2), layers: [part],
    })).id(`song-${options.alias}`);
    const echo = delayFx({
      time: options.time,
      feedback: norm(options.feedback),
      damping: norm(options.damping),
      stereo: options.stereo,
      mix: norm(options.mix),
      ...(options.maxTail ? { maxTail: options.maxTail } : {}),
    }).id(`echo-${options.alias}`);
    const input = bus({
      id: `bus-${options.alias}`,
      input: song,
      gain: dB(options.gain ?? 0),
      chain: options.onBus ? [echo] : [],
    });
    const output = master({
      input,
      chain: options.onBus ? [] : [echo],
    }).id(`master-${options.alias}`);
    return {
      authored: project({
        arrangement: song,
        master: output,
        tempo: bpm(options.tempo ?? 120),
        executionContext: { projectRoot, artifactRoot: options.artifactRoot },
      }),
      target: output.explicitId,
    };
  };

  const cases = [
    {
      alias: "dry-mono-ms", sampleRate: 48_000 as const, seed: 0,
      time: ms(37), feedback: 0.25, damping: 0, stereo: "mono" as const, mix: 0,
    },
    {
      alias: "wet-ping-beats", sampleRate: 44_100 as const, seed: 17,
      time: beats(0.25), feedback: 0.5, damping: 0.35, stereo: "ping-pong" as const,
      mix: 1, maxTail: ms(700),
    },
    {
      alias: "mixed-derived", sampleRate: 96_000 as const, seed: 91,
      time: ms(23.7), feedback: 0.63, damping: 0.72, stereo: "mono" as const, mix: 0.43,
    },
  ];
  let reusableKey = "";
  let reusableHash = "";
  for (const [index, entry] of cases.entries()) {
    const artifactRoot = await mkdtemp(resolve(tmpdir(), `audiocode-e2e-effect-state-${index}-`));
    const { authored, target } = makeProject({ ...entry, artifactRoot });
    const fullResult = await render(authored, target, {
      sampleRate: entry.sampleRate, seed: entry.seed,
    });
    assert.equal(fullResult.cache.misses.filter((key) => key.startsWith("checkpoint:")).length, 3);
    const full = channel(inspectWav(await readFile(fullResult.path)));
    const start = index === 2 ? 2.337 : 1.337;
    const end = 3.611;
    const partial = await render(authored, target, {
      sampleRate: entry.sampleRate, seed: entry.seed, range: sec(start, end),
    });
    const key = partial.cache.hits.find((value) => value.startsWith("checkpoint:"));
    assert(key, `${entry.alias} must restore an authored-effect checkpoint`);
    assert.equal(partial.temporalAccuracy.processedFrom.value, index === 2 ? 2_000 : 1_000);
    const actual = channel(inspectWav(await readFile(partial.path)));
    assert.deepEqual(
      actual,
      full.slice(Math.round(start * entry.sampleRate), Math.round(start * entry.sampleRate) + actual.length),
      `${entry.alias} restored output must equal uninterrupted full-render PCM`,
    );
    const manifest = JSON.parse(await readFile(partial.manifestPath, "utf8"));
    assert.equal(manifest.checkpoint, key.slice("checkpoint:".length));
    assert.equal(manifest.latency.frames, 0);
    if (index === 0) {
      reusableKey = key;
      reusableHash = partial.nativePcmHash;
    }
  }

  const sharedRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-effect-alias-store-"));
  const baseline = makeProject({
    artifactRoot: sharedRoot, alias: "route-a", time: ms(37), feedback: 0.25,
    damping: 0, stereo: "mono", mix: 0,
  });
  await render(baseline.authored, baseline.target);
  const baselinePartial = await render(baseline.authored, baseline.target, {
    range: sec(1.337, 3.611),
  });
  const baselineKey = baselinePartial.cache.hits.find((key) => key.startsWith("checkpoint:"));
  assert(baselineKey);
  const renamed = makeProject({
    artifactRoot: sharedRoot, alias: "route-b", time: ms(37), feedback: 0.25,
    damping: 0, stereo: "mono", mix: 0,
  });
  const renamedPartial = await render(renamed.authored, renamed.target, {
    range: sec(1.337, 3.611), encoding: "wav-pcm24",
  });
  assert(renamedPartial.cache.hits.includes(baselineKey),
    "arrangement, pattern, instrument, bus, effect, and master aliases must not define effect state");
  assert.equal(renamedPartial.nativePcmHash, baselinePartial.nativePcmHash);
  const targetHit = await render(baseline.authored, baseline.target, {
    range: sec(1.337, 3.611),
  });
  assert.equal(targetHit.cached, true);
  assert(targetHit.cache.hits.includes(baselineKey));

  for (const changed of [
    makeProject({ artifactRoot: sharedRoot, alias: "feedback", time: ms(37), feedback: 0.26, damping: 0, stereo: "mono", mix: 0 }),
    makeProject({ artifactRoot: sharedRoot, alias: "tempo", time: ms(37), feedback: 0.25, damping: 0, stereo: "mono", mix: 0, tempo: 121 }),
    makeProject({ artifactRoot: sharedRoot, alias: "route-gain", time: ms(37), feedback: 0.25, damping: 0, stereo: "mono", mix: 0, gain: -1 }),
  ]) {
    const result = await render(changed.authored, changed.target, { range: sec(1.337, 3.611) });
    const key = result.cache.misses.find((value) => value.startsWith("checkpoint:"));
    assert(key);
    assert.notEqual(key, baselineKey);
    assert.equal(result.temporalAccuracy.processedFrom.value, 0);
  }

  const schemaRoot = resolve(sharedRoot, "cache/schema-2_28");
  const profile = (await readdir(schemaRoot)).find((name) => name.startsWith("profile-"));
  assert(profile);
  const states = resolve(schemaRoot, profile, "states");
  const digest = baselineKey.slice("checkpoint:sha256:".length);
  const checkpointObject = resolve(states, digest);
  const abandoned = resolve(states, `.${digest}.tmp-abandoned`);
  await mkdir(abandoned);
  await writeFile(resolve(abandoned, "partial"), "not published");

  const forgedState = JSON.parse(await readFile(resolve(checkpointObject, "state.json"), "utf8"));
  forgedState.state.index = forgedState.state.delayFrames;
  const stateBytes = Buffer.from(`${JSON.stringify(forgedState)}\n`);
  const forgedManifest = JSON.parse(await readFile(resolve(checkpointObject, "manifest.json"), "utf8"));
  forgedManifest.stateHash = `sha256:${createHash("sha256").update(stateBytes).digest("hex")}`;
  forgedManifest.stateBytes = stateBytes.length;
  await writeFile(resolve(checkpointObject, "state.json"), stateBytes);
  await writeFile(resolve(checkpointObject, "manifest.json"), `${canonicalStringify(forgedManifest)}\n`);
  const repaired = await render(baseline.authored, baseline.target, {
    range: sec(1.337, 3.611), encoding: "wav-pcm24",
  });
  assert(repaired.cache.misses.includes(baselineKey));
  assert(!repaired.cache.hits.includes(baselineKey));
  assert(repaired.diagnostics.some((diagnostic) =>
    diagnostic.code === "CACHE_CORRUPT" && diagnostic.details?.cacheKey === baselineKey));
  assert.equal(repaired.temporalAccuracy.processedFrom.value, 0);
  assert.equal(repaired.nativePcmHash, baselinePartial.nativePcmHash);
  assert(!(await readdir(states)).includes(`.${digest}.tmp-abandoned`));
  const repairedReuse = await render(baseline.authored, baseline.target, {
    range: sec(1.337, 3.611), quality: "final",
  });
  assert(repairedReuse.cache.hits.includes(baselineKey));
  assert.equal(repairedReuse.temporalAccuracy.processedFrom.value, 1_000);
  assert.equal(repairedReuse.nativePcmHash, baselinePartial.nativePcmHash);

  const raceRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-effect-race-store-"));
  const raced = makeProject({
    artifactRoot: raceRoot, alias: "race", time: ms(37), feedback: 0.25,
    damping: 0, stereo: "mono", mix: 0,
  });
  const raceResults = await Promise.all([
    render(raced.authored, raced.target, { range: sec(1.337, 3.611) }),
    render(raced.authored, raced.target, { range: sec(1.337, 3.611), encoding: "wav-pcm24" }),
  ]);
  const raceKeys = raceResults.map((result) => [...result.cache.hits, ...result.cache.misses]
    .find((key) => key.startsWith("checkpoint:")));
  assert.deepEqual(raceKeys, [baselineKey, baselineKey]);
  assert.equal(raceResults.filter((result) => result.cache.misses.includes(baselineKey)).length, 1);
  assert.equal(raceResults.filter((result) => result.cache.hits.includes(baselineKey)).length, 1);
  assert.equal(raceResults[0]!.nativePcmHash, raceResults[1]!.nativePcmHash);
  assert(reusableKey && reusableHash);
});

test("authored master EQ checkpoints preserve every ordered stereo biquad state", async () => {
  const projectRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-eq-checkpoint-"));
  const makeProject = (options: {
    artifactRoot: string;
    alias: string;
    bands: readonly EqBand[];
    gain?: number | undefined;
    onBus?: boolean | undefined;
    sourceAlias?: string | undefined;
    seededSource?: boolean | undefined;
  }) => {
    const sourceAlias = options.sourceAlias ?? options.alias;
    const voice = instrument((context) => (options.seededSource ? mix(
      sine(context.note),
      noise("white").randomStream("eq-checkpoint-source").gain(dB(-36)),
    ) : sine(context.note)).mul(context.gate)).id(`eq-voice-${sourceAlias}`);
    const part = s(voice).pattern("x ~ x x").id(`eq-part-${sourceAlias}`);
    const song = arrange(section(`eq-section-${sourceAlias}`, {
      length: bars(2), layers: [part],
    })).id(`eq-song-${sourceAlias}`);
    const tone = eq(options.bands).id(`eq-effect-${options.alias}`);
    const input = bus({
      id: `eq-bus-${options.alias}`,
      input: song,
      gain: dB(options.gain ?? 0),
      chain: options.onBus ? [tone] : [],
    });
    const output = master({
      input,
      chain: options.onBus ? [] : [tone],
    }).id(`eq-master-${options.alias}`);
    return {
      authored: project({
        arrangement: song,
        master: output,
        executionContext: { projectRoot, artifactRoot: options.artifactRoot },
      }),
      target: output.explicitId,
    };
  };
  const everyBand: readonly EqBand[] = [
    { type: "highpass", frequency: hz(45), q: q(0.72) },
    { type: "low-shelf", frequency: hz(180), gain: dB(2) },
    { type: "peak", frequency: hz(1_200), gain: dB(-3), q: q(1.4) },
    { type: "high-shelf", frequency: hz(5_000), gain: dB(1.5) },
    { type: "lowpass", frequency: hz(14_000), q: q(0.8) },
  ];
  const cases = [
    ...everyBand.map((band) => [band] as const),
    everyBand,
    [...everyBand].reverse(),
  ];
  for (const [index, bands] of cases.entries()) {
    const artifactRoot = await mkdtemp(resolve(tmpdir(), `audiocode-e2e-eq-state-${index}-`));
    const authored = makeProject({ artifactRoot, alias: `shape-${index}`, bands });
    const sampleRate = index % 3 === 0 ? 44_100 as const
      : index % 3 === 1 ? 48_000 as const : 96_000 as const;
    const fullResult = await render(authored.authored, authored.target, { sampleRate, seed: index });
    assert.equal(fullResult.cache.misses.filter((key) => key.startsWith("checkpoint:")).length, 3);
    const full = channel(inspectWav(await readFile(fullResult.path)));
    assert.equal(full.length, sampleRate * 4, "EQ contributes neither latency nor tail");
    const start = index % 2 === 0 ? 1.137 : 2.337;
    const end = 3.611;
    const partialResult = await render(authored.authored, authored.target, {
      sampleRate, seed: index, range: sec(start, end),
    });
    const key = partialResult.cache.hits.find((value) => value.startsWith("checkpoint:"));
    assert(key, `EQ case ${index} must restore a verified state object`);
    assert.equal(partialResult.temporalAccuracy.processedFrom.value, start < 2 ? 1_000 : 2_000);
    const partial = channel(inspectWav(await readFile(partialResult.path)));
    assert.deepEqual(
      partial,
      full.slice(Math.round(start * sampleRate), Math.round(end * sampleRate)),
      `EQ case ${index} must equal uninterrupted band-major processing`,
    );
  }

  const sharedRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-eq-alias-store-"));
  const baseline = makeProject({ artifactRoot: sharedRoot, alias: "baseline", bands: everyBand });
  await render(baseline.authored, baseline.target);
  const baselinePartial = await render(baseline.authored, baseline.target, {
    range: sec(1.337, 3.611),
  });
  const baselineKey = baselinePartial.cache.hits.find((key) => key.startsWith("checkpoint:"));
  assert(baselineKey);
  const renamed = makeProject({ artifactRoot: sharedRoot, alias: "renamed", bands: everyBand });
  const renamedPartial = await render(renamed.authored, renamed.target, {
    range: sec(1.337, 3.611), encoding: "wav-pcm24",
  });
  assert(renamedPartial.cache.hits.includes(baselineKey));
  assert.equal(renamedPartial.nativePcmHash, baselinePartial.nativePcmHash);
  assert.equal((await render(baseline.authored, baseline.target, {
    range: sec(1.337, 3.611),
  })).cached, true);

  for (const changed of [
    makeProject({ artifactRoot: sharedRoot, alias: "gain", bands: everyBand, gain: -1 }),
    makeProject({ artifactRoot: sharedRoot, alias: "value", bands: [
      ...everyBand.slice(0, 2),
      { type: "peak", frequency: hz(1_200), gain: dB(-2.5), q: q(1.4) },
      ...everyBand.slice(3),
    ] }),
    makeProject({ artifactRoot: sharedRoot, alias: "order", bands: [...everyBand].reverse() }),
  ]) {
    const result = await render(changed.authored, changed.target, { range: sec(1.337, 3.611) });
    const key = result.cache.misses.find((value) => value.startsWith("checkpoint:"));
    assert(key);
    assert.notEqual(key, baselineKey);
    assert.equal(result.temporalAccuracy.processedFrom.value, 0);
  }

  const seededRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-eq-seed-store-"));
  const seeded = makeProject({
    artifactRoot: seededRoot,
    alias: "seed-route",
    sourceAlias: "seed-source",
    bands: everyBand,
    seededSource: true,
  });
  await render(seeded.authored, seeded.target, { seed: 10 });
  const seededTen = await render(seeded.authored, seeded.target, {
    seed: 10, range: sec(1.337, 3.611),
  });
  const seedTenKey = seededTen.cache.hits.find((key) => key.startsWith("checkpoint:"));
  assert(seedTenKey);
  const seededEleven = await render(seeded.authored, seeded.target, {
    seed: 11, range: sec(1.337, 3.611),
  });
  const seedElevenKey = seededEleven.cache.misses.find((key) => key.startsWith("checkpoint:"));
  assert(seedElevenKey);
  assert.notEqual(seedElevenKey, seedTenKey);
  assert.notEqual(seededEleven.nativePcmHash, seededTen.nativePcmHash);

  const schemaRoot = resolve(sharedRoot, "cache/schema-2_28");
  const profile = (await readdir(schemaRoot)).find((name) => name.startsWith("profile-"));
  assert(profile);
  const states = resolve(schemaRoot, profile, "states");
  const digest = baselineKey.slice("checkpoint:sha256:".length);
  const checkpointObject = resolve(states, digest);
  const forgedState = JSON.parse(await readFile(resolve(checkpointObject, "state.json"), "utf8"));
  forgedState.state.bands[0].left.z1Bits = "9221120237041090560";
  const stateBytes = Buffer.from(`${JSON.stringify(forgedState)}\n`);
  const forgedManifest = JSON.parse(await readFile(resolve(checkpointObject, "manifest.json"), "utf8"));
  forgedManifest.stateHash = `sha256:${createHash("sha256").update(stateBytes).digest("hex")}`;
  forgedManifest.stateBytes = stateBytes.length;
  await writeFile(resolve(checkpointObject, "state.json"), stateBytes);
  await writeFile(resolve(checkpointObject, "manifest.json"), `${canonicalStringify(forgedManifest)}\n`);
  const repaired = await render(baseline.authored, baseline.target, {
    range: sec(1.337, 3.611), encoding: "wav-pcm24",
  });
  assert(repaired.cache.misses.includes(baselineKey));
  assert(repaired.diagnostics.some((diagnostic) =>
    diagnostic.code === "CACHE_CORRUPT" && diagnostic.details?.cacheKey === baselineKey));
  assert.equal(repaired.temporalAccuracy.processedFrom.value, 0);
  assert.equal(repaired.nativePcmHash, baselinePartial.nativePcmHash);
  const reused = await render(baseline.authored, baseline.target, {
    range: sec(1.337, 3.611), quality: "final",
  });
  assert(reused.cache.hits.includes(baselineKey));
  assert.equal(reused.nativePcmHash, baselinePartial.nativePcmHash);

  const raceRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-eq-race-store-"));
  const raced = makeProject({ artifactRoot: raceRoot, alias: "race", bands: everyBand });
  const raceResults = await Promise.all([
    render(raced.authored, raced.target, { range: sec(1.337, 3.611) }),
    render(raced.authored, raced.target, { range: sec(1.337, 3.611), encoding: "wav-pcm24" }),
  ]);
  const raceKeys = raceResults.map((result) => [...result.cache.hits, ...result.cache.misses]
    .find((key) => key.startsWith("checkpoint:")));
  assert.deepEqual(raceKeys, [baselineKey, baselineKey]);
  assert.equal(raceResults.filter((result) => result.cache.misses.includes(baselineKey)).length, 1);
  assert.equal(raceResults.filter((result) => result.cache.hits.includes(baselineKey)).length, 1);
  assert.equal(raceResults[0]!.nativePcmHash, raceResults[1]!.nativePcmHash);
});

test("authored master reverb checkpoints preserve nested topology and exact tails", async () => {
  const projectRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-reverb-checkpoint-"));
  const makeProject = (options: {
    artifactRoot: string;
    alias: string;
    size: number;
    decay: number;
    damping: number;
    predelay: number;
    mix: number;
    maxTail?: Ms | undefined;
    gain?: number | undefined;
    onBus?: boolean | undefined;
    seededSource?: boolean | undefined;
  }) => {
    const voice = instrument((context) => (options.seededSource ? mix(
      sine(context.note),
      noise("pink").randomStream("reverb-checkpoint-source").gain(dB(-36)),
    ) : sine(context.note)).mul(context.gate)).id(`reverb-voice-${options.alias}`);
    const part = s(voice).pattern("x ~ x x").id(`reverb-part-${options.alias}`);
    const song = arrange(section(`reverb-section-${options.alias}`, {
      length: bars(2), layers: [part],
    })).id(`reverb-song-${options.alias}`);
    const room = reverb({
      size: norm(options.size),
      decay: ms(options.decay),
      damping: norm(options.damping),
      predelay: ms(options.predelay),
      mix: norm(options.mix),
      ...(options.maxTail ? { maxTail: options.maxTail } : {}),
    }).id(`reverb-effect-${options.alias}`);
    const input = bus({
      id: `reverb-bus-${options.alias}`,
      input: song,
      gain: dB(options.gain ?? 0),
      chain: options.onBus ? [room] : [],
    });
    const output = master({
      input,
      chain: options.onBus ? [] : [room],
    }).id(`reverb-master-${options.alias}`);
    return {
      authored: project({
        arrangement: song,
        master: output,
        executionContext: { projectRoot, artifactRoot: options.artifactRoot },
      }),
      target: output.explicitId,
    };
  };

  const cases = [
    { alias: "dry-zero-predelay", sampleRate: 48_000 as const, seed: 0,
      size: 0, decay: 250, damping: 0, predelay: 0, mix: 0 },
    { alias: "wet-hard-tail", sampleRate: 44_100 as const, seed: 17,
      size: 1, decay: 900, damping: 1, predelay: 0, mix: 1, maxTail: ms(700) },
    { alias: "mixed-derived-tail", sampleRate: 96_000 as const, seed: 91,
      size: 0.63, decay: 320, damping: 0.37, predelay: 17.3, mix: 0.46 },
  ];
  for (const [index, entry] of cases.entries()) {
    const artifactRoot = await mkdtemp(resolve(tmpdir(), `audiocode-e2e-reverb-state-${index}-`));
    const authored = makeProject({ ...entry, artifactRoot });
    const fullResult = await render(authored.authored, authored.target, {
      sampleRate: entry.sampleRate, seed: entry.seed, tail: ms(1_000),
    });
    assert.equal(fullResult.cache.misses.filter((key) => key.startsWith("checkpoint:")).length, 3);
    const full = inspectWav(await readFile(fullResult.path));
    const start = index === 2 ? 2.337 : 1.137;
    const end = 3.611;
    const partialResult = await render(authored.authored, authored.target, {
      sampleRate: entry.sampleRate, seed: entry.seed, range: sec(start, end),
    });
    const key = partialResult.cache.hits.find((value) => value.startsWith("checkpoint:"));
    assert(key, `${entry.alias} must restore a verified reverb state object`);
    assert.equal(partialResult.temporalAccuracy.processedFrom.value, start < 2 ? 1_000 : 2_000);
    const partial = inspectWav(await readFile(partialResult.path));
    for (let channelIndex = 0; channelIndex < 2; channelIndex += 1) {
      assert.deepEqual(
        channel(partial, channelIndex),
        channel(full, channelIndex).slice(
          Math.round(start * entry.sampleRate), Math.round(end * entry.sampleRate),
        ),
        `${entry.alias} restored output must equal uninterrupted reverb PCM`,
      );
    }
  }

  const sharedRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-reverb-alias-store-"));
  const baselineOptions = {
    artifactRoot: sharedRoot, alias: "baseline", size: 0.62, decay: 850,
    damping: 0.37, predelay: 13, mix: 0.46, maxTail: ms(700),
  };
  const baseline = makeProject(baselineOptions);
  const fullResult = await render(baseline.authored, baseline.target, { seed: 23, tail: ms(1_000) });
  const full = inspectWav(await readFile(fullResult.path));
  const baselinePartial = await render(baseline.authored, baseline.target, {
    seed: 23, range: sec(1.337, 3.611),
  });
  const baselineKey = baselinePartial.cache.hits.find((key) => key.startsWith("checkpoint:"));
  assert(baselineKey);
  const renamed = makeProject({ ...baselineOptions, alias: "renamed" });
  const renamedPartial = await render(renamed.authored, renamed.target, {
    seed: 23, range: sec(1.337, 3.611), encoding: "wav-pcm24",
  });
  assert(renamedPartial.cache.hits.includes(baselineKey));
  assert.equal(renamedPartial.nativePcmHash, baselinePartial.nativePcmHash);
  assert.equal((await render(baseline.authored, baseline.target, {
    seed: 23, range: sec(1.337, 3.611),
  })).cached, true);

  const tailResult = await render(baseline.authored, baseline.target, {
    seed: 23, range: sec(3.8, 4), tail: ms(1_000),
  });
  assert(tailResult.cache.hits.some((key) => key.startsWith("checkpoint:")));
  const tail = inspectWav(await readFile(tailResult.path));
  assert.equal(tail.frames, 57_600);
  for (let channelIndex = 0; channelIndex < 2; channelIndex += 1) {
    assert.deepEqual(
      channel(tail, channelIndex),
      channel(full, channelIndex).slice(182_400, 240_000),
      "a restored request spanning the hard tail must equal the full render",
    );
    assert(channel(tail, channelIndex).slice(43_200).every((sample) => sample === 0),
      "the hard reverb tail boundary must remain half-open after restore");
  }

  for (const changed of [
    { ...baselineOptions, alias: "size", size: 0.63 },
    { ...baselineOptions, alias: "decay", decay: 851 },
    { ...baselineOptions, alias: "damping", damping: 0.38 },
    { ...baselineOptions, alias: "predelay", predelay: 14 },
    { ...baselineOptions, alias: "mix", mix: 0.47 },
    { ...baselineOptions, alias: "tail", maxTail: ms(701) },
    { ...baselineOptions, alias: "gain", gain: -1 },
  ]) {
    const authored = makeProject(changed);
    const result = await render(authored.authored, authored.target, {
      seed: 23, range: sec(1.337, 3.611),
    });
    const key = result.cache.misses.find((value) => value.startsWith("checkpoint:"));
    assert(key);
    assert.notEqual(key, baselineKey);
    assert.equal(result.temporalAccuracy.processedFrom.value, 0);
  }
  const seededRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-reverb-seed-store-"));
  const seeded = makeProject({
    ...baselineOptions, artifactRoot: seededRoot, alias: "seeded", seededSource: true,
  });
  await render(seeded.authored, seeded.target, { seed: 23 });
  const seedTwentyThree = await render(seeded.authored, seeded.target, {
    seed: 23, range: sec(1.337, 3.611),
  });
  const seedTwentyThreeKey = seedTwentyThree.cache.hits
    .find((value) => value.startsWith("checkpoint:"));
  assert(seedTwentyThreeKey);
  const changedSeed = await render(seeded.authored, seeded.target, {
    seed: 24, range: sec(1.337, 3.611),
  });
  const seedKey = changedSeed.cache.misses.find((value) => value.startsWith("checkpoint:"));
  assert(seedKey);
  assert.notEqual(seedKey, seedTwentyThreeKey);
  assert.notEqual(changedSeed.nativePcmHash, seedTwentyThree.nativePcmHash);

  const oversized = makeProject({
    ...baselineOptions, alias: "oversized", predelay: 8_000, maxTail: ms(100),
  });
  const oversizedResult = await render(oversized.authored, oversized.target, {
    sampleRate: 96_000, seed: 23, range: sec(1.337, 1.5),
  });
  assert(![...oversizedResult.cache.hits, ...oversizedResult.cache.misses]
    .some((key) => key.startsWith("checkpoint:")),
  "oversized state must use exact origin replay instead of failing publication");
  assert.equal(oversizedResult.temporalAccuracy.processedFrom.value, 0);

  const schemaRoot = resolve(sharedRoot, "cache/schema-2_28");
  const profile = (await readdir(schemaRoot)).find((name) => name.startsWith("profile-"));
  assert(profile);
  const states = resolve(schemaRoot, profile, "states");
  const digest = baselineKey.slice("checkpoint:sha256:".length);
  const checkpointObject = resolve(states, digest);
  const abandoned = resolve(states, `.${digest}.tmp-abandoned`);
  await mkdir(abandoned);
  await writeFile(resolve(abandoned, "partial"), "not published");
  const forgedState = JSON.parse(await readFile(resolve(checkpointObject, "state.json"), "utf8"));
  forgedState.state.combs[0].stages[0].dampedBits = 2_143_289_344;
  const stateBytes = Buffer.from(`${JSON.stringify(forgedState)}\n`);
  const forgedManifest = JSON.parse(await readFile(resolve(checkpointObject, "manifest.json"), "utf8"));
  forgedManifest.stateHash = `sha256:${createHash("sha256").update(stateBytes).digest("hex")}`;
  forgedManifest.stateBytes = stateBytes.length;
  await writeFile(resolve(checkpointObject, "state.json"), stateBytes);
  await writeFile(resolve(checkpointObject, "manifest.json"), `${canonicalStringify(forgedManifest)}\n`);
  const repaired = await render(baseline.authored, baseline.target, {
    seed: 23, range: sec(1.337, 3.611), encoding: "wav-pcm24",
  });
  assert(repaired.cache.misses.includes(baselineKey));
  assert(repaired.diagnostics.some((diagnostic) =>
    diagnostic.code === "CACHE_CORRUPT" && diagnostic.details?.cacheKey === baselineKey));
  assert.equal(repaired.temporalAccuracy.processedFrom.value, 0);
  assert.equal(repaired.nativePcmHash, baselinePartial.nativePcmHash);
  assert(!(await readdir(states)).includes(`.${digest}.tmp-abandoned`));
  const reused = await render(baseline.authored, baseline.target, {
    seed: 23, range: sec(1.337, 3.611), quality: "final",
  });
  assert(reused.cache.hits.includes(baselineKey));
  assert.equal(reused.nativePcmHash, baselinePartial.nativePcmHash);

  const raceRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-reverb-race-store-"));
  const raced = makeProject({ ...baselineOptions, artifactRoot: raceRoot, alias: "race" });
  const raceResults = await Promise.all([
    render(raced.authored, raced.target, { seed: 23, range: sec(1.337, 3.611) }),
    render(raced.authored, raced.target, {
      seed: 23, range: sec(1.337, 3.611), encoding: "wav-pcm24",
    }),
  ]);
  const raceKeys = raceResults.map((result) => [...result.cache.hits, ...result.cache.misses]
    .find((key) => key.startsWith("checkpoint:")));
  assert.deepEqual(raceKeys, [baselineKey, baselineKey]);
  assert.equal(raceResults.filter((result) => result.cache.misses.includes(baselineKey)).length, 1);
  assert.equal(raceResults.filter((result) => result.cache.hits.includes(baselineKey)).length, 1);
  assert.equal(raceResults[0]!.nativePcmHash, raceResults[1]!.nativePcmHash);
});

test("ordered authored effect-chain checkpoints restore every stage and cumulative tail", async () => {
  type StageKind = "delay" | "eq" | "reverb";
  const projectRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-effect-chain-checkpoint-"));
  const makeProject = (options: {
    artifactRoot: string;
    alias: string;
    kinds: readonly StageKind[];
    variant?: number | undefined;
    gain?: number | undefined;
    seededSource?: boolean | undefined;
    onBus?: boolean | undefined;
    unsupported?: boolean | undefined;
    longDelay?: boolean | undefined;
    reverbPredelay?: number | undefined;
  }) => {
    const voice = instrument((context) => (options.seededSource ? mix(
      sine(context.note),
      noise("white").randomStream("effect-chain-checkpoint-source").gain(dB(-36)),
    ) : sine(context.note)).mul(context.gate)).id(`chain-voice-${options.alias}`);
    const part = s(voice).pattern("x ~ x x").id(`chain-part-${options.alias}`);
    const song = arrange(section(`chain-section-${options.alias}`, {
      length: bars(2), layers: [part],
    })).id(`chain-song-${options.alias}`);
    const stages = options.kinds.map((kind, index) => {
      if (kind === "delay") return delayFx({
        time: ms(options.longDelay ? 1_100 : 31 + index),
        feedback: norm(0.42 + (options.variant ?? 0)),
        damping: norm(0.24), stereo: index % 2 === 0 ? "ping-pong" : "mono",
        mix: norm(0.35), maxTail: ms(200),
      }).id(`chain-delay-${options.alias}-${index}`);
      if (kind === "eq") return eq([
        { type: "highpass", frequency: hz(50 + index), q: q(0.75) },
        { type: "peak", frequency: hz(1_400), gain: dB(-2 + (options.variant ?? 0)), q: q(1.2) },
      ]).id(`chain-eq-${options.alias}-${index}`);
      return reverb({
        size: norm(0.55), decay: ms(600),
        damping: norm(0.4 + (options.variant ?? 0)),
        predelay: ms(options.reverbPredelay ?? 11),
        mix: norm(0.3), maxTail: ms(250),
      }).id(`chain-reverb-${options.alias}-${index}`);
    });
    if (options.unsupported) stages.push(distortion({
      drive: norm(0.2), kind: "soft", mix: norm(0.2),
    }).id(`chain-distortion-${options.alias}`));
    const input = bus({
      id: `chain-bus-${options.alias}`,
      input: song,
      gain: dB(options.gain ?? 0),
      chain: options.onBus ? stages : [],
    });
    const output = master({ input, chain: options.onBus ? [] : stages })
      .id(`chain-master-${options.alias}`);
    return {
      authored: project({
        arrangement: song,
        master: output,
        executionContext: { projectRoot, artifactRoot: options.artifactRoot },
      }),
      target: output.explicitId,
    };
  };

  const kinds: readonly StageKind[] = ["delay", "eq", "reverb"];
  const cases = [
    ...kinds.flatMap((first) => kinds.map((second) => [first, second] as const)),
    ["delay", "eq", "reverb"] as const,
    ["reverb", "delay", "eq"] as const,
  ];
  for (const [index, chain] of cases.entries()) {
    const artifactRoot = await mkdtemp(resolve(tmpdir(), `audiocode-e2e-chain-state-${index}-`));
    const authored = makeProject({ artifactRoot, alias: `pair-${index}`, kinds: chain });
    const sampleRate = index % 3 === 0 ? 44_100 as const
      : index % 3 === 1 ? 48_000 as const : 96_000 as const;
    const fullResult = await render(authored.authored, authored.target, {
      sampleRate, seed: index, tail: ms(700),
    });
    assert.equal(fullResult.cache.misses.filter((key) => key.startsWith("checkpoint:")).length, 3);
    const full = inspectWav(await readFile(fullResult.path));
    const start = index % 2 === 0 ? 1.137 : 2.337;
    const end = 3.611;
    const partialResult = await render(authored.authored, authored.target, {
      sampleRate, seed: index, range: sec(start, end),
    });
    const key = partialResult.cache.hits.find((value) => value.startsWith("checkpoint:"));
    assert(key, `${chain.join("->")} must restore an ordered chain checkpoint`);
    assert.equal(partialResult.temporalAccuracy.processedFrom.value, start < 2 ? 1_000 : 2_000);
    const partial = inspectWav(await readFile(partialResult.path));
    for (let channelIndex = 0; channelIndex < 2; channelIndex += 1) {
      assert.deepEqual(
        channel(partial, channelIndex),
        channel(full, channelIndex).slice(
          Math.round(start * sampleRate), Math.round(end * sampleRate),
        ),
        `${chain.join("->")} must equal uninterrupted ordered processing`,
      );
    }
  }

  const sharedRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-chain-alias-store-"));
  const baselineOptions = {
    artifactRoot: sharedRoot, alias: "baseline", kinds: ["delay", "eq", "reverb"] as const,
  };
  const baseline = makeProject(baselineOptions);
  const fullResult = await render(baseline.authored, baseline.target, { seed: 31, tail: ms(700) });
  const full = inspectWav(await readFile(fullResult.path));
  const baselinePartial = await render(baseline.authored, baseline.target, {
    seed: 31, range: sec(1.337, 3.611),
  });
  const baselineKey = baselinePartial.cache.hits.find((key) => key.startsWith("checkpoint:"));
  assert(baselineKey);
  const renamed = makeProject({ ...baselineOptions, alias: "renamed" });
  const renamedPartial = await render(renamed.authored, renamed.target, {
    seed: 31, range: sec(1.337, 3.611), encoding: "wav-pcm24",
  });
  assert(renamedPartial.cache.hits.includes(baselineKey));
  assert.equal(renamedPartial.nativePcmHash, baselinePartial.nativePcmHash);
  const targetHit = await render(baseline.authored, baseline.target, {
    seed: 31, range: sec(1.337, 3.611),
  });
  assert.equal(targetHit.cached, true);
  assert(targetHit.cache.hits.includes(baselineKey));

  const tailResult = await render(baseline.authored, baseline.target, {
    seed: 31, range: sec(3.8, 4), tail: ms(700),
  });
  assert(tailResult.cache.hits.some((key) => key.startsWith("checkpoint:")));
  const tail = inspectWav(await readFile(tailResult.path));
  assert.equal(tail.frames, 43_200);
  for (let channelIndex = 0; channelIndex < 2; channelIndex += 1) {
    assert.deepEqual(
      channel(tail, channelIndex),
      channel(full, channelIndex).slice(182_400, 225_600),
      "a restored chain request must preserve cumulative serial tails",
    );
    assert(channel(tail, channelIndex).slice(31_200).every((sample) => sample === 0),
      "each stage's cumulative hard response boundary must remain half-open");
  }

  for (const changed of [
    makeProject({ ...baselineOptions, alias: "gain", gain: -1 }),
    makeProject({ ...baselineOptions, alias: "variant", variant: 0.01 }),
    makeProject({ ...baselineOptions, alias: "order", kinds: ["reverb", "eq", "delay"] }),
  ]) {
    const result = await render(changed.authored, changed.target, {
      seed: 31, range: sec(1.337, 3.611),
    });
    const key = result.cache.misses.find((value) => value.startsWith("checkpoint:"));
    assert(key);
    assert.notEqual(key, baselineKey);
    assert.equal(result.temporalAccuracy.processedFrom.value, 0);
  }

  const seededRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-chain-seed-store-"));
  const seeded = makeProject({
    ...baselineOptions, artifactRoot: seededRoot, alias: "seeded", seededSource: true,
  });
  await render(seeded.authored, seeded.target, { seed: 31 });
  const seededBaseline = await render(seeded.authored, seeded.target, {
    seed: 31, range: sec(1.337, 3.611),
  });
  const seededKey = seededBaseline.cache.hits.find((key) => key.startsWith("checkpoint:"));
  assert(seededKey);
  const changedSeed = await render(seeded.authored, seeded.target, {
    seed: 32, range: sec(1.337, 3.611),
  });
  const changedSeedKey = changedSeed.cache.misses.find((key) => key.startsWith("checkpoint:"));
  assert(changedSeedKey);
  assert.notEqual(changedSeedKey, seededKey);
  assert.notEqual(changedSeed.nativePcmHash, seededBaseline.nativePcmHash);

  for (const ineligible of [
    makeProject({ ...baselineOptions, alias: "unsupported", unsupported: true }),
    makeProject({ ...baselineOptions, alias: "long-delay", longDelay: true }),
  ]) {
    const result = await render(ineligible.authored, ineligible.target, {
      seed: 31, range: sec(1.337, 1.5),
    });
    assert(![...result.cache.hits, ...result.cache.misses]
      .some((key) => key.startsWith("checkpoint:")));
    assert.equal(result.temporalAccuracy.processedFrom.value, 0);
  }
  const oversized = makeProject({
    artifactRoot: sharedRoot, alias: "oversized", kinds: ["reverb", "reverb"],
    reverbPredelay: 4_500,
  });
  const oversizedResult = await render(oversized.authored, oversized.target, {
    sampleRate: 96_000, seed: 31, range: sec(1.337, 1.5),
  });
  assert(![...oversizedResult.cache.hits, ...oversizedResult.cache.misses]
    .some((key) => key.startsWith("checkpoint:")),
  "aggregate oversize state must use exact origin replay");

  const schemaRoot = resolve(sharedRoot, "cache/schema-2_28");
  const profile = (await readdir(schemaRoot)).find((name) => name.startsWith("profile-"));
  assert(profile);
  const states = resolve(schemaRoot, profile, "states");
  const digest = baselineKey.slice("checkpoint:sha256:".length);
  const checkpointObject = resolve(states, digest);
  const abandoned = resolve(states, `.${digest}.tmp-abandoned`);
  await mkdir(abandoned);
  await writeFile(resolve(abandoned, "partial"), "not published");
  const forgedState = JSON.parse(await readFile(resolve(checkpointObject, "state.json"), "utf8"));
  forgedState.state.stages[1].stageIndex = 0;
  const stateBytes = Buffer.from(`${JSON.stringify(forgedState)}\n`);
  const forgedManifest = JSON.parse(await readFile(resolve(checkpointObject, "manifest.json"), "utf8"));
  forgedManifest.stateHash = `sha256:${createHash("sha256").update(stateBytes).digest("hex")}`;
  forgedManifest.stateBytes = stateBytes.length;
  await writeFile(resolve(checkpointObject, "state.json"), stateBytes);
  await writeFile(resolve(checkpointObject, "manifest.json"), `${canonicalStringify(forgedManifest)}\n`);
  const repaired = await render(baseline.authored, baseline.target, {
    seed: 31, range: sec(1.337, 3.611), encoding: "wav-pcm24",
  });
  assert(repaired.cache.misses.includes(baselineKey));
  assert(repaired.diagnostics.some((diagnostic) =>
    diagnostic.code === "CACHE_CORRUPT" && diagnostic.details?.cacheKey === baselineKey));
  assert.equal(repaired.temporalAccuracy.processedFrom.value, 0);
  assert.equal(repaired.nativePcmHash, baselinePartial.nativePcmHash);
  assert(!(await readdir(states)).includes(`.${digest}.tmp-abandoned`));
  const reused = await render(baseline.authored, baseline.target, {
    seed: 31, range: sec(1.337, 3.611), quality: "final",
  });
  assert(reused.cache.hits.includes(baselineKey));
  assert.equal(reused.nativePcmHash, baselinePartial.nativePcmHash);

  const forgedNested = JSON.parse(await readFile(resolve(checkpointObject, "state.json"), "utf8"));
  forgedNested.state.stages[1].state.bands[0].left.z1Bits = "9221120237041090560";
  const nestedBytes = Buffer.from(`${JSON.stringify(forgedNested)}\n`);
  const nestedManifest = JSON.parse(await readFile(resolve(checkpointObject, "manifest.json"), "utf8"));
  nestedManifest.stateHash = `sha256:${createHash("sha256").update(nestedBytes).digest("hex")}`;
  nestedManifest.stateBytes = nestedBytes.length;
  await writeFile(resolve(checkpointObject, "state.json"), nestedBytes);
  await writeFile(resolve(checkpointObject, "manifest.json"), `${canonicalStringify(nestedManifest)}\n`);
  const nestedRepaired = await render(baseline.authored, baseline.target, {
    seed: 31, range: sec(1.337, 3.611), quality: "final",
    encoding: "wav-pcm24",
  });
  assert(nestedRepaired.cache.misses.includes(baselineKey));
  assert(nestedRepaired.diagnostics.some((diagnostic) =>
    diagnostic.code === "CACHE_CORRUPT" && diagnostic.details?.cacheKey === baselineKey));
  assert.equal(nestedRepaired.nativePcmHash, baselinePartial.nativePcmHash);

  const raceRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-chain-race-store-"));
  const raced = makeProject({ ...baselineOptions, artifactRoot: raceRoot, alias: "race" });
  const raceResults = await Promise.all([
    render(raced.authored, raced.target, { seed: 31, range: sec(1.337, 3.611) }),
    render(raced.authored, raced.target, {
      seed: 31, range: sec(1.337, 3.611), encoding: "wav-pcm24",
    }),
  ]);
  const raceKeys = raceResults.map((result) => [...result.cache.hits, ...result.cache.misses]
    .find((key) => key.startsWith("checkpoint:")));
  assert.deepEqual(raceKeys, [baselineKey, baselineKey]);
  assert.equal(raceResults.filter((result) => result.cache.misses.includes(baselineKey)).length, 1);
  assert.equal(raceResults.filter((result) => result.cache.hits.includes(baselineKey)).length, 1);
  assert.equal(raceResults[0]!.nativePcmHash, raceResults[1]!.nativePcmHash);
});

test("authored bus-effect checkpoints are shared across bus and master targets", async () => {
  type StageKind = "delay" | "eq" | "reverb";
  const projectRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-bus-effect-checkpoint-"));
  const makeProject = (options: {
    artifactRoot: string;
    alias: string;
    kinds: readonly StageKind[];
    gain?: number | undefined;
    pan?: number | undefined;
    variant?: number | undefined;
    seededSource?: boolean | undefined;
    nested?: boolean | undefined;
    width?: boolean | undefined;
    unsupported?: boolean | undefined;
    longDelay?: boolean | undefined;
    masterEffect?: boolean | undefined;
    reverbPredelay?: number | undefined;
  }) => {
    const voice = instrument((context) => (options.seededSource ? mix(
      sine(context.note),
      noise("pink").randomStream("bus-effect-checkpoint-source").gain(dB(-36)),
    ) : sine(context.note)).mul(context.gate)).id(`bus-checkpoint-voice-${options.alias}`);
    const part = s(voice).pattern("x ~ x x").id(`bus-checkpoint-part-${options.alias}`);
    const song = arrange(section(`bus-checkpoint-section-${options.alias}`, {
      length: bars(2), layers: [part],
    })).id(`bus-checkpoint-song-${options.alias}`);
    const stages = options.kinds.map((kind, index) => {
      if (kind === "delay") return delayFx({
        time: ms(options.longDelay ? 1_100 : 29 + index),
        feedback: norm(0.4 + (options.variant ?? 0)), damping: norm(0.2),
        stereo: index % 2 === 0 ? "ping-pong" : "mono", mix: norm(0.32),
        maxTail: ms(200),
      }).id(`bus-checkpoint-delay-${options.alias}-${index}`);
      if (kind === "eq") return eq([
        { type: "highpass", frequency: hz(55 + index), q: q(0.78) },
        { type: "peak", frequency: hz(1_600), gain: dB(-1.5 + (options.variant ?? 0)), q: q(1.1) },
      ]).id(`bus-checkpoint-eq-${options.alias}-${index}`);
      return reverb({
        size: norm(0.5), decay: ms(550),
        damping: norm(0.42 + (options.variant ?? 0)),
        predelay: ms(options.reverbPredelay ?? 9), mix: norm(0.28),
        maxTail: ms(250),
      }).id(`bus-checkpoint-reverb-${options.alias}-${index}`);
    });
    if (options.unsupported) stages.push(distortion({
      drive: norm(0.2), kind: "tube", mix: norm(0.2),
    }).id(`bus-checkpoint-distortion-${options.alias}`));
    const input = options.nested
      ? bus({ id: `bus-checkpoint-child-${options.alias}`, input: song })
      : song;
    let routed = bus({
      id: `bus-checkpoint-main-${options.alias}`,
      input,
      gain: dB(options.gain ?? -2),
      pan: bipolar(options.pan ?? 0.2),
      chain: stages,
    });
    if (options.width) routed = routed.width(norm(0.8));
    const downstream = eq([{ type: "lowpass", frequency: hz(12_000), q: q(0.8) }])
      .id(`bus-checkpoint-master-eq-${options.alias}`);
    const output = master({ input: routed, chain: options.masterEffect ? [downstream] : [] })
      .id(`bus-checkpoint-master-${options.alias}`);
    return {
      authored: project({
        arrangement: song,
        master: output,
        executionContext: { projectRoot, artifactRoot: options.artifactRoot },
      }),
      busTarget: routed.explicitId,
      masterTarget: output.explicitId,
    };
  };

  const cases: readonly (readonly StageKind[])[] = [
    ["delay"], ["eq"], ["reverb"],
    ["delay", "eq", "reverb"], ["reverb", "delay", "eq"],
  ];
  for (const [index, chain] of cases.entries()) {
    const artifactRoot = await mkdtemp(resolve(tmpdir(), `audiocode-e2e-bus-state-${index}-`));
    const authored = makeProject({ artifactRoot, alias: `case-${index}`, kinds: chain });
    const sampleRate = index % 3 === 0 ? 44_100 as const
      : index % 3 === 1 ? 48_000 as const : 96_000 as const;
    const fullResult = await render(authored.authored, authored.masterTarget, {
      sampleRate, seed: index, tail: ms(600),
    });
    assert.equal(fullResult.cache.misses.filter((key) => key.startsWith("checkpoint:")).length, 3);
    const full = inspectWav(await readFile(fullResult.path));
    const start = index % 2 === 0 ? 1.137 : 2.337;
    const end = 3.611;
    const busPartial = await render(authored.authored, authored.busTarget, {
      sampleRate, seed: index, range: sec(start, end),
    });
    const key = busPartial.cache.hits.find((value) => value.startsWith("checkpoint:"));
    assert(key, `${chain.join("->")} bus target must restore state`);
    const masterPartial = await render(authored.authored, authored.masterTarget, {
      sampleRate, seed: index, range: sec(start, end), encoding: "wav-pcm24",
    });
    assert(masterPartial.cache.hits.includes(key));
    assert.equal(masterPartial.temporalAccuracy.processedFrom.value, start < 2 ? 1_000 : 2_000);
    assert.notEqual(masterPartial.renderHash, busPartial.renderHash);
    assert.equal(masterPartial.nativePcmHash, busPartial.nativePcmHash);
    const partial = inspectWav(await readFile(busPartial.path));
    for (let channelIndex = 0; channelIndex < 2; channelIndex += 1) {
      assert.deepEqual(
        channel(partial, channelIndex),
        channel(full, channelIndex).slice(
          Math.round(start * sampleRate), Math.round(end * sampleRate),
        ),
        `${chain.join("->")} bus target must equal uninterrupted post-fader PCM`,
      );
    }
  }

  const sharedRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-bus-alias-store-"));
  const baselineOptions = {
    artifactRoot: sharedRoot, alias: "baseline", kinds: ["delay", "eq", "reverb"] as const,
  };
  const baseline = makeProject(baselineOptions);
  const baselineFullResult = await render(baseline.authored, baseline.masterTarget, {
    seed: 41, tail: ms(600),
  });
  const baselineFull = inspectWav(await readFile(baselineFullResult.path));
  const baselinePartial = await render(baseline.authored, baseline.busTarget, {
    seed: 41, range: sec(1.337, 3.611),
  });
  const baselineKey = baselinePartial.cache.hits.find((key) => key.startsWith("checkpoint:"));
  assert(baselineKey);
  const renamed = makeProject({ ...baselineOptions, alias: "renamed" });
  const renamedPartial = await render(renamed.authored, renamed.masterTarget, {
    seed: 41, range: sec(1.337, 3.611), encoding: "wav-pcm24",
  });
  assert(renamedPartial.cache.hits.includes(baselineKey));
  assert.equal(renamedPartial.nativePcmHash, baselinePartial.nativePcmHash);

  const changedFader = makeProject({
    ...baselineOptions, alias: "fader", gain: -5, pan: -0.3,
  });
  const changedFullResult = await render(changedFader.authored, changedFader.masterTarget, {
    seed: 41, tail: ms(600),
  });
  const changedFull = inspectWav(await readFile(changedFullResult.path));
  const changedPartial = await render(changedFader.authored, changedFader.busTarget, {
    seed: 41, range: sec(1.337, 3.611),
  });
  assert(changedPartial.cache.hits.includes(baselineKey),
    "post-chain bus gain and pan must not invalidate reusable processor state");
  assert.notEqual(changedPartial.nativePcmHash, baselinePartial.nativePcmHash);
  const changedWav = inspectWav(await readFile(changedPartial.path));
  for (let channelIndex = 0; channelIndex < 2; channelIndex += 1) {
    assert.deepEqual(
      channel(changedWav, channelIndex),
      channel(changedFull, channelIndex).slice(64_176, 173_328),
    );
  }

  const tailResult = await render(baseline.authored, baseline.masterTarget, {
    seed: 41, range: sec(3.8, 4), tail: ms(600),
  });
  assert(tailResult.cache.hits.some((key) => key.startsWith("checkpoint:")));
  const tail = inspectWav(await readFile(tailResult.path));
  assert.equal(tail.frames, 38_400);
  for (let channelIndex = 0; channelIndex < 2; channelIndex += 1) {
    assert.deepEqual(
      channel(tail, channelIndex),
      channel(baselineFull, channelIndex).slice(182_400, 220_800),
    );
    assert(channel(tail, channelIndex).slice(31_200).every((sample) => sample === 0));
  }

  for (const changed of [
    makeProject({ ...baselineOptions, alias: "variant", variant: 0.01 }),
    makeProject({ ...baselineOptions, alias: "order", kinds: ["reverb", "eq", "delay"] }),
  ]) {
    const result = await render(changed.authored, changed.masterTarget, {
      seed: 41, range: sec(1.337, 3.611),
    });
    const key = result.cache.misses.find((value) => value.startsWith("checkpoint:"));
    assert(key);
    assert.notEqual(key, baselineKey);
    assert.equal(result.temporalAccuracy.processedFrom.value, 0);
  }

  const seededRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-bus-seed-store-"));
  const seeded = makeProject({
    ...baselineOptions, artifactRoot: seededRoot, alias: "seeded", seededSource: true,
  });
  await render(seeded.authored, seeded.masterTarget, { seed: 41 });
  const seededBaseline = await render(seeded.authored, seeded.busTarget, {
    seed: 41, range: sec(1.337, 3.611),
  });
  const seededKey = seededBaseline.cache.hits.find((key) => key.startsWith("checkpoint:"));
  assert(seededKey);
  const changedSeed = await render(seeded.authored, seeded.masterTarget, {
    seed: 42, range: sec(1.337, 3.611),
  });
  const changedSeedKey = changedSeed.cache.misses.find((key) => key.startsWith("checkpoint:"));
  assert(changedSeedKey);
  assert.notEqual(changedSeedKey, seededKey);
  assert.notEqual(changedSeed.nativePcmHash, seededBaseline.nativePcmHash);

  for (const ineligible of [
    makeProject({ ...baselineOptions, alias: "width", width: true }),
    makeProject({ ...baselineOptions, alias: "unsupported", unsupported: true }),
    makeProject({ ...baselineOptions, alias: "long-delay", longDelay: true }),
    makeProject({ ...baselineOptions, alias: "master-effect", masterEffect: true }),
  ]) {
    const result = await render(ineligible.authored, ineligible.masterTarget, {
      seed: 41, range: sec(1.337, 1.5),
    });
    assert(![...result.cache.hits, ...result.cache.misses]
      .some((key) => key.startsWith("checkpoint:")));
    assert.equal(result.temporalAccuracy.processedFrom.value, 0);
  }
  const oversized = makeProject({
    artifactRoot: sharedRoot, alias: "oversized", kinds: ["reverb", "reverb"],
    reverbPredelay: 4_500,
  });
  const oversizedResult = await render(oversized.authored, oversized.masterTarget, {
    sampleRate: 96_000, seed: 41, range: sec(1.337, 1.5),
  });
  assert(![...oversizedResult.cache.hits, ...oversizedResult.cache.misses]
    .some((key) => key.startsWith("checkpoint:")));

  const schemaRoot = resolve(sharedRoot, "cache/schema-2_28");
  const profile = (await readdir(schemaRoot)).find((name) => name.startsWith("profile-"));
  assert(profile);
  const states = resolve(schemaRoot, profile, "states");
  const digest = baselineKey.slice("checkpoint:sha256:".length);
  const checkpointObject = resolve(states, digest);
  const abandoned = resolve(states, `.${digest}.tmp-abandoned`);
  await mkdir(abandoned);
  await writeFile(resolve(abandoned, "partial"), "not published");
  const forgedState = JSON.parse(await readFile(resolve(checkpointObject, "state.json"), "utf8"));
  forgedState.state.stages[0].processorKind = "eq-effect";
  const stateBytes = Buffer.from(`${JSON.stringify(forgedState)}\n`);
  const forgedManifest = JSON.parse(await readFile(resolve(checkpointObject, "manifest.json"), "utf8"));
  forgedManifest.stateHash = `sha256:${createHash("sha256").update(stateBytes).digest("hex")}`;
  forgedManifest.stateBytes = stateBytes.length;
  await writeFile(resolve(checkpointObject, "state.json"), stateBytes);
  await writeFile(resolve(checkpointObject, "manifest.json"), `${canonicalStringify(forgedManifest)}\n`);
  const repaired = await render(baseline.authored, baseline.masterTarget, {
    seed: 41, range: sec(1.337, 3.611), encoding: "wav-pcm24",
  });
  assert(repaired.cache.misses.includes(baselineKey));
  assert(repaired.diagnostics.some((diagnostic) =>
    diagnostic.code === "CACHE_CORRUPT" && diagnostic.details?.cacheKey === baselineKey));
  assert.equal(repaired.temporalAccuracy.processedFrom.value, 0);
  assert.equal(repaired.nativePcmHash, baselinePartial.nativePcmHash);
  assert(!(await readdir(states)).includes(`.${digest}.tmp-abandoned`));
  const reused = await render(baseline.authored, baseline.busTarget, {
    seed: 41, range: sec(1.337, 3.611), quality: "final",
  });
  assert(reused.cache.hits.includes(baselineKey));
  assert.equal(reused.nativePcmHash, baselinePartial.nativePcmHash);

  const raceRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-bus-race-store-"));
  const raced = makeProject({ ...baselineOptions, artifactRoot: raceRoot, alias: "race" });
  const raceResults = await Promise.all([
    render(raced.authored, raced.busTarget, { seed: 41, range: sec(1.337, 3.611) }),
    render(raced.authored, raced.masterTarget, {
      seed: 41, range: sec(1.337, 3.611), encoding: "wav-pcm24",
    }),
  ]);
  const raceKeys = raceResults.map((result) => [...result.cache.hits, ...result.cache.misses]
    .find((key) => key.startsWith("checkpoint:")));
  assert.deepEqual(raceKeys, [baselineKey, baselineKey]);
  assert.equal(raceResults.filter((result) => result.cache.misses.includes(baselineKey)).length, 1);
  assert.equal(raceResults.filter((result) => result.cache.hits.includes(baselineKey)).length, 1);
  assert.equal(raceResults[0]!.nativePcmHash, raceResults[1]!.nativePcmHash);
});

test("nested serial bus checkpoints preserve intermediate faders and target boundaries", async () => {
  type StageKind = "delay" | "eq" | "reverb";
  const projectRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-serial-bus-checkpoint-"));
  const makeProject = (options: {
    artifactRoot: string;
    alias: string;
    childKinds: readonly StageKind[];
    rootKinds: readonly StageKind[];
    childGain?: number | undefined;
    childPan?: number | undefined;
    rootGain?: number | undefined;
    rootPan?: number | undefined;
    variant?: number | undefined;
    seededSource?: boolean | undefined;
    rootWidth?: boolean | undefined;
    unsupported?: boolean | undefined;
    longDelay?: boolean | undefined;
    masterEffect?: boolean | undefined;
    deeper?: boolean | undefined;
    sendBranch?: boolean | undefined;
  }) => {
    const voice = instrument((context) => (options.seededSource ? mix(
      sine(context.note),
      noise("brown").randomStream("serial-bus-checkpoint-source").gain(dB(-36)),
    ) : sine(context.note)).mul(context.gate)).id(`serial-bus-voice-${options.alias}`);
    const part = s(voice).pattern("x ~ x x").id(`serial-bus-part-${options.alias}`);
    const song = arrange(section(`serial-bus-section-${options.alias}`, {
      length: bars(2), layers: [part],
    })).id(`serial-bus-song-${options.alias}`);
    let effectIndex = 0;
    const stages = (kinds: readonly StageKind[], boundary: string) => kinds.map((kind) => {
      const index = effectIndex++;
      if (kind === "delay") return delayFx({
        time: ms(options.longDelay ? 1_100 : 27 + index),
        feedback: norm(0.38 + (options.variant ?? 0)), damping: norm(0.22),
        stereo: index % 2 === 0 ? "ping-pong" : "mono", mix: norm(0.31),
        maxTail: ms(200),
      }).id(`serial-bus-delay-${boundary}-${options.alias}-${index}`);
      if (kind === "eq") return eq([
        { type: "highpass", frequency: hz(48 + index), q: q(0.76) },
        { type: "peak", frequency: hz(1_450), gain: dB(-1.25 + (options.variant ?? 0)), q: q(1.15) },
      ]).id(`serial-bus-eq-${boundary}-${options.alias}-${index}`);
      return reverb({
        size: norm(0.48), decay: ms(520), damping: norm(0.4 + (options.variant ?? 0)),
        predelay: ms(8 + index), mix: norm(0.27), maxTail: ms(250),
      }).id(`serial-bus-reverb-${boundary}-${options.alias}-${index}`);
    });
    const childChain = stages(options.childKinds, "child");
    const rootChain = stages(options.rootKinds, "root");
    if (options.unsupported) rootChain.push(distortion({
      drive: norm(0.25), kind: "tape", mix: norm(0.2),
    }).id(`serial-bus-distortion-${options.alias}`));
    const arrangementInput = options.deeper
      ? bus({ id: `serial-bus-grandchild-${options.alias}`, input: song })
      : song;
    const child = bus({
      id: `serial-bus-child-${options.alias}`, input: arrangementInput,
      chain: childChain, gain: dB(options.childGain ?? -1.5),
      pan: bipolar(options.childPan ?? -0.15),
    });
    const wet = send({
      id: `serial-bus-send-${options.alias}`,
      source: child,
      level: dB(-12),
      preFader: false,
      chain: [],
    });
    const rootInput = options.sendBranch ? [child, wet] : child;
    let root = bus({
      id: `serial-bus-root-${options.alias}`, input: rootInput,
      chain: rootChain, gain: dB(options.rootGain ?? -2.5),
      pan: bipolar(options.rootPan ?? 0.25),
    });
    if (options.rootWidth) root = root.width(norm(0.75));
    const masterTone = eq([{ type: "lowpass", frequency: hz(13_000), q: q(0.8) }])
      .id(`serial-bus-master-eq-${options.alias}`);
    const output = master({ input: root, chain: options.masterEffect ? [masterTone] : [] })
      .id(`serial-bus-master-${options.alias}`);
    return {
      authored: project({
        arrangement: song,
        master: output,
        executionContext: { projectRoot, artifactRoot: options.artifactRoot },
      }),
      childTarget: child.explicitId,
      rootTarget: root.explicitId,
      masterTarget: output.explicitId,
    };
  };

  const cases = [
    { childKinds: ["delay"] as const, rootKinds: ["reverb"] as const, sampleRate: 48_000 as const },
    { childKinds: ["eq"] as const, rootKinds: ["delay", "eq"] as const, sampleRate: 44_100 as const },
    { childKinds: ["reverb", "eq"] as const, rootKinds: ["delay"] as const, sampleRate: 96_000 as const },
    { childKinds: ["delay"] as const, rootKinds: [] as const, sampleRate: 48_000 as const },
    { childKinds: [] as const, rootKinds: ["reverb"] as const, sampleRate: 48_000 as const },
  ];
  for (const [index, entry] of cases.entries()) {
    const artifactRoot = await mkdtemp(resolve(tmpdir(), `audiocode-e2e-serial-state-${index}-`));
    const authored = makeProject({ ...entry, artifactRoot, alias: `case-${index}` });
    const fullResult = await render(authored.authored, authored.masterTarget, {
      sampleRate: entry.sampleRate, seed: index, tail: ms(600),
    });
    assert.equal(fullResult.cache.misses.filter((key) => key.startsWith("checkpoint:")).length, 3);
    const full = inspectWav(await readFile(fullResult.path));
    const start = index === 2 ? 2.337 : 1.337;
    const end = 3.611;
    const rootPartial = await render(authored.authored, authored.rootTarget, {
      sampleRate: entry.sampleRate, seed: index, range: sec(start, end),
    });
    const rootKey = rootPartial.cache.hits.find((key) => key.startsWith("checkpoint:"));
    assert(rootKey);
    const masterPartial = await render(authored.authored, authored.masterTarget, {
      sampleRate: entry.sampleRate, seed: index, range: sec(start, end),
      encoding: "wav-pcm24",
    });
    assert(masterPartial.cache.hits.includes(rootKey));
    assert.equal(masterPartial.nativePcmHash, rootPartial.nativePcmHash);
    assert.notEqual(masterPartial.renderHash, rootPartial.renderHash);
    const partial = inspectWav(await readFile(rootPartial.path));
    for (let channelIndex = 0; channelIndex < 2; channelIndex += 1) {
      assert.deepEqual(
        channel(partial, channelIndex),
        channel(full, channelIndex).slice(
          Math.round(start * entry.sampleRate), Math.round(end * entry.sampleRate),
        ),
      );
    }

    const childFull = await render(authored.authored, authored.childTarget, {
      sampleRate: entry.sampleRate, seed: index, tail: ms(600),
    });
    const childPartial = await render(authored.authored, authored.childTarget, {
      sampleRate: entry.sampleRate, seed: index, range: sec(start, end),
    });
    const childKey = childPartial.cache.hits.find((key) => key.startsWith("checkpoint:"));
    if (entry.childKinds.length > 0) {
      assert(childKey);
      assert.notEqual(childKey, rootKey);
      assert.equal(childFull.cache.misses.filter((key) => key.startsWith("checkpoint:")).length, 3);
    } else {
      assert.equal(childKey, undefined);
      assert(!childFull.cache.misses.some((key) => key.startsWith("checkpoint:")));
    }
    assert.notEqual(childPartial.nativePcmHash, rootPartial.nativePcmHash);
  }

  const sharedRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-serial-alias-store-"));
  const baselineOptions = {
    artifactRoot: sharedRoot, alias: "baseline",
    childKinds: ["delay"] as const, rootKinds: ["eq", "reverb"] as const,
  };
  const baseline = makeProject(baselineOptions);
  const baselineFullResult = await render(baseline.authored, baseline.masterTarget, {
    seed: 47, tail: ms(600),
  });
  const baselineFull = inspectWav(await readFile(baselineFullResult.path));
  const baselineRoot = await render(baseline.authored, baseline.rootTarget, {
    seed: 47, range: sec(1.337, 3.611),
  });
  const rootKey = baselineRoot.cache.hits.find((key) => key.startsWith("checkpoint:"));
  assert(rootKey);
  await render(baseline.authored, baseline.childTarget, { seed: 47 });
  const baselineChild = await render(baseline.authored, baseline.childTarget, {
    seed: 47, range: sec(1.337, 3.611),
  });
  const childKey = baselineChild.cache.hits.find((key) => key.startsWith("checkpoint:"));
  assert(childKey);

  const renamed = makeProject({ ...baselineOptions, alias: "renamed" });
  const renamedRoot = await render(renamed.authored, renamed.masterTarget, {
    seed: 47, range: sec(1.337, 3.611), encoding: "wav-pcm24",
  });
  assert(renamedRoot.cache.hits.includes(rootKey));
  assert.equal(renamedRoot.nativePcmHash, baselineRoot.nativePcmHash);

  const changedRootFader = makeProject({
    ...baselineOptions, alias: "root-fader", rootGain: -5, rootPan: -0.35,
  });
  const changedRootFullResult = await render(changedRootFader.authored, changedRootFader.masterTarget, {
    seed: 47, tail: ms(600),
  });
  const changedRootFull = inspectWav(await readFile(changedRootFullResult.path));
  const changedRootPartial = await render(changedRootFader.authored, changedRootFader.rootTarget, {
    seed: 47, range: sec(1.337, 3.611),
  });
  assert(changedRootPartial.cache.hits.includes(rootKey));
  assert.notEqual(changedRootPartial.nativePcmHash, baselineRoot.nativePcmHash);
  const changedRootWav = inspectWav(await readFile(changedRootPartial.path));
  for (let channelIndex = 0; channelIndex < 2; channelIndex += 1) {
    assert.deepEqual(
      channel(changedRootWav, channelIndex),
      channel(changedRootFull, channelIndex).slice(64_176, 173_328),
    );
  }

  const changedChildFader = makeProject({
    ...baselineOptions, alias: "child-fader", childGain: -4, childPan: 0.3,
  });
  const childFaderRoot = await render(changedChildFader.authored, changedChildFader.masterTarget, {
    seed: 47, range: sec(1.337, 3.611),
  });
  const childFaderRootKey = childFaderRoot.cache.misses.find((key) => key.startsWith("checkpoint:"));
  assert(childFaderRootKey);
  assert.notEqual(childFaderRootKey, rootKey);
  const childFaderChild = await render(changedChildFader.authored, changedChildFader.childTarget, {
    seed: 47, range: sec(1.337, 3.611),
  });
  assert(childFaderChild.cache.hits.includes(childKey),
    "a child bus's own post-chain fader must not invalidate its processor state");

  const changedRootEffect = makeProject({ ...baselineOptions, alias: "root-effect", variant: 0.01 });
  const changedRootEffectResult = await render(changedRootEffect.authored, changedRootEffect.masterTarget, {
    seed: 47, range: sec(1.337, 3.611),
  });
  const changedRootEffectKey = changedRootEffectResult.cache.misses
    .find((key) => key.startsWith("checkpoint:"));
  assert(changedRootEffectKey);
  assert.notEqual(changedRootEffectKey, rootKey);

  const tailResult = await render(baseline.authored, baseline.masterTarget, {
    seed: 47, range: sec(3.8, 4), tail: ms(600),
  });
  assert(tailResult.cache.hits.some((key) => key.startsWith("checkpoint:")));
  const tail = inspectWav(await readFile(tailResult.path));
  for (let channelIndex = 0; channelIndex < 2; channelIndex += 1) {
    assert.deepEqual(
      channel(tail, channelIndex),
      channel(baselineFull, channelIndex).slice(182_400, 220_800),
    );
    assert(channel(tail, channelIndex).slice(31_200).every((sample) => sample === 0));
  }

  const seededRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-serial-seed-store-"));
  const seeded = makeProject({
    ...baselineOptions, artifactRoot: seededRoot, alias: "seeded", seededSource: true,
  });
  await render(seeded.authored, seeded.masterTarget, { seed: 47 });
  const seededPartial = await render(seeded.authored, seeded.rootTarget, {
    seed: 47, range: sec(1.337, 3.611),
  });
  const seededKey = seededPartial.cache.hits.find((key) => key.startsWith("checkpoint:"));
  assert(seededKey);
  const changedSeed = await render(seeded.authored, seeded.masterTarget, {
    seed: 48, range: sec(1.337, 3.611),
  });
  const changedSeedKey = changedSeed.cache.misses.find((key) => key.startsWith("checkpoint:"));
  assert(changedSeedKey);
  assert.notEqual(changedSeedKey, seededKey);

  for (const ineligible of [
    makeProject({ ...baselineOptions, alias: "width", rootWidth: true }),
    makeProject({ ...baselineOptions, alias: "unsupported", unsupported: true }),
    makeProject({ ...baselineOptions, alias: "long-delay", longDelay: true }),
    makeProject({ ...baselineOptions, alias: "master-effect", masterEffect: true }),
    makeProject({ ...baselineOptions, alias: "deeper", deeper: true }),
    makeProject({ ...baselineOptions, alias: "send", sendBranch: true }),
  ]) {
    const result = await render(ineligible.authored, ineligible.masterTarget, {
      seed: 47, range: sec(1.337, 1.5),
    });
    assert(![...result.cache.hits, ...result.cache.misses]
      .some((key) => key.startsWith("checkpoint:")));
    assert.equal(result.temporalAccuracy.processedFrom.value, 0);
  }

  const schemaRoot = resolve(sharedRoot, "cache/schema-2_28");
  const profile = (await readdir(schemaRoot)).find((name) => name.startsWith("profile-"));
  assert(profile);
  const states = resolve(schemaRoot, profile, "states");
  const digest = rootKey.slice("checkpoint:sha256:".length);
  const checkpointObject = resolve(states, digest);
  const abandoned = resolve(states, `.${digest}.tmp-abandoned`);
  await mkdir(abandoned);
  await writeFile(resolve(abandoned, "partial"), "not published");
  const forgedState = JSON.parse(await readFile(resolve(checkpointObject, "state.json"), "utf8"));
  forgedState.state.effects[0].operationIndex = 99;
  const stateBytes = Buffer.from(`${JSON.stringify(forgedState)}\n`);
  const forgedManifest = JSON.parse(await readFile(resolve(checkpointObject, "manifest.json"), "utf8"));
  forgedManifest.stateHash = `sha256:${createHash("sha256").update(stateBytes).digest("hex")}`;
  forgedManifest.stateBytes = stateBytes.length;
  await writeFile(resolve(checkpointObject, "state.json"), stateBytes);
  await writeFile(resolve(checkpointObject, "manifest.json"), `${canonicalStringify(forgedManifest)}\n`);
  const repaired = await render(baseline.authored, baseline.masterTarget, {
    seed: 47, range: sec(1.337, 3.611), encoding: "wav-pcm24",
  });
  assert(repaired.cache.misses.includes(rootKey));
  assert(repaired.diagnostics.some((diagnostic) =>
    diagnostic.code === "CACHE_CORRUPT" && diagnostic.details?.cacheKey === rootKey));
  assert.equal(repaired.temporalAccuracy.processedFrom.value, 0);
  assert.equal(repaired.nativePcmHash, baselineRoot.nativePcmHash);
  assert(!(await readdir(states)).includes(`.${digest}.tmp-abandoned`));
  const reused = await render(baseline.authored, baseline.rootTarget, {
    seed: 47, range: sec(1.337, 3.611), quality: "final",
  });
  assert(reused.cache.hits.includes(rootKey));
  assert.equal(reused.nativePcmHash, baselineRoot.nativePcmHash);

  const raceRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-serial-race-store-"));
  const raced = makeProject({ ...baselineOptions, artifactRoot: raceRoot, alias: "race" });
  const raceResults = await Promise.all([
    render(raced.authored, raced.rootTarget, { seed: 47, range: sec(1.337, 3.611) }),
    render(raced.authored, raced.masterTarget, {
      seed: 47, range: sec(1.337, 3.611), encoding: "wav-pcm24",
    }),
  ]);
  const raceKeys = raceResults.map((result) => [...result.cache.hits, ...result.cache.misses]
    .find((key) => key.startsWith("checkpoint:")));
  assert.deepEqual(raceKeys, [rootKey, rootKey]);
  assert.equal(raceResults.filter((result) => result.cache.misses.includes(rootKey)).length, 1);
  assert.equal(raceResults.filter((result) => result.cache.hits.includes(rootKey)).length, 1);
  assert.equal(raceResults[0]!.nativePcmHash, raceResults[1]!.nativePcmHash);
});

test("parallel bus-DAG checkpoints restore independent branches before exact summation", async () => {
  type StageKind = "delay" | "eq" | "reverb";
  const projectRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-parallel-checkpoint-"));
  const makeProject = (options: {
    artifactRoot: string;
    alias: string;
    firstKinds: readonly StageKind[];
    secondKinds: readonly StageKind[];
    firstGain?: number | undefined;
    firstPan?: number | undefined;
    rootGain?: number | undefined;
    rootPan?: number | undefined;
    changedBranch?: 0 | 1 | undefined;
    seededSource?: boolean | undefined;
    reverse?: boolean | undefined;
    rootEffect?: boolean | undefined;
    masterEffect?: boolean | undefined;
    rootWidth?: boolean | undefined;
    unsupported?: boolean | undefined;
    longDelay?: boolean | undefined;
    sendBranch?: boolean | undefined;
    deeper?: boolean | undefined;
    threeBranches?: boolean | undefined;
    reverbPredelay?: number | undefined;
  }) => {
    const firstVoice = instrument((context) => (options.seededSource ? mix(
      sine(context.note),
      noise("pink").randomStream("parallel-checkpoint-source").gain(dB(-36)),
    ) : sine(context.note)).mul(context.gate)).id(`parallel-first-voice-${options.alias}`);
    const secondVoice = instrument((context) => saw(context.note).gain(dB(-9)).mul(context.gate))
      .id(`parallel-second-voice-${options.alias}`);
    const thirdVoice = instrument((context) => sine(context.note).gain(dB(-12)).mul(context.gate))
      .id(`parallel-third-voice-${options.alias}`);
    const first = s(firstVoice).pattern("x ~ x x").id(`parallel-first-${options.alias}`);
    const second = s(secondVoice).pattern("~ x ~ x").id(`parallel-second-${options.alias}`);
    const third = s(thirdVoice).pattern("~ ~ x ~").id(`parallel-third-${options.alias}`);
    const song = arrange(section(`parallel-section-${options.alias}`, {
      length: bars(2), layers: options.threeBranches ? [first, second, third] : [first, second],
    })).id(`parallel-song-${options.alias}`);
    const stages = (kinds: readonly StageKind[], branch: 0 | 1) => kinds.map((kind, index) => {
      const variant = options.changedBranch === branch ? 0.01 : 0;
      if (kind === "delay") return delayFx({
        time: ms(options.longDelay ? 1_100 : 25 + branch * 7 + index),
        feedback: norm(0.39 + variant), damping: norm(0.2),
        stereo: branch === 0 ? "ping-pong" : "mono", mix: norm(0.3),
        maxTail: ms(branch === 0 ? 200 : 150),
      }).id(`parallel-delay-${branch}-${options.alias}-${index}`);
      if (kind === "eq") return eq([
        { type: "highpass", frequency: hz(50 + branch * 20), q: q(0.78) },
        { type: "peak", frequency: hz(1_300 + branch * 400), gain: dB(-1.5 + variant), q: q(1.1) },
      ]).id(`parallel-eq-${branch}-${options.alias}-${index}`);
      return reverb({
        size: norm(0.5), decay: ms(540), damping: norm(0.4 + variant),
        predelay: ms(options.reverbPredelay ?? 9 + branch), mix: norm(0.28),
        maxTail: ms(250),
      }).id(`parallel-reverb-${branch}-${options.alias}-${index}`);
    });
    const firstChain = stages(options.firstKinds, 0);
    const secondChain = stages(options.secondKinds, 1);
    if (options.unsupported) firstChain.push(distortion({
      drive: norm(0.2), kind: "tube", mix: norm(0.2),
    }).id(`parallel-distortion-${options.alias}`));
    const firstInput = options.deeper
      ? bus({ id: `parallel-inner-${options.alias}`, input: first })
      : first;
    const firstBus = bus({
      id: `parallel-first-bus-${options.alias}`, input: firstInput,
      chain: firstChain, gain: dB(options.firstGain ?? -1),
      pan: bipolar(options.firstPan ?? -0.3),
    });
    const secondBus = bus({
      id: `parallel-second-bus-${options.alias}`, input: second,
      chain: secondChain, gain: dB(-2), pan: bipolar(0.35),
    });
    const thirdBus = bus({ id: `parallel-third-bus-${options.alias}`, input: third });
    const ordered = options.reverse ? [secondBus, firstBus] : [firstBus, secondBus];
    const wet = send({
      id: `parallel-send-${options.alias}`, source: firstBus, level: dB(-12),
      preFader: false, chain: [],
    });
    const rootInputs = options.threeBranches
      ? [...ordered, thirdBus]
      : options.sendBranch ? [...ordered, wet] : ordered;
    const rootTone = eq([{ type: "lowpass", frequency: hz(14_000), q: q(0.8) }])
      .id(`parallel-root-eq-${options.alias}`);
    let root = bus({
      id: `parallel-root-${options.alias}`, input: rootInputs,
      chain: options.rootEffect ? [rootTone] : [],
      gain: dB(options.rootGain ?? -1.5), pan: bipolar(options.rootPan ?? 0.1),
    });
    if (options.rootWidth) root = root.width(norm(0.8));
    const masterTone = eq([{ type: "highpass", frequency: hz(30), q: q(0.7) }])
      .id(`parallel-master-eq-${options.alias}`);
    const output = master({ input: root, chain: options.masterEffect ? [masterTone] : [] })
      .id(`parallel-master-${options.alias}`);
    return {
      authored: project({
        arrangement: song,
        master: output,
        executionContext: { projectRoot, artifactRoot: options.artifactRoot },
      }),
      firstTarget: firstBus.explicitId,
      secondTarget: secondBus.explicitId,
      rootTarget: root.explicitId,
      masterTarget: output.explicitId,
    };
  };

  const cases = [
    { firstKinds: ["delay"] as const, secondKinds: ["reverb"] as const, sampleRate: 48_000 as const },
    { firstKinds: ["eq", "delay"] as const, secondKinds: ["eq"] as const, sampleRate: 44_100 as const },
    { firstKinds: ["reverb"] as const, secondKinds: ["delay", "eq"] as const, sampleRate: 96_000 as const },
    { firstKinds: ["delay"] as const, secondKinds: [] as const, sampleRate: 48_000 as const },
  ];
  for (const [index, entry] of cases.entries()) {
    const artifactRoot = await mkdtemp(resolve(tmpdir(), `audiocode-e2e-parallel-state-${index}-`));
    const authored = makeProject({ ...entry, artifactRoot, alias: `case-${index}` });
    const fullResult = await render(authored.authored, authored.masterTarget, {
      sampleRate: entry.sampleRate, seed: index, tail: ms(600),
    });
    assert.equal(fullResult.cache.misses.filter((key) => key.startsWith("checkpoint:")).length, 3);
    const full = inspectWav(await readFile(fullResult.path));
    const start = index === 2 ? 2.337 : 1.337;
    const end = 3.611;
    const rootPartial = await render(authored.authored, authored.rootTarget, {
      sampleRate: entry.sampleRate, seed: index, range: sec(start, end),
    });
    const rootKey = rootPartial.cache.hits.find((key) => key.startsWith("checkpoint:"));
    assert(rootKey);
    const masterPartial = await render(authored.authored, authored.masterTarget, {
      sampleRate: entry.sampleRate, seed: index, range: sec(start, end),
      encoding: "wav-pcm24",
    });
    assert(masterPartial.cache.hits.includes(rootKey));
    assert.equal(masterPartial.nativePcmHash, rootPartial.nativePcmHash);
    assert.notEqual(masterPartial.renderHash, rootPartial.renderHash);
    const partial = inspectWav(await readFile(rootPartial.path));
    for (let channelIndex = 0; channelIndex < 2; channelIndex += 1) {
      assert.deepEqual(
        channel(partial, channelIndex),
        channel(full, channelIndex).slice(
          Math.round(start * entry.sampleRate), Math.round(end * entry.sampleRate),
        ),
      );
    }

    await render(authored.authored, authored.firstTarget, {
      sampleRate: entry.sampleRate, seed: index,
    });
    const firstPartial = await render(authored.authored, authored.firstTarget, {
      sampleRate: entry.sampleRate, seed: index, range: sec(start, end),
    });
    assert(firstPartial.cache.hits.some((key) => key.startsWith("checkpoint:")));
    assert.notEqual(firstPartial.nativePcmHash, rootPartial.nativePcmHash);
    if (entry.secondKinds.length === 0) {
      const secondPartial = await render(authored.authored, authored.secondTarget, {
        sampleRate: entry.sampleRate, seed: index, range: sec(start, end),
      });
      assert(![...secondPartial.cache.hits, ...secondPartial.cache.misses]
        .some((key) => key.startsWith("checkpoint:")));
    }
  }

  const sharedRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-parallel-alias-store-"));
  const baselineOptions = {
    artifactRoot: sharedRoot, alias: "baseline",
    firstKinds: ["delay", "eq"] as const, secondKinds: ["reverb"] as const,
  };
  const baseline = makeProject(baselineOptions);
  const baselineFullResult = await render(baseline.authored, baseline.masterTarget, {
    seed: 59, tail: ms(600),
  });
  const baselineFull = inspectWav(await readFile(baselineFullResult.path));
  const baselineRoot = await render(baseline.authored, baseline.rootTarget, {
    seed: 59, range: sec(1.337, 3.611),
  });
  const rootKey = baselineRoot.cache.hits.find((key) => key.startsWith("checkpoint:"));
  assert(rootKey);
  await render(baseline.authored, baseline.firstTarget, { seed: 59 });
  const baselineFirst = await render(baseline.authored, baseline.firstTarget, {
    seed: 59, range: sec(1.337, 3.611),
  });
  const firstKey = baselineFirst.cache.hits.find((key) => key.startsWith("checkpoint:"));
  assert(firstKey);

  const renamed = makeProject({ ...baselineOptions, alias: "renamed" });
  const renamedRoot = await render(renamed.authored, renamed.masterTarget, {
    seed: 59, range: sec(1.337, 3.611), encoding: "wav-pcm24",
  });
  assert(renamedRoot.cache.hits.includes(rootKey));
  assert.equal(renamedRoot.nativePcmHash, baselineRoot.nativePcmHash);

  const changedFaders = makeProject({
    ...baselineOptions, alias: "faders", firstGain: -4, firstPan: 0.2,
    rootGain: -4.5, rootPan: -0.25,
  });
  const changedFullResult = await render(changedFaders.authored, changedFaders.masterTarget, {
    seed: 59, tail: ms(600),
  });
  const changedFull = inspectWav(await readFile(changedFullResult.path));
  const changedPartial = await render(changedFaders.authored, changedFaders.rootTarget, {
    seed: 59, range: sec(1.337, 3.611),
  });
  assert(changedPartial.cache.hits.includes(rootKey),
    "post-effect branch and root faders must reuse parallel processor state");
  assert.notEqual(changedPartial.nativePcmHash, baselineRoot.nativePcmHash);
  const changedWav = inspectWav(await readFile(changedPartial.path));
  for (let channelIndex = 0; channelIndex < 2; channelIndex += 1) {
    assert.deepEqual(
      channel(changedWav, channelIndex),
      channel(changedFull, channelIndex).slice(64_176, 173_328),
    );
  }

  const changedSecond = makeProject({ ...baselineOptions, alias: "second-change", changedBranch: 1 });
  const changedSecondRoot = await render(changedSecond.authored, changedSecond.masterTarget, {
    seed: 59, range: sec(1.337, 3.611),
  });
  const changedSecondKey = changedSecondRoot.cache.misses.find((key) => key.startsWith("checkpoint:"));
  assert(changedSecondKey);
  assert.notEqual(changedSecondKey, rootKey);
  const unaffectedFirst = await render(changedSecond.authored, changedSecond.firstTarget, {
    seed: 59, range: sec(1.337, 3.611),
  });
  assert(unaffectedFirst.cache.hits.includes(firstKey));
  assert.equal(unaffectedFirst.nativePcmHash, baselineFirst.nativePcmHash);

  const reversed = makeProject({ ...baselineOptions, alias: "reversed", reverse: true });
  const reversedResult = await render(reversed.authored, reversed.masterTarget, {
    seed: 59, range: sec(1.337, 3.611),
  });
  const reversedKey = reversedResult.cache.misses.find((key) => key.startsWith("checkpoint:"));
  assert(reversedKey);
  assert.notEqual(reversedKey, rootKey);

  const tailResult = await render(baseline.authored, baseline.masterTarget, {
    seed: 59, range: sec(3.8, 4), tail: ms(600),
  });
  assert(tailResult.cache.hits.some((key) => key.startsWith("checkpoint:")));
  const tail = inspectWav(await readFile(tailResult.path));
  assert.equal(tail.frames, 38_400);
  for (let channelIndex = 0; channelIndex < 2; channelIndex += 1) {
    assert.deepEqual(
      channel(tail, channelIndex),
      channel(baselineFull, channelIndex).slice(182_400, 220_800),
    );
    assert(channel(tail, channelIndex).slice(21_600).every((sample) => sample === 0));
  }

  const seededRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-parallel-seed-store-"));
  const seeded = makeProject({
    ...baselineOptions, artifactRoot: seededRoot, alias: "seeded", seededSource: true,
  });
  await render(seeded.authored, seeded.masterTarget, { seed: 59 });
  const seededPartial = await render(seeded.authored, seeded.rootTarget, {
    seed: 59, range: sec(1.337, 3.611),
  });
  const seededKey = seededPartial.cache.hits.find((key) => key.startsWith("checkpoint:"));
  assert(seededKey);
  const changedSeed = await render(seeded.authored, seeded.masterTarget, {
    seed: 60, range: sec(1.337, 3.611),
  });
  const changedSeedKey = changedSeed.cache.misses.find((key) => key.startsWith("checkpoint:"));
  assert(changedSeedKey);
  assert.notEqual(changedSeedKey, seededKey);

  for (const ineligible of [
    makeProject({ ...baselineOptions, alias: "root-effect", rootEffect: true }),
    makeProject({ ...baselineOptions, alias: "master-effect", masterEffect: true }),
    makeProject({ ...baselineOptions, alias: "width", rootWidth: true }),
    makeProject({ ...baselineOptions, alias: "unsupported", unsupported: true }),
    makeProject({ ...baselineOptions, alias: "long-delay", longDelay: true }),
    makeProject({ ...baselineOptions, alias: "send", sendBranch: true }),
    makeProject({ ...baselineOptions, alias: "deeper", deeper: true }),
    makeProject({ ...baselineOptions, alias: "three", threeBranches: true }),
  ]) {
    const result = await render(ineligible.authored, ineligible.masterTarget, {
      seed: 59, range: sec(1.337, 1.5),
    });
    assert(![...result.cache.hits, ...result.cache.misses]
      .some((key) => key.startsWith("checkpoint:")));
    assert.equal(result.temporalAccuracy.processedFrom.value, 0);
  }
  const oversized = makeProject({
    artifactRoot: sharedRoot, alias: "oversized",
    firstKinds: ["reverb"] as const, secondKinds: ["reverb"] as const,
    reverbPredelay: 4_500,
  });
  const oversizedResult = await render(oversized.authored, oversized.masterTarget, {
    sampleRate: 96_000, seed: 59, range: sec(1.337, 1.5),
  });
  assert(![...oversizedResult.cache.hits, ...oversizedResult.cache.misses]
    .some((key) => key.startsWith("checkpoint:")));

  const schemaRoot = resolve(sharedRoot, "cache/schema-2_28");
  const profile = (await readdir(schemaRoot)).find((name) => name.startsWith("profile-"));
  assert(profile);
  const states = resolve(schemaRoot, profile, "states");
  const digest = rootKey.slice("checkpoint:sha256:".length);
  const checkpointObject = resolve(states, digest);
  const abandoned = resolve(states, `.${digest}.tmp-abandoned`);
  await mkdir(abandoned);
  await writeFile(resolve(abandoned, "partial"), "not published");
  const forgedState = JSON.parse(await readFile(resolve(checkpointObject, "state.json"), "utf8"));
  forgedState.state.branches[0].branchIndex = 1;
  const stateBytes = Buffer.from(`${JSON.stringify(forgedState)}\n`);
  const forgedManifest = JSON.parse(await readFile(resolve(checkpointObject, "manifest.json"), "utf8"));
  forgedManifest.stateHash = `sha256:${createHash("sha256").update(stateBytes).digest("hex")}`;
  forgedManifest.stateBytes = stateBytes.length;
  await writeFile(resolve(checkpointObject, "state.json"), stateBytes);
  await writeFile(resolve(checkpointObject, "manifest.json"), `${canonicalStringify(forgedManifest)}\n`);
  const repaired = await render(baseline.authored, baseline.masterTarget, {
    seed: 59, range: sec(1.337, 3.611), encoding: "wav-pcm24",
  });
  assert(repaired.cache.misses.includes(rootKey));
  assert(repaired.diagnostics.some((diagnostic) =>
    diagnostic.code === "CACHE_CORRUPT" && diagnostic.details?.cacheKey === rootKey));
  assert.equal(repaired.temporalAccuracy.processedFrom.value, 0);
  assert.equal(repaired.nativePcmHash, baselineRoot.nativePcmHash);
  assert(!(await readdir(states)).includes(`.${digest}.tmp-abandoned`));
  const reused = await render(baseline.authored, baseline.rootTarget, {
    seed: 59, range: sec(1.337, 3.611), quality: "final",
  });
  assert(reused.cache.hits.includes(rootKey));
  assert.equal(reused.nativePcmHash, baselineRoot.nativePcmHash);

  const raceRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-parallel-race-store-"));
  const raced = makeProject({ ...baselineOptions, artifactRoot: raceRoot, alias: "race" });
  const raceResults = await Promise.all([
    render(raced.authored, raced.rootTarget, { seed: 59, range: sec(1.337, 3.611) }),
    render(raced.authored, raced.masterTarget, {
      seed: 59, range: sec(1.337, 3.611), encoding: "wav-pcm24",
    }),
  ]);
  const raceKeys = raceResults.map((result) => [...result.cache.hits, ...result.cache.misses]
    .find((key) => key.startsWith("checkpoint:")));
  assert.deepEqual(raceKeys, [rootKey, rootKey]);
  assert.equal(raceResults.filter((result) => result.cache.misses.includes(rootKey)).length, 1);
  assert.equal(raceResults.filter((result) => result.cache.hits.includes(rootKey)).length, 1);
  assert.equal(raceResults[0]!.nativePcmHash, raceResults[1]!.nativePcmHash);
});

test("send-return checkpoints preserve exact pre/post taps and dry-wet targets", async () => {
  type StageKind = "delay" | "eq" | "reverb";
  const projectRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-send-checkpoint-"));
  const makeProject = (options: {
    artifactRoot: string;
    alias: string;
    stageKinds: readonly StageKind[];
    preFader?: boolean | undefined;
    sourceGain?: number | undefined;
    sourcePan?: number | undefined;
    sendLevel?: number | undefined;
    returnGain?: number | undefined;
    returnPan?: number | undefined;
    rootGain?: number | undefined;
    rootPan?: number | undefined;
    changedEffect?: boolean | undefined;
    seededSource?: boolean | undefined;
    sourceEffect?: boolean | undefined;
    rootEffect?: boolean | undefined;
    masterEffect?: boolean | undefined;
    rootWidth?: boolean | undefined;
    identityRootWidth?: boolean | undefined;
    returnWidth?: boolean | undefined;
    unsupported?: boolean | undefined;
    longDelay?: boolean | undefined;
    nestedSource?: boolean | undefined;
    multipleReturns?: boolean | undefined;
    reverseInputs?: boolean | undefined;
    reverbPredelay?: number | undefined;
  }) => {
    const voice = instrument((context) => (options.seededSource ? mix(
      sine(context.note),
      noise("pink").randomStream("send-checkpoint-source").gain(dB(-36)),
    ) : sine(context.note)).mul(context.gate)).id(`send-voice-${options.alias}`);
    const tone = s(voice).pattern("x ~ x x").id(`send-tone-${options.alias}`);
    const song = arrange(section(`send-section-${options.alias}`, {
      length: bars(2), layers: [tone],
    })).id(`send-song-${options.alias}`);
    const stages = options.stageKinds.map((kind, index) => {
      const variant = options.changedEffect ? 0.01 : 0;
      if (kind === "delay") return delayFx({
        time: ms(options.longDelay ? 1_100 : 31 + index),
        feedback: norm(0.4 + variant), damping: norm(0.2), stereo: "ping-pong",
        mix: norm(0.32), maxTail: ms(200),
      }).id(`send-delay-${options.alias}-${index}`);
      if (kind === "eq") return eq([
        { type: "highpass", frequency: hz(55), q: q(0.75) },
        { type: "peak", frequency: hz(1_400), gain: dB(-1.5 + variant), q: q(1.1) },
      ]).id(`send-eq-${options.alias}-${index}`);
      return reverb({
        size: norm(0.5), decay: ms(560), damping: norm(0.4 + variant),
        predelay: ms(options.reverbPredelay ?? 9), mix: norm(0.29), maxTail: ms(250),
      }).id(`send-reverb-${options.alias}-${index}`);
    });
    if (options.unsupported) stages.push(distortion({
      drive: norm(0.2), kind: "tube", mix: norm(0.2),
    }).id(`send-distortion-${options.alias}`));
    const sourceTone = eq([{ type: "lowpass", frequency: hz(14_000), q: q(0.8) }])
      .id(`send-source-eq-${options.alias}`);
    const sourceInput = options.nestedSource
      ? bus({ id: `send-inner-${options.alias}`, input: tone })
      : tone;
    let source = bus({
      id: `send-source-${options.alias}`, input: sourceInput,
      chain: options.sourceEffect ? [sourceTone] : [],
      gain: dB(options.sourceGain ?? -2), pan: bipolar(options.sourcePan ?? -0.2),
    });
    const wetOptions = {
      source, level: dB(options.sendLevel ?? -8), preFader: options.preFader ?? false,
      chain: stages, gain: dB(options.returnGain ?? -1), pan: bipolar(options.returnPan ?? 0.25),
    };
    let wet = send({ id: `send-return-${options.alias}`, ...wetOptions });
    if (options.returnWidth) wet = wet.width(norm(0.8));
    const rootInputs = options.reverseInputs ? [wet, source] : [source, wet];
    if (options.multipleReturns) {
      rootInputs.push(send({
        id: `send-second-return-${options.alias}`, ...wetOptions,
        chain: [eq([{ type: "lowpass", frequency: hz(9_000), q: q(0.7) }])],
      }));
    }
    const rootTone = eq([{ type: "highpass", frequency: hz(30), q: q(0.7) }])
      .id(`send-root-eq-${options.alias}`);
    let root = bus({
      id: `send-root-${options.alias}`, input: rootInputs,
      chain: options.rootEffect ? [rootTone] : [],
      gain: dB(options.rootGain ?? -1.5), pan: bipolar(options.rootPan ?? 0.1),
    });
    if (options.rootWidth || options.identityRootWidth) {
      root = root.width(norm(options.identityRootWidth ? 1 : 0.75));
    }
    const masterTone = eq([{ type: "lowpass", frequency: hz(15_000), q: q(0.8) }])
      .id(`send-master-eq-${options.alias}`);
    const output = master({ input: root, chain: options.masterEffect ? [masterTone] : [] })
      .id(`send-master-${options.alias}`);
    return {
      authored: project({
        arrangement: song,
        master: output,
        executionContext: { projectRoot, artifactRoot: options.artifactRoot },
      }),
      sourceTarget: source.explicitId,
      returnTarget: wet.explicitId,
      rootTarget: root.explicitId,
      masterTarget: output.explicitId,
    };
  };

  const cases = [
    { stageKinds: ["delay"] as const, preFader: false, sampleRate: 48_000 as const },
    { stageKinds: ["eq", "delay"] as const, preFader: true, sampleRate: 44_100 as const },
    { stageKinds: ["reverb", "eq"] as const, preFader: false, sampleRate: 96_000 as const },
  ];
  for (const [index, entry] of cases.entries()) {
    const artifactRoot = await mkdtemp(resolve(tmpdir(), `audiocode-e2e-send-state-${index}-`));
    const authored = makeProject({ ...entry, artifactRoot, alias: `case-${index}` });
    const fullMasterResult = await render(authored.authored, authored.masterTarget, {
      sampleRate: entry.sampleRate, seed: index, tail: ms(600),
    });
    assert.equal(
      fullMasterResult.cache.misses.filter((key) => key.startsWith("checkpoint:")).length,
      3,
    );
    const fullMaster = inspectWav(await readFile(fullMasterResult.path));
    const start = index === 2 ? 2.337 : 1.337;
    const end = 3.611;
    const rootPartial = await render(authored.authored, authored.rootTarget, {
      sampleRate: entry.sampleRate, seed: index, range: sec(start, end),
    });
    const rootKey = rootPartial.cache.hits.find((key) => key.startsWith("checkpoint:"));
    assert(rootKey);
    const masterPartial = await render(authored.authored, authored.masterTarget, {
      sampleRate: entry.sampleRate, seed: index, range: sec(start, end), encoding: "wav-pcm24",
    });
    assert(masterPartial.cache.hits.includes(rootKey));
    assert.equal(masterPartial.nativePcmHash, rootPartial.nativePcmHash);
    const rootWav = inspectWav(await readFile(rootPartial.path));
    for (let channelIndex = 0; channelIndex < 2; channelIndex += 1) {
      assert.deepEqual(
        channel(rootWav, channelIndex),
        channel(fullMaster, channelIndex).slice(
          Math.round(start * entry.sampleRate), Math.round(end * entry.sampleRate),
        ),
      );
    }

    const fullReturnResult = await render(authored.authored, authored.returnTarget, {
      sampleRate: entry.sampleRate, seed: index, tail: ms(600),
    });
    const fullReturn = inspectWav(await readFile(fullReturnResult.path));
    const returnPartial = await render(authored.authored, authored.returnTarget, {
      sampleRate: entry.sampleRate, seed: index, range: sec(start, end),
    });
    const returnKey = returnPartial.cache.hits.find((key) => key.startsWith("checkpoint:"));
    assert(returnKey);
    assert.notEqual(returnKey, rootKey);
    assert.notEqual(returnPartial.nativePcmHash, rootPartial.nativePcmHash);
    const returnWav = inspectWav(await readFile(returnPartial.path));
    for (let channelIndex = 0; channelIndex < 2; channelIndex += 1) {
      assert.deepEqual(
        channel(returnWav, channelIndex),
        channel(fullReturn, channelIndex).slice(
          Math.round(start * entry.sampleRate), Math.round(end * entry.sampleRate),
        ),
      );
    }

    const fullSourceResult = await render(authored.authored, authored.sourceTarget, {
      sampleRate: entry.sampleRate, seed: index,
    });
    const fullSource = inspectWav(await readFile(fullSourceResult.path));
    const sourcePartial = await render(authored.authored, authored.sourceTarget, {
      sampleRate: entry.sampleRate, seed: index, range: sec(start, end),
    });
    assert(![...sourcePartial.cache.hits, ...sourcePartial.cache.misses]
      .some((key) => key.startsWith("checkpoint:")));
    assert.equal(sourcePartial.temporalAccuracy.processedFrom.value, 0);
    const sourceWav = inspectWav(await readFile(sourcePartial.path));
    for (let channelIndex = 0; channelIndex < 2; channelIndex += 1) {
      assert.deepEqual(
        channel(sourceWav, channelIndex),
        channel(fullSource, channelIndex).slice(
          Math.round(start * entry.sampleRate), Math.round(end * entry.sampleRate),
        ),
      );
    }
  }

  const sharedRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-send-alias-store-"));
  const baselineOptions = {
    artifactRoot: sharedRoot, alias: "baseline", stageKinds: ["delay", "reverb"] as const,
    preFader: false,
  };
  const baseline = makeProject(baselineOptions);
  const baselineFullResult = await render(baseline.authored, baseline.masterTarget, {
    seed: 61, tail: ms(600),
  });
  const baselineFull = inspectWav(await readFile(baselineFullResult.path));
  const ordinaryFallback = makeProject({
    ...baselineOptions, artifactRoot: await mkdtemp(resolve(tmpdir(), "audiocode-e2e-send-origin-")),
    alias: "ordinary-fallback", identityRootWidth: true,
  });
  const ordinaryFullResult = await render(ordinaryFallback.authored, ordinaryFallback.masterTarget, {
    seed: 61, tail: ms(600),
  });
  assert.equal(
    ordinaryFullResult.nativePcmHash,
    baselineFullResult.nativePcmHash,
    "checkpoint routing must remain byte-identical to the ordinary recursive bus evaluator",
  );
  const baselineRoot = await render(baseline.authored, baseline.rootTarget, {
    seed: 61, range: sec(1.337, 3.611),
  });
  const rootKey = baselineRoot.cache.hits.find((key) => key.startsWith("checkpoint:"));
  assert(rootKey);
  await render(baseline.authored, baseline.returnTarget, { seed: 61 });
  const baselineReturn = await render(baseline.authored, baseline.returnTarget, {
    seed: 61, range: sec(1.337, 3.611),
  });
  const returnKey = baselineReturn.cache.hits.find((key) => key.startsWith("checkpoint:"));
  assert(returnKey);

  const renamed = makeProject({ ...baselineOptions, alias: "renamed" });
  const renamedRoot = await render(renamed.authored, renamed.masterTarget, {
    seed: 61, range: sec(1.337, 3.611), encoding: "wav-pcm24",
  });
  assert(renamedRoot.cache.hits.includes(rootKey));
  assert.equal(renamedRoot.nativePcmHash, baselineRoot.nativePcmHash);

  const downstreamFaders = makeProject({
    ...baselineOptions, alias: "downstream-faders",
    returnGain: -5, returnPan: -0.3, rootGain: -4, rootPan: 0.35,
  });
  const downstreamFullResult = await render(downstreamFaders.authored, downstreamFaders.masterTarget, {
    seed: 61,
  });
  const downstreamPartial = await render(downstreamFaders.authored, downstreamFaders.rootTarget, {
    seed: 61, range: sec(1.337, 3.611),
  });
  assert(downstreamPartial.cache.hits.includes(rootKey));
  assert.notEqual(downstreamPartial.nativePcmHash, baselineRoot.nativePcmHash);
  const downstreamFull = inspectWav(await readFile(downstreamFullResult.path));
  const downstreamWav = inspectWav(await readFile(downstreamPartial.path));
  for (let channelIndex = 0; channelIndex < 2; channelIndex += 1) {
    assert.deepEqual(
      channel(downstreamWav, channelIndex),
      channel(downstreamFull, channelIndex).slice(64_176, 173_328),
    );
  }

  const changedPostSource = makeProject({ ...baselineOptions, alias: "post-source", sourceGain: -7 });
  const changedPost = await render(changedPostSource.authored, changedPostSource.returnTarget, {
    seed: 61, range: sec(1.337, 3.611),
  });
  const changedPostKey = changedPost.cache.misses.find((key) => key.startsWith("checkpoint:"));
  assert(changedPostKey);
  assert.notEqual(changedPostKey, returnKey);

  const preOptions = { ...baselineOptions, alias: "pre", preFader: true };
  const pre = makeProject(preOptions);
  await render(pre.authored, pre.masterTarget, { seed: 61 });
  const preRoot = await render(pre.authored, pre.rootTarget, {
    seed: 61, range: sec(1.337, 3.611),
  });
  const preRootKey = preRoot.cache.hits.find((key) => key.startsWith("checkpoint:"));
  assert(preRootKey);
  await render(pre.authored, pre.returnTarget, { seed: 61 });
  const preReturn = await render(pre.authored, pre.returnTarget, {
    seed: 61, range: sec(1.337, 3.611),
  });
  const preReturnKey = preReturn.cache.hits.find((key) => key.startsWith("checkpoint:"));
  assert(preReturnKey);
  const changedPreSource = makeProject({ ...preOptions, alias: "pre-source", sourceGain: -7, sourcePan: 0.4 });
  const changedPreReturn = await render(changedPreSource.authored, changedPreSource.returnTarget, {
    seed: 61, range: sec(1.337, 3.611),
  });
  assert(changedPreReturn.cache.hits.includes(preReturnKey));
  assert.equal(changedPreReturn.nativePcmHash, preReturn.nativePcmHash);
  const changedPreRoot = await render(changedPreSource.authored, changedPreSource.masterTarget, {
    seed: 61, range: sec(1.337, 3.611),
  });
  assert(changedPreRoot.cache.hits.includes(preRootKey));
  assert.notEqual(changedPreRoot.nativePcmHash, preRoot.nativePcmHash);

  const unityPost = makeProject({
    ...baselineOptions, alias: "unity-post", sourceGain: 0, sourcePan: 0,
  });
  await render(unityPost.authored, unityPost.masterTarget, { seed: 61 });
  const unityPostPartial = await render(unityPost.authored, unityPost.rootTarget, {
    seed: 61, range: sec(1.337, 3.611),
  });
  const unityPostKey = unityPostPartial.cache.hits.find((key) => key.startsWith("checkpoint:"));
  assert(unityPostKey);
  const unityPre = makeProject({
    ...baselineOptions, alias: "unity-pre", preFader: true, sourceGain: 0, sourcePan: 0,
  });
  const unityPrePartial = await render(unityPre.authored, unityPre.masterTarget, {
    seed: 61, range: sec(1.337, 3.611),
  });
  const unityPreKey = [...unityPrePartial.cache.hits, ...unityPrePartial.cache.misses]
    .find((key) => key.startsWith("checkpoint:"));
  assert(unityPreKey);
  assert.notEqual(unityPreKey, unityPostKey, "tap semantics must remain part of state identity");
  assert.equal(unityPrePartial.nativePcmHash, unityPostPartial.nativePcmHash);

  for (const changed of [
    makeProject({ ...baselineOptions, alias: "level", sendLevel: -11 }),
    makeProject({ ...baselineOptions, alias: "effect", changedEffect: true }),
    makeProject({ ...baselineOptions, alias: "order", stageKinds: ["reverb", "delay"] }),
    makeProject({ ...baselineOptions, alias: "order-input", reverseInputs: true }),
  ]) {
    const result = await render(changed.authored, changed.masterTarget, {
      seed: 61, range: sec(1.337, 3.611),
    });
    const key = result.cache.misses.find((entry) => entry.startsWith("checkpoint:"));
    assert(key);
    assert.notEqual(key, rootKey);
  }

  const tailResult = await render(baseline.authored, baseline.masterTarget, {
    seed: 61, range: sec(3.8, 4), tail: ms(600),
  });
  assert(tailResult.cache.hits.some((key) => key.startsWith("checkpoint:")));
  const tail = inspectWav(await readFile(tailResult.path));
  assert.equal(tail.frames, 38_400);
  for (let channelIndex = 0; channelIndex < 2; channelIndex += 1) {
    assert.deepEqual(
      channel(tail, channelIndex),
      channel(baselineFull, channelIndex).slice(182_400, 220_800),
    );
    assert(channel(tail, channelIndex).slice(31_200).every((sample) => sample === 0));
  }

  const seededRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-send-seed-store-"));
  const seeded = makeProject({ ...baselineOptions, artifactRoot: seededRoot, alias: "seeded", seededSource: true });
  await render(seeded.authored, seeded.masterTarget, { seed: 61 });
  const seededPartial = await render(seeded.authored, seeded.rootTarget, {
    seed: 61, range: sec(1.337, 3.611),
  });
  const seededKey = seededPartial.cache.hits.find((key) => key.startsWith("checkpoint:"));
  assert(seededKey);
  const changedSeed = await render(seeded.authored, seeded.masterTarget, {
    seed: 62, range: sec(1.337, 3.611),
  });
  const changedSeedKey = changedSeed.cache.misses.find((key) => key.startsWith("checkpoint:"));
  assert(changedSeedKey);
  assert.notEqual(changedSeedKey, seededKey);

  for (const ineligible of [
    makeProject({ ...baselineOptions, alias: "source-effect", sourceEffect: true }),
    makeProject({ ...baselineOptions, alias: "root-effect", rootEffect: true }),
    makeProject({ ...baselineOptions, alias: "master-effect", masterEffect: true }),
    makeProject({ ...baselineOptions, alias: "root-width", rootWidth: true }),
    makeProject({ ...baselineOptions, alias: "return-width", returnWidth: true }),
    makeProject({ ...baselineOptions, alias: "unsupported", unsupported: true }),
    makeProject({ ...baselineOptions, alias: "long-delay", longDelay: true }),
    makeProject({ ...baselineOptions, alias: "nested", nestedSource: true }),
    makeProject({ ...baselineOptions, alias: "multiple", multipleReturns: true }),
  ]) {
    const result = await render(ineligible.authored, ineligible.masterTarget, {
      seed: 61, range: sec(1.337, 1.5),
    });
    assert(![...result.cache.hits, ...result.cache.misses]
      .some((key) => key.startsWith("checkpoint:")));
    assert.equal(result.temporalAccuracy.processedFrom.value, 0);
  }
  const oversized = makeProject({
    ...baselineOptions, alias: "oversized", stageKinds: ["reverb", "reverb"],
    reverbPredelay: 4_500,
  });
  const oversizedResult = await render(oversized.authored, oversized.masterTarget, {
    sampleRate: 96_000, seed: 61, range: sec(1.337, 1.5),
  });
  assert(![...oversizedResult.cache.hits, ...oversizedResult.cache.misses]
    .some((key) => key.startsWith("checkpoint:")));

  const schemaRoot = resolve(sharedRoot, "cache/schema-2_28");
  const profile = (await readdir(schemaRoot)).find((name) => name.startsWith("profile-"));
  assert(profile);
  const states = resolve(schemaRoot, profile, "states");
  const digest = rootKey.slice("checkpoint:sha256:".length);
  const checkpointObject = resolve(states, digest);
  const abandoned = resolve(states, `.${digest}.tmp-abandoned`);
  await mkdir(abandoned);
  await writeFile(resolve(abandoned, "partial"), "not published");
  const forgedState = JSON.parse(await readFile(resolve(checkpointObject, "state.json"), "utf8"));
  forgedState.state.branches[1].branchIndex = 0;
  const stateBytes = Buffer.from(`${JSON.stringify(forgedState)}\n`);
  const forgedManifest = JSON.parse(await readFile(resolve(checkpointObject, "manifest.json"), "utf8"));
  forgedManifest.stateHash = `sha256:${createHash("sha256").update(stateBytes).digest("hex")}`;
  forgedManifest.stateBytes = stateBytes.length;
  await writeFile(resolve(checkpointObject, "state.json"), stateBytes);
  await writeFile(resolve(checkpointObject, "manifest.json"), `${canonicalStringify(forgedManifest)}\n`);
  const repaired = await render(baseline.authored, baseline.masterTarget, {
    seed: 61, range: sec(1.337, 3.611), encoding: "wav-pcm24",
  });
  assert(repaired.cache.misses.includes(rootKey));
  assert(repaired.diagnostics.some((diagnostic) =>
    diagnostic.code === "CACHE_CORRUPT" && diagnostic.details?.cacheKey === rootKey));
  assert.equal(repaired.temporalAccuracy.processedFrom.value, 0);
  assert.equal(repaired.nativePcmHash, baselineRoot.nativePcmHash);
  assert(!(await readdir(states)).includes(`.${digest}.tmp-abandoned`));
  const reused = await render(baseline.authored, baseline.rootTarget, {
    seed: 61, range: sec(1.337, 3.611), quality: "final",
  });
  assert(reused.cache.hits.includes(rootKey));
  assert.equal(reused.nativePcmHash, baselineRoot.nativePcmHash);

  const raceRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-send-race-store-"));
  const raced = makeProject({ ...baselineOptions, artifactRoot: raceRoot, alias: "race" });
  const raceResults = await Promise.all([
    render(raced.authored, raced.rootTarget, { seed: 61, range: sec(1.337, 3.611) }),
    render(raced.authored, raced.masterTarget, {
      seed: 61, range: sec(1.337, 3.611), encoding: "wav-pcm24",
    }),
  ]);
  const raceKeys = raceResults.map((result) => [...result.cache.hits, ...result.cache.misses]
    .find((key) => key.startsWith("checkpoint:")));
  assert.deepEqual(raceKeys, [rootKey, rootKey]);
  assert.equal(raceResults.filter((result) => result.cache.misses.includes(rootKey)).length, 1);
  assert.equal(raceResults.filter((result) => result.cache.hits.includes(rootKey)).length, 1);
  assert.equal(raceResults[0]!.nativePcmHash, raceResults[1]!.nativePcmHash);
});

test("mono-below width checkpoints restore exact side recurrence before the root fader", async () => {
  const projectRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-width-checkpoint-"));
  const makeProject = (options: {
    artifactRoot: string;
    alias: string;
    amount: number;
    monoBelow?: number | undefined;
    firstGain?: number | undefined;
    firstPan?: number | undefined;
    rootGain?: number | undefined;
    rootPan?: number | undefined;
    seededSource?: boolean | undefined;
    identityChildWidth?: boolean | undefined;
    childEffect?: boolean | undefined;
    rootEffect?: boolean | undefined;
    masterEffect?: boolean | undefined;
    rootDuck?: boolean | undefined;
    nested?: boolean | undefined;
    sendBranch?: boolean | undefined;
    threeBranches?: boolean | undefined;
    directArrangement?: boolean | undefined;
    long?: boolean | undefined;
  }) => {
    const firstVoice = instrument((context) => (options.seededSource ? mix(
      sine(context.note),
      noise("pink").randomStream("width-checkpoint-source").gain(dB(-36)),
    ) : sine(context.note)).mul(context.gate)).id(`width-first-voice-${options.alias}`);
    const secondVoice = instrument((context) => saw(context.note).gain(dB(-9)).mul(context.gate))
      .id(`width-second-voice-${options.alias}`);
    const thirdVoice = instrument((context) => square(context.note).gain(dB(-12)).mul(context.gate))
      .id(`width-third-voice-${options.alias}`);
    const first = s(firstVoice).pattern("x ~ x x").id(`width-first-${options.alias}`);
    const second = s(secondVoice).pattern("~ x ~ x").id(`width-second-${options.alias}`);
    const third = s(thirdVoice).pattern("~ ~ x ~").id(`width-third-${options.alias}`);
    const layers = options.threeBranches ? [first, second, third] : [first, second];
    const song = arrange(section(`width-checkpoint-section-${options.alias}`, {
      length: bars(options.long ? 6 : 2), layers,
    })).id(`width-checkpoint-song-${options.alias}`);
    const tone = eq([{ type: "highpass", frequency: hz(35), q: q(0.75) }]);
    const firstInput = options.nested
      ? bus({ id: `width-inner-${options.alias}`, input: first })
      : first;
    let firstBus = bus({
      id: `width-first-bus-${options.alias}`, input: firstInput,
      chain: options.childEffect ? [tone.id(`width-child-eq-${options.alias}`)] : [],
      gain: dB(options.firstGain ?? -1), pan: bipolar(options.firstPan ?? -0.7),
    });
    if (options.identityChildWidth) firstBus = firstBus.width(norm(1));
    const secondBus = bus({
      id: `width-second-bus-${options.alias}`, input: second,
      gain: dB(-2), pan: bipolar(0.65),
    });
    const thirdBus = bus({ id: `width-third-bus-${options.alias}`, input: third });
    const wet = send({
      id: `width-send-${options.alias}`, source: firstBus, level: dB(-12),
      preFader: false, chain: [],
    });
    const inputs = options.threeBranches
      ? [firstBus, secondBus, thirdBus]
      : options.sendBranch ? [firstBus, secondBus, wet] : [firstBus, secondBus];
    let root = bus({
      id: `width-root-${options.alias}`,
      input: options.directArrangement ? song : inputs,
      chain: options.rootEffect ? [tone.id(`width-root-eq-${options.alias}`)] : [],
      gain: dB(options.rootGain ?? -1.5), pan: bipolar(options.rootPan ?? 0.15),
    });
    if (options.rootDuck) {
      root = root.duck(firstBus, {
        amount: dB(-9), attack: ms(2), release: ms(90), detector: "peak",
      });
    }
    root = root.width(
      norm(options.amount),
      options.monoBelow === undefined ? {} : { monoBelow: hz(options.monoBelow) },
    );
    const output = master({
      input: root,
      chain: options.masterEffect ? [tone.id(`width-master-eq-${options.alias}`)] : [],
    }).id(`width-master-${options.alias}`);
    return {
      authored: project({
        arrangement: song,
        master: output,
        executionContext: { projectRoot, artifactRoot: options.artifactRoot },
      }),
      rootTarget: root.explicitId,
      masterTarget: output.explicitId,
    };
  };

  const cases = [
    { amount: 1, monoBelow: 1_000, sampleRate: 48_000 as const },
    { amount: 0.5, monoBelow: 700, sampleRate: 44_100 as const },
    { amount: 0, monoBelow: 100_000, sampleRate: 96_000 as const },
  ];
  for (const [index, entry] of cases.entries()) {
    const artifactRoot = await mkdtemp(resolve(tmpdir(), `audiocode-e2e-width-state-${index}-`));
    const authored = makeProject({ ...entry, artifactRoot, alias: `case-${index}` });
    const fullResult = await render(authored.authored, authored.masterTarget, {
      sampleRate: entry.sampleRate, seed: index,
    });
    assert.equal(fullResult.latency.frames, 0);
    assert.equal(
      fullResult.cache.misses.filter((key) => key.startsWith("checkpoint:")).length,
      3,
    );
    const full = inspectWav(await readFile(fullResult.path));
    assert.equal(full.frames, entry.sampleRate * 4);
    const start = index === 2 ? 2.337 : 1.337;
    const end = 3.611;
    const rootPartial = await render(authored.authored, authored.rootTarget, {
      sampleRate: entry.sampleRate, seed: index, range: sec(start, end),
    });
    const rootKey = rootPartial.cache.hits.find((key) => key.startsWith("checkpoint:"));
    assert(rootKey);
    const masterPartial = await render(authored.authored, authored.masterTarget, {
      sampleRate: entry.sampleRate, seed: index, range: sec(start, end), encoding: "wav-pcm24",
    });
    assert(masterPartial.cache.hits.includes(rootKey));
    assert.equal(masterPartial.nativePcmHash, rootPartial.nativePcmHash);
    assert.notEqual(masterPartial.renderHash, rootPartial.renderHash);
    const partial = inspectWav(await readFile(rootPartial.path));
    for (let channelIndex = 0; channelIndex < 2; channelIndex += 1) {
      assert.deepEqual(
        channel(partial, channelIndex),
        channel(full, channelIndex).slice(
          Math.round(start * entry.sampleRate), Math.round(end * entry.sampleRate),
        ),
      );
    }
    const targetHit = await render(authored.authored, authored.rootTarget, {
      sampleRate: entry.sampleRate, seed: index, range: sec(start, end),
    });
    assert.equal(targetHit.cached, true);
    assert(targetHit.cache.hits.includes(rootKey));
    assert.equal(targetHit.nativePcmHash, rootPartial.nativePcmHash);
  }

  const sharedRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-width-alias-store-"));
  const baselineOptions = {
    artifactRoot: sharedRoot, alias: "baseline", amount: 0.62, monoBelow: 700,
  };
  const baseline = makeProject(baselineOptions);
  const baselineFullResult = await render(baseline.authored, baseline.masterTarget, { seed: 67 });
  const baselineFull = inspectWav(await readFile(baselineFullResult.path));
  const baselinePartial = await render(baseline.authored, baseline.rootTarget, {
    seed: 67, range: sec(1.337, 3.611),
  });
  const rootKey = baselinePartial.cache.hits.find((key) => key.startsWith("checkpoint:"));
  assert(rootKey);

  const ordinaryFallback = makeProject({
    ...baselineOptions,
    artifactRoot: await mkdtemp(resolve(tmpdir(), "audiocode-e2e-width-origin-")),
    alias: "ordinary-fallback", identityChildWidth: true,
  });
  const ordinaryFull = await render(ordinaryFallback.authored, ordinaryFallback.masterTarget, {
    seed: 67,
  });
  assert.equal(ordinaryFull.nativePcmHash, baselineFullResult.nativePcmHash);
  assert(!ordinaryFull.cache.misses.some((key) => key.startsWith("checkpoint:")));

  const renamed = makeProject({ ...baselineOptions, alias: "renamed" });
  const renamedPartial = await render(renamed.authored, renamed.masterTarget, {
    seed: 67, range: sec(1.337, 3.611), encoding: "wav-pcm24",
  });
  assert(renamedPartial.cache.hits.includes(rootKey));
  assert.equal(renamedPartial.nativePcmHash, baselinePartial.nativePcmHash);

  const rootFader = makeProject({
    ...baselineOptions, alias: "root-fader", rootGain: -5, rootPan: -0.35,
  });
  const rootFaderFullResult = await render(rootFader.authored, rootFader.masterTarget, { seed: 67 });
  const rootFaderPartial = await render(rootFader.authored, rootFader.rootTarget, {
    seed: 67, range: sec(1.337, 3.611),
  });
  assert(rootFaderPartial.cache.hits.includes(rootKey));
  assert.notEqual(rootFaderPartial.nativePcmHash, baselinePartial.nativePcmHash);
  const rootFaderFull = inspectWav(await readFile(rootFaderFullResult.path));
  const rootFaderWav = inspectWav(await readFile(rootFaderPartial.path));
  for (let channelIndex = 0; channelIndex < 2; channelIndex += 1) {
    assert.deepEqual(
      channel(rootFaderWav, channelIndex),
      channel(rootFaderFull, channelIndex).slice(64_176, 173_328),
    );
  }

  for (const changed of [
    makeProject({ ...baselineOptions, alias: "input-gain", firstGain: -4 }),
    makeProject({ ...baselineOptions, alias: "input-pan", firstPan: -0.2 }),
    makeProject({ ...baselineOptions, alias: "amount", amount: 0.4 }),
    makeProject({ ...baselineOptions, alias: "crossover", monoBelow: 900 }),
  ]) {
    const result = await render(changed.authored, changed.masterTarget, {
      seed: 67, range: sec(1.337, 3.611),
    });
    const key = result.cache.misses.find((entry) => entry.startsWith("checkpoint:"));
    assert(key);
    assert.notEqual(key, rootKey);
  }

  const seededRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-width-seed-store-"));
  const seeded = makeProject({
    ...baselineOptions, artifactRoot: seededRoot, alias: "seeded", seededSource: true,
  });
  await render(seeded.authored, seeded.masterTarget, { seed: 67 });
  const seededPartial = await render(seeded.authored, seeded.rootTarget, {
    seed: 67, range: sec(1.337, 3.611),
  });
  const seededKey = seededPartial.cache.hits.find((key) => key.startsWith("checkpoint:"));
  assert(seededKey);
  const changedSeed = await render(seeded.authored, seeded.masterTarget, {
    seed: 68, range: sec(1.337, 3.611),
  });
  const changedSeedKey = changedSeed.cache.misses.find((key) => key.startsWith("checkpoint:"));
  assert(changedSeedKey);
  assert.notEqual(changedSeedKey, seededKey);

  const stateless = makeProject({ ...baselineOptions, alias: "stateless", monoBelow: undefined });
  const statelessResult = await render(stateless.authored, stateless.masterTarget, {
    seed: 67, range: sec(1.337, 1.5),
  });
  assert(![...statelessResult.cache.hits, ...statelessResult.cache.misses]
    .some((key) => key.startsWith("checkpoint:")));
  assert.equal(statelessResult.temporalAccuracy.processedFrom.value, 0);

  for (const ineligible of [
    makeProject({ ...baselineOptions, alias: "child-effect", childEffect: true }),
    makeProject({ ...baselineOptions, alias: "root-effect", rootEffect: true }),
    makeProject({ ...baselineOptions, alias: "master-effect", masterEffect: true }),
    makeProject({ ...baselineOptions, alias: "duck", rootDuck: true }),
    makeProject({ ...baselineOptions, alias: "nested", nested: true }),
    makeProject({ ...baselineOptions, alias: "send", sendBranch: true }),
    makeProject({ ...baselineOptions, alias: "three", threeBranches: true }),
    makeProject({ ...baselineOptions, alias: "direct", directArrangement: true }),
    makeProject({ ...baselineOptions, alias: "long", long: true }),
  ]) {
    const result = await render(ineligible.authored, ineligible.masterTarget, {
      seed: 67, range: sec(1.337, 1.5),
    });
    assert(![...result.cache.hits, ...result.cache.misses]
      .some((key) => key.startsWith("checkpoint:")));
    assert.equal(result.temporalAccuracy.processedFrom.value, 0);
  }

  const coldRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-width-cold-store-"));
  const cold = makeProject({ ...baselineOptions, artifactRoot: coldRoot, alias: "cold" });
  const coldPartial = await render(cold.authored, cold.masterTarget, {
    seed: 67, range: sec(1.337, 3.611),
  });
  assert(coldPartial.cache.misses.some((key) => key.startsWith("checkpoint:")));
  assert.equal(coldPartial.temporalAccuracy.processedFrom.value, 0);
  assert.equal(coldPartial.nativePcmHash, baselinePartial.nativePcmHash);

  const schemaRoot = resolve(sharedRoot, "cache/schema-2_28");
  const profile = (await readdir(schemaRoot)).find((name) => name.startsWith("profile-"));
  assert(profile);
  const states = resolve(schemaRoot, profile, "states");
  const digest = rootKey.slice("checkpoint:sha256:".length);
  const checkpointObject = resolve(states, digest);
  const abandoned = resolve(states, `.${digest}.tmp-abandoned`);
  await mkdir(abandoned);
  await writeFile(resolve(abandoned, "partial"), "not published");
  const forgedState = JSON.parse(await readFile(resolve(checkpointObject, "state.json"), "utf8"));
  forgedState.state.lowSideBits = "00";
  const stateBytes = Buffer.from(`${JSON.stringify(forgedState)}\n`);
  const forgedManifest = JSON.parse(await readFile(resolve(checkpointObject, "manifest.json"), "utf8"));
  forgedManifest.stateHash = `sha256:${createHash("sha256").update(stateBytes).digest("hex")}`;
  forgedManifest.stateBytes = stateBytes.length;
  await writeFile(resolve(checkpointObject, "state.json"), stateBytes);
  await writeFile(resolve(checkpointObject, "manifest.json"), `${canonicalStringify(forgedManifest)}\n`);
  const repaired = await render(baseline.authored, baseline.masterTarget, {
    seed: 67, range: sec(1.337, 3.611), encoding: "wav-pcm24",
  });
  assert(repaired.cache.misses.includes(rootKey));
  assert(repaired.diagnostics.some((diagnostic) =>
    diagnostic.code === "CACHE_CORRUPT" && diagnostic.details?.cacheKey === rootKey));
  assert.equal(repaired.temporalAccuracy.processedFrom.value, 0);
  assert.equal(repaired.nativePcmHash, baselinePartial.nativePcmHash);
  assert(!(await readdir(states)).includes(`.${digest}.tmp-abandoned`));
  const reused = await render(baseline.authored, baseline.rootTarget, {
    seed: 67, range: sec(1.337, 3.611), quality: "final",
  });
  assert(reused.cache.hits.includes(rootKey));
  assert.equal(reused.nativePcmHash, baselinePartial.nativePcmHash);

  const raceRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-width-race-store-"));
  const raced = makeProject({ ...baselineOptions, artifactRoot: raceRoot, alias: "race" });
  const raceResults = await Promise.all([
    render(raced.authored, raced.rootTarget, { seed: 67, range: sec(1.337, 3.611) }),
    render(raced.authored, raced.masterTarget, {
      seed: 67, range: sec(1.337, 3.611), encoding: "wav-pcm24",
    }),
  ]);
  const raceKeys = raceResults.map((result) => [...result.cache.hits, ...result.cache.misses]
    .find((key) => key.startsWith("checkpoint:")));
  assert.deepEqual(raceKeys, [rootKey, rootKey]);
  assert.equal(raceResults.filter((result) => result.cache.misses.includes(rootKey)).length, 1);
  assert.equal(raceResults.filter((result) => result.cache.hits.includes(rootKey)).length, 1);
  assert.equal(raceResults[0]!.nativePcmHash, raceResults[1]!.nativePcmHash);

  assert.equal(baselineFull.frames, 192_000);
});

test("WAV registry import and immutable sample transforms use decoded PCM", async () => {
  const sourceRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-asset-source-"));
  const sourceResult = await render(standalone(sine(hz(300)).gain(dB(-9)), { duration: sec(0.1), executionContext: { projectRoot: sourceRoot } }), "master");
  const assetRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-asset-project-"));
  const entry = await registry(assetRoot).import(sourceResult.path, { as: "tones/source" });
  assert.equal(entry.channels, 2); assert.equal(entry.sampleRate, 48_000); assert.equal(entry.frames, 4_800);
  const transformed = sample("tones/source").slice(sec(0.02, 0.07)).reverse().fade({ in: ms(5), out: ms(5) }).id("sample-tone");
  const projectedCold = await estimate(standalone(transformed, { executionContext: { projectRoot: assetRoot } }), "master");
  assert.equal(projectedCold.cacheHits, 0);
  assert.equal(projectedCold.cacheMisses, 2);
  assert.equal(projectedCold.audioSecondsToProcess, 0.05);
  const result = await render(standalone(transformed, { executionContext: { projectRoot: assetRoot } }), "master");
  const decodedKey = `decoded-asset:${assetObjectHash(entry)}`;
  assert(result.cache.misses.includes(decodedKey));
  const wav = inspectWav(await readFile(result.path));
  assert.equal(wav.frames, 2_400);
  assert.equal(channel(wav)[wav.frames - 1], 0);
  const projectedReuse = await estimate(
    standalone(transformed, { executionContext: { projectRoot: assetRoot } }),
    "master",
    { encoding: "wav-pcm24" },
  );
  assert.equal(projectedReuse.cacheHits, 1);
  assert.equal(projectedReuse.cacheMisses, 1);
  const reused = await render(
    standalone(transformed, { executionContext: { projectRoot: assetRoot } }),
    "master",
    { encoding: "wav-pcm24" },
  );
  assert.equal(reused.cached, false, "a dependency hit is not a whole-target hit");
  assert(reused.cache.hits.includes(decodedKey));
  assert(reused.cache.misses.includes(`render:${reused.renderHash}`));
  assert.equal(reused.nativePcmHash, result.nativePcmHash,
    "decoded reuse must preserve the pre-encoding native PCM");

  const schemaRoot = resolve(assetRoot, ".audio/cache/schema-2_28");
  const profile = (await readdir(schemaRoot)).find((name) => name.startsWith("profile-"));
  assert(profile);
  const decodedObject = resolve(schemaRoot, profile, "assets", assetObjectHash(entry).slice("sha256:".length));
  await writeFile(resolve(decodedObject, "native.pcm"), "broken");
  const repairedPcm = await render(
    standalone(transformed, { executionContext: { projectRoot: assetRoot } }),
    "master",
    { quality: "final" },
  );
  assert.equal(repairedPcm.cached, false);
  assert(repairedPcm.cache.misses.includes(decodedKey));
  assert.equal(repairedPcm.nativePcmHash, result.nativePcmHash);
  assert(repairedPcm.diagnostics.some((diagnostic) =>
    diagnostic.code === "CACHE_CORRUPT" && diagnostic.details?.cacheKey === decodedKey));

  await writeFile(resolve(decodedObject, "manifest.json"), "{}");
  const repairedManifest = await render(
    standalone(transformed, { executionContext: { projectRoot: assetRoot } }),
    "master",
    { intent: "analysis" },
  );
  assert.equal(repairedManifest.cached, false);
  assert(repairedManifest.cache.misses.includes(decodedKey));
  assert.equal(repairedManifest.nativePcmHash, result.nativePcmHash);
  assert(repairedManifest.diagnostics.some((diagnostic) => diagnostic.code === "CACHE_CORRUPT"));
});

test("short WAV convolution is causal, stereo, linearly mixed, tailed, transformed, and replayable", async () => {
  const sourceRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-ir-source-"));
  const stereoImpulse = mix(
    pan(impulse(), bipolar(-1), { law: "linear" }),
    pan(delay(impulse(), { time: ms(2), feedback: norm(0) }), bipolar(1), { law: "linear" }),
  );
  const irResult = await render(standalone(stereoImpulse, {
    duration: sec(0.01), executionContext: { projectRoot: sourceRoot },
  }), "master");
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-convolve-"));
  const impulseEntry = await registry(root).import(irResult.path, { as: "irs/stereo" });

  const dryInput = impulse().id("convolution-input");
  const wetNode = convolve(dryInput, sample("irs/stereo"), { mix: norm(1) }).id("convolution-wet");
  const output = wetNode.mul(1).id("convolution-output");
  const authored = standalone(output, {
    duration: sec(0.01), executionContext: { projectRoot: root },
  });
  const [inputResult, wetResult, outputResult, busResult, masterResult] = await Promise.all([
    render(authored, "convolution-input"),
    render(authored, "convolution-wet"),
    render(authored, "convolution-output"),
    render(authored, "main"),
    render(authored, "master"),
  ]);
  const decodedKey = `decoded-asset:${assetObjectHash(impulseEntry)}`;
  assert.ok(!inputResult.cache.misses.includes(decodedKey) && !inputResult.cache.hits.includes(decodedKey),
    "the dry input must not decode downstream convolution assets");
  const dependentResults = [wetResult, outputResult, busResult, masterResult];
  assert.equal(dependentResults.filter((result) => result.cache.misses.includes(decodedKey)).length, 1,
    "concurrent convolution targets must converge on one decoded-asset publisher");
  assert.equal(dependentResults.filter((result) => result.cache.hits.includes(decodedKey)).length, 3);
  const [irWav, inputWav, wetWav] = await Promise.all([
    readFile(irResult.path).then(inspectWav),
    readFile(inputResult.path).then(inspectWav),
    readFile(wetResult.path).then(inspectWav),
  ]);
  assert.deepEqual(
    [irWav.frames, inputWav.frames, wetWav.frames],
    [480, 480, 959],
    "a 480-frame wet impulse contributes exactly 479 tail frames",
  );
  assert(wetResult.latency.frames === 0);
  assert.deepEqual(channel(wetWav, 0).slice(0, irWav.frames), channel(irWav, 0));
  assert.deepEqual(channel(wetWav, 1).slice(0, irWav.frames), channel(irWav, 1));
  assert.equal(channel(wetWav, 0)[96], 0, "the delayed right impulse must not crossfeed left");
  assert.equal(channel(wetWav, 1)[0], 0, "the direct left impulse must not crossfeed right");
  assert(channel(wetWav, 0).slice(irWav.frames).every((value) => value === 0));
  assert(channel(wetWav, 1).slice(irWav.frames).every((value) => value === 0));
  assert.deepEqual(
    [outputResult.nativePcmHash, busResult.nativePcmHash, masterResult.nativePcmHash],
    [wetResult.nativePcmHash, wetResult.nativePcmHash, wetResult.nativePcmHash],
    "root, bus, and master must propagate only the reachable convolution tail",
  );

  const [dryResult, blendResult] = await Promise.all([
    render(standalone(convolve(impulse(), sample("irs/stereo"), { mix: norm(0) }), {
      duration: sec(0.01), executionContext: { projectRoot: root },
    }), "master"),
    render(standalone(convolve(impulse(), sample("irs/stereo"), { mix: norm(0.25) }), {
      duration: sec(0.01), executionContext: { projectRoot: root },
    }), "master"),
  ]);
  assert.equal(dryResult.nativePcmHash, inputResult.nativePcmHash, "mix zero is bit-exact bypass");
  const dryWav = inspectWav(await readFile(dryResult.path));
  const blendWav = inspectWav(await readFile(blendResult.path));
  assert.deepEqual([dryWav.frames, blendWav.frames], [480, 959]);
  for (let channelIndex = 0; channelIndex < 2; channelIndex += 1) {
    const dry = channel(dryWav, channelIndex);
    const wet = channel(wetWav, channelIndex);
    const blend = channel(blendWav, channelIndex);
    for (let frame = 0; frame < blend.length; frame += 1) {
      const expected = (dry[frame] ?? 0) * 0.75 + wet[frame]! * 0.25;
      assert(Math.abs(blend[frame]! - expected) < 1e-7);
    }
  }

  // Three targets share the same structural root. Every named output
  // needs a stable manifest, regardless of which request completed last.
  const targets = [["convolution-output", outputResult], ["main", busResult], ["master", masterResult]] as const;
  assert.equal(new Set(targets.map(([, result]) => result.renderHash)).size, targets.length);
  for (const [target, result] of targets) {
    assert.equal(JSON.parse(await readFile(result.manifestPath, "utf8")).target, target);
    const replay = await render(authored, target);
    assert(replay.cached);
    assert.equal(replay.renderHash, result.renderHash);
    assert.equal(replay.nativePcmHash, wetResult.nativePcmHash);
  }

  // Automatic tails need the impulse length during planning. For a fixed
  // tail a warm request verifies only the complete rendered object.
  assert.equal((await estimate(authored, "master")).cacheHits, 2);
  for (const tail of ["truncate" as const, ms(5)]) {
    const rendered = await render(authored, "master", { tail });
    const wav = inspectWav(await readFile(rendered.path));
    for (const ch of [0, 1]) {
      assert.deepEqual(channel(wav, ch), channel(wetWav, ch).slice(0, wav.frames));
    }
    const plan = await estimate(authored, "master", { tail });
    assert.equal(plan.cacheHits, 1);
    assert.equal(plan.cacheMisses, 0);
    assert.equal(plan.audioSecondsToProcess, 0);
    const replay = await render(authored, "master", { tail });
    assert.deepEqual(replay.cache.hits, ["render:" + rendered.renderHash]);
  }

  const replayStart = 77;
  const partial = inspectWav(await readFile((await render(authored, "convolution-wet", {
    range: sec(replayStart / 48_000, 0.01), tail: "auto",
  })).path));
  assert.equal(partial.frames, wetWav.frames - replayStart);
  for (let channelIndex = 0; channelIndex < 2; channelIndex += 1) {
    assert.deepEqual(channel(partial, channelIndex), channel(wetWav, channelIndex).slice(replayStart));
  }

  const transformed = standalone(convolve(
    impulse(), sample("irs/stereo").slice(sec(0, 0.005)).reverse(),
  ), { duration: sec(0.01), executionContext: { projectRoot: root } });
  const transformedFirst = await render(transformed, "master", { sampleRate: 96_000 });
  const transformedSecond = await render(transformed, "master", { sampleRate: 96_000 });
  assert.equal(inspectWav(await readFile(transformedFirst.path)).frames, 1_439);
  assert.equal(transformedFirst.nativePcmHash, transformedSecond.nativePcmHash);
  assert.equal(transformedFirst.encodedFileHash, transformedSecond.encodedFileHash);

  const longIr = await render(standalone(stereoImpulse, {
    duration: sec(0.05), executionContext: { projectRoot: sourceRoot },
  }), "master");
  await registry(root).import(longIr.path, { as: "irs/too-long" });
  await assert.rejects(
    () => render(standalone(convolve(impulse(), sample("irs/too-long")), {
      duration: sec(0.01), executionContext: { projectRoot: root },
    }), "master"),
    (error: unknown) => error instanceof Error && "code" in error && error.code === "RESOURCE_LIMIT",
  );
});

test("native validation rejects an unbound voice control", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-control-"));
  const source = sine(hz(100)).mul(env.exp({ from: norm(1), to: norm(0), time: ms(20) }));
  await assert.rejects(() => render(standalone(source, { duration: sec(0.05), executionContext: { projectRoot: root } }), "master"), (error: unknown) => error instanceof Error && "code" in error && error.code === "UNBOUND_VOICE_CONTROL");
});

test("every exported Milestone 3 built-in lowers to a native-accepted voice template", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-instruments-"));
  const instruments = [
    subtractive({ oscillators: [{ wave: "saw", detune: cents(7) }], filter: { cutoff: hz(1200) } }),
    perc({ body: { type: "sine", tune: hz(100), decay: ms(80) } }),
    kick808(), kick909(), snare909(), hat(), subBass(),
  ];
  for (const source of instruments) {
    const result = await build(standalone(note("C4").sound(source), { executionContext: { projectRoot: root } }));
    assert.equal(result.ok, true);
  }
});

test("gated percussion retires at the source decay threshold before note-off", async () => {
  const projectRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-decay-"));
  const brush = perc({ noise: { type: "pink", decay: ms(32), filter: { frequency: hz(4200) } } });
  const piece = standalone(s(brush).pattern("x").id("brush"), { executionContext: { projectRoot } });
  for (const sampleRate of [44_100, 48_000, 96_000] as const) {
    const { path } = await render(piece, "master", { range: sec(0, 0.4), sampleRate });
    const samples = channel(inspectWav(await readFile(path)));
    // No earlier gate release clips this interval. exp(-age / 32 ms)
    // first reaches the -80 dB cutoff at this frame for all three rates.
    const stop = Math.ceil(0.032 * Math.log(10_000) * sampleRate);
    assert.ok(samples.length > stop);
    assert.notEqual(samples[stop - 1], 0);
    assert.ok(samples.subarray(stop).every(value => value === 0));
  }
});

test("a per-event parameter binding is audible through the whole pipeline", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-parameters-"));
  const context = { projectRoot: root };
  // One instrument, one parameter, two notes that differ in nothing else.
  const lead = instrument((voice) => svf12(saw(voice.note), { mode: "lowpass", cutoff: voice.param("cutoff"), q: q(4) }), {
    parameters: [{ name: "cutoff", default: hz(600), min: hz(80), max: hz(12_000) }],
  }).voices(2).id("lead");
  const twoNotes = (values: readonly Hz[]) =>
    notes(["A3"], { duration: beats(1) }).sound(lead).fast(2).set("cutoff", seq<Hz>(...values));

  const bound = await render(standalone([twoNotes([hz(300), hz(5_000)]).id("bound")], { executionContext: context }), "master");
  const wav = inspectWav(await readFile(bound.path));
  const values = channel(wav);
  // One beat at 120 BPM is 24,000 frames; the two notes start at beats 0 and 2.
  const closed = values.slice(0, 24_000);
  const open = values.slice(48_000, 72_000);
  // The pitch is unchanged. Measure wanted harmonic energy rather than the
  // extra zero crossings produced by the old aliased oscillator.
  const upperRatio = (samples: Float32Array): number => {
    const settled = samples.subarray(4_800, 24_000);
    const upper = Array.from({ length: 21 }, (_, index) =>
      toneAmplitude(settled, wav.sampleRate, 220 * (index + 10)) ** 2).reduce((sum, value) => sum + value, 0);
    return upper / toneAmplitude(settled, wav.sampleRate, 220) ** 2;
  };
  assert(upperRatio(open) > 10 * upperRatio(closed), "opening the cutoff adds at least 10 dB of wanted upper-harmonic energy");

  // Binding both events to one value makes the two notes identical again, so
  // the difference above is the parameter and not the voice or the position.
  const flat = await render(standalone([twoNotes([hz(300), hz(300)]).id("flat")], { executionContext: context }), "master");
  const flatValues = channel(inspectWav(await readFile(flat.path)));
  assert.deepEqual(flatValues.slice(0, 24_000), flatValues.slice(48_000, 72_000));

  // Rebinding is what moves the render: the same program is deterministic.
  const again = await render(standalone([twoNotes([hz(300), hz(5_000)]).id("bound")], { executionContext: context }), "master");
  assert.equal(again.nativePcmHash, bound.nativePcmHash);
  assert.notEqual(flat.nativePcmHash, bound.nativePcmHash);

  // An unbound event falls back to the declared default, which is a third sound.
  const defaulted = await render(standalone([notes(["A3"], { duration: beats(1) }).sound(lead).fast(2).id("default")], { executionContext: context }), "master");
  assert.notEqual(defaulted.nativePcmHash, bound.nativePcmHash);
  assert.notEqual(defaulted.nativePcmHash, flat.nativePcmHash);
});

test("an archetype parameter is a real binding, audible through the whole pipeline", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-archetype-"));
  const context = { projectRoot: root };
  // The archetype declares its own surface; nothing here reaches inside it.
  const drum = kick808({ decay: ms(200) }).voices(2).id("drum");
  const twoHits = (values: readonly Hz[]) =>
    s(drum).pattern("x ~ x ~").set("tune", seq<Hz>(...values)).id("drum-part");

  const bound = await render(standalone([twoHits([hz(40), hz(160)])], { executionContext: context }), "master");
  const wav = inspectWav(await readFile(bound.path));
  const values = channel(wav);
  // One beat at 120 BPM is 24,000 frames; the hits land on beats 0 and 2.
  const low = values.slice(2_000, 20_000);
  const high = values.slice(50_000, 68_000);
  assert(estimatedFrequency(high, wav.sampleRate) > estimatedFrequency(low, wav.sampleRate) * 2);

  // Two hits bound to one tune are identical again, so the difference above is
  // the parameter rather than the voice slot or the position in the bar.
  const flat = await render(standalone([twoHits([hz(40), hz(40)])], { executionContext: context }), "master");
  const flatValues = channel(inspectWav(await readFile(flat.path)));
  assert.deepEqual(flatValues.slice(0, 24_000), flatValues.slice(48_000, 72_000));
  assert.notEqual(flat.nativePcmHash, bound.nativePcmHash);

  // A drive of zero is exactly no saturation, so `subBass()` at its declared
  // default is bit-identical to the same voice with the shaper doing nothing.
  const quiet = await render(standalone([note("C2", { duration: beats(1) }).sound(subBass().id("sub")).id("sub-part")], { executionContext: context }), "master");
  const driven = await render(standalone([note("C2", { duration: beats(1) }).sound(subBass({ drive: norm(0.5) }).id("sub")).id("sub-part")], { executionContext: context }), "master");
  assert.notEqual(quiet.nativePcmHash, driven.nativePcmHash);
});

test("variant and bank selectors are audible through TypeScript, canonical IR, and native WAV", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-selectors-"));
  const context = { projectRoot: root };
  const variants = s(kick808().voices(2).id("variant-kick"))
    .pattern("x:tight-club ~ x:long-boom ~")
    .id("variant-part");
  const rendered = await render(standalone(variants, { executionContext: context }), "master");
  const wav = inspectWav(await readFile(rendered.path));
  const values = channel(wav);
  assert.notDeepEqual(values.slice(0, 24_000), values.slice(48_000, 72_000));

  // Exact origin replay must preserve a selected preset just like an explicit
  // `.set()` binding: this one-second boundary is the second variant's onset.
  const partial = await render(standalone(variants, { executionContext: context }), "master", { range: sec(1, 1.5) });
  assert.deepEqual(channel(inspectWav(await readFile(partial.path))), values.slice(48_000, 72_000));

  const sources = bank({
    hat: hat({ decay: ms(45) }).id("bank-hat"),
    kick: kick808({ decay: ms(120) }).id("bank-kick"),
  });
  const selected = await render(standalone(
    s(sources).pattern("x:kick x:hat x:kick x:hat").id("bank-part"),
    { executionContext: context },
  ), "master");
  const flat = await render(standalone(
    s(sources).pattern("x:kick x:kick x:kick x:kick").id("bank-part-flat"),
    { executionContext: context },
  ), "master");
  assert.notEqual(selected.nativePcmHash, flat.nativePcmHash);
});

test("reusable sections render through ordered instances and exact partial replay", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-arrangement-"));
  const pulse = s(instrument((voice) => sine(voice.note).gain(dB(-12))).id("section-synth"))
    .pattern("x ~")
    .id("section-pulse");
  const verse = section("verse", { length: bars(1), layers: [pulse] });
  const song = arrange(verse.repeat(2)).id("song");
  const authored = project({
    arrangement: song,
    master: master({ input: bus({ id: "main", input: song }) }),
    executionContext: { projectRoot: root },
  });
  const full = inspectWav(await readFile((await render(authored, "master")).path));
  assert.equal(full.frames, 192_000);
  const values = channel(full);
  assert.deepEqual(values.slice(0, 96_000), values.slice(96_000, 192_000));
  const partial = inspectWav(await readFile((await render(authored, "master", { range: sec(2, 4) })).path));
  assert.deepEqual(channel(partial), values.slice(96_000, 192_000));
});

test("authored bus gain and stereo balance are audible and preserve exact partial replay", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-routing-"));
  const tone = s(instrument((voice) => sine(voice.note).gain(dB(-12))).id("route-synth"))
    .pattern("x")
    .id("route-tone");
  const song = arrange(section("route-section", { length: beats(1), layers: [tone] })).id("route-song");
  const routed = (id: string, gainDb: number, balance: number, ceilingDbtp?: number) => project({
    arrangement: song,
    master: master({
      input: bus({ id, input: song, gain: dB(gainDb), pan: bipolar(balance) }),
      ...(ceilingDbtp === undefined ? {} : { ceiling: dbtp(ceilingDbtp) }),
    }),
    executionContext: { projectRoot: root },
  });

  const [unity, attenuated, hardLeft, hardRight] = await Promise.all([
    render(routed("unity", 0, 0), "master"),
    render(routed("attenuated", -12, 0), "master"),
    render(routed("left", 0, -1), "master"),
    render(routed("right", 0, 1), "master"),
  ]);
  assert.notEqual(unity.nativePcmHash, attenuated.nativePcmHash);
  const unityPeak = unity.measurements.peak.sample.value!.value;
  const attenuatedPeak = attenuated.measurements.peak.sample.value!.value;
  assert(Math.abs((unityPeak - attenuatedPeak) - 12) < 0.01);

  const leftWav = inspectWav(await readFile(hardLeft.path));
  const rightWav = inspectWav(await readFile(hardRight.path));
  const maximum = (values: Float32Array) => values.reduce((peak, value) => Math.max(peak, Math.abs(value)), 0);
  assert(maximum(channel(leftWav, 0)) > 0);
  assert(maximum(channel(leftWav, 1)) < 1e-7);
  assert(maximum(channel(rightWav, 0)) < 1e-7);
  assert(maximum(channel(rightWav, 1)) > 0);

  const full = inspectWav(await readFile(attenuated.path));
  const partial = inspectWav(await readFile((await render(routed("attenuated", -12, 0), "master", {
    range: sec(0.125, 0.375),
  })).path));
  for (let channelIndex = 0; channelIndex < full.channels; channelIndex += 1) {
    assert.deepEqual(channel(partial, channelIndex), channel(full, channelIndex).slice(6_000, 18_000));
  }

  const constrained = await render(routed("constrained", 0, 0, -40), "master");
  assert.equal(constrained.nativePcmHash, unity.nativePcmHash, "an authored master ceiling must not process PCM");
  assert.equal((constrained.diagnostics[0] as { code?: string } | undefined)?.code, "MASTER_CONSTRAINT_VIOLATION");
});

test("static bus width is exact, frequency-selective, tap-aware, target-aware, and seekable", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-width-"));
  const low = notes(["A3"], { duration: beats(4) })
    .sound(instrument((voice) => sine(voice.note).gain(dB(-18))).id("width-low-synth"))
    .id("width-low-tone");
  const high = notes(["A7"], { duration: beats(4) })
    .sound(instrument((voice) => sine(voice.note).gain(dB(-18))).id("width-high-synth"))
    .id("width-high-tone");
  const song = arrange(section("width-section", { length: beats(4), layers: [low, high] })).id("width-song");
  const authored = (amount?: number, monoBelow?: number) => {
    const image = bus({
      id: "width-image",
      input: [
        bus({ id: "width-low", input: low, pan: bipolar(-1) }),
        bus({ id: "width-high", input: high, pan: bipolar(1) }),
      ],
    });
    return project({
      arrangement: song,
      master: master({
        input: amount === undefined
          ? image
          : image.width(norm(amount), monoBelow === undefined ? {} : { monoBelow: hz(monoBelow) }),
      }),
      executionContext: { projectRoot: root },
    });
  };

  const [plainResult, identityResult, monoResult, halfResult, crossoverResult] = await Promise.all([
    render(authored(), "master"),
    render(authored(1), "master"),
    render(authored(0), "master"),
    render(authored(0.5), "master"),
    render(authored(1, 1_000), "width-image"),
  ]);
  assert.equal(identityResult.nativePcmHash, plainResult.nativePcmHash, "norm(1) must be sample-exact identity");
  const plain = inspectWav(await readFile(plainResult.path));
  const mono = inspectWav(await readFile(monoResult.path));
  const half = inspectWav(await readFile(halfResult.path));
  const plainLeft = channel(plain, 0); const plainRight = channel(plain, 1);
  const monoLeft = channel(mono, 0); const monoRight = channel(mono, 1);
  const halfLeft = channel(half, 0); const halfRight = channel(half, 1);
  assert.deepEqual(monoLeft, monoRight, "norm(0) must produce exact dual mono");
  for (let frame = 0; frame < plain.frames; frame += 1) {
    const mid = (plainLeft[frame]! + plainRight[frame]!) * 0.5;
    const side = (plainLeft[frame]! - plainRight[frame]!) * 0.5;
    assert.equal(halfLeft[frame], Math.fround(mid + 0.5 * side));
    assert.equal(halfRight[frame], Math.fround(mid - 0.5 * side));
  }

  const crossed = inspectWav(await readFile(crossoverResult.path));
  const start = 24_000; const end = 72_000;
  const plainSide = Float32Array.from(plainLeft.slice(start, end), (left, index) =>
    (left - plainRight[start + index]!) * 0.5);
  const crossedLeft = channel(crossed, 0); const crossedRight = channel(crossed, 1);
  const crossedSide = Float32Array.from(crossedLeft.slice(start, end), (left, index) =>
    (left - crossedRight[start + index]!) * 0.5);
  const lowRatio = toneAmplitude(crossedSide, crossed.sampleRate, 220)
    / toneAmplitude(plainSide, plain.sampleRate, 220);
  const highRatio = toneAmplitude(crossedSide, crossed.sampleRate, 3_520)
    / toneAmplitude(plainSide, plain.sampleRate, 3_520);
  assert(lowRatio < 0.3, `low side should be removed below crossover, got ${lowRatio}`);
  assert(highRatio > 0.8, `high side should remain wide above crossover, got ${highRatio}`);
  for (let frame = start; frame < end; frame += 1) {
    const plainMid = Math.fround((plainLeft[frame]! + plainRight[frame]!) * 0.5);
    const crossedMid = Math.fround((crossedLeft[frame]! + crossedRight[frame]!) * 0.5);
    assert(Math.abs(crossedMid - plainMid) < 2e-8, "monoBelow must not filter the mid path");
  }
  const partial = inspectWav(await readFile((await render(authored(1, 1_000), "width-image", {
    range: sec(0.5, 1.5),
  })).path));
  assert.deepEqual(channel(partial, 0), crossedLeft.slice(24_000, 72_000));
  assert.deepEqual(channel(partial, 1), crossedRight.slice(24_000, 72_000));

  const dynamics = compressor({
    threshold: dbfs(-30), ratio: ratio(8), attack: ms(0), release: ms(0), detector: "peak",
  }).id("width-order-compressor");
  const chained = (withWidth: boolean) => {
    const image = bus({
      id: "width-chain-image",
      input: [
        bus({ id: "width-chain-low", input: low, pan: bipolar(-1) }),
        bus({ id: "width-chain-high", input: high, pan: bipolar(1) }),
      ],
      chain: [dynamics],
    });
    return project({
      arrangement: song,
      master: master({ input: withWidth ? image.width(norm(0)) : image }),
      executionContext: { projectRoot: root },
    });
  };
  const [compressedResult, compressedMonoResult] = await Promise.all([
    render(chained(false), "width-chain-image"),
    render(chained(true), "width-chain-image"),
  ]);
  const compressed = inspectWav(await readFile(compressedResult.path));
  const compressedMono = inspectWav(await readFile(compressedMonoResult.path));
  const compressedLeft = channel(compressed, 0); const compressedRight = channel(compressed, 1);
  const compressedMonoLeft = channel(compressedMono, 0); const compressedMonoRight = channel(compressedMono, 1);
  for (let frame = 0; frame < compressed.frames; frame += 1) {
    const expected = Math.fround((compressedLeft[frame]! + compressedRight[frame]!) * 0.5);
    assert.equal(compressedMonoLeft[frame], expected, "width must follow the bus chain");
    assert.equal(compressedMonoRight[frame], expected, "width must follow the bus chain");
  }

  const detectorPattern = s(kick808({ decay: ms(60) }).id("width-order-detector-voice"))
    .pattern("x ~ x ~")
    .id("width-order-detector");
  const duckSong = arrange(section("width-order-section", {
    length: beats(4), layers: [low, high, detectorPattern],
  })).id("width-order-song");
  const ducked = (withWidth: boolean) => {
    const detectorBus = bus({ id: "width-order-detector-bus", input: detectorPattern });
    const program = bus({
      id: "width-order-program",
      input: [
        bus({ id: "width-order-low", input: low, pan: bipolar(-1) }),
        bus({ id: "width-order-high", input: high, pan: bipolar(1) }),
      ],
    }).duck(detectorBus, {
      amount: dB(-12), attack: ms(0), release: ms(120), detector: "peak",
    });
    return project({
      arrangement: duckSong,
      master: master({
        input: bus({
          id: "width-order-main",
          input: [detectorBus, withWidth ? program.width(norm(1), { monoBelow: hz(1_000) }) : program],
        }),
      }),
      executionContext: { projectRoot: root },
    });
  };
  const [duckOnlyResult, duckWidthResult] = await Promise.all([
    render(ducked(false), "width-order-program"),
    render(ducked(true), "width-order-program"),
  ]);
  const duckOnly = inspectWav(await readFile(duckOnlyResult.path));
  const duckWidth = inspectWav(await readFile(duckWidthResult.path));
  const duckLeft = channel(duckOnly, 0); const duckRight = channel(duckOnly, 1);
  const duckWidthLeft = channel(duckWidth, 0); const duckWidthRight = channel(duckWidth, 1);
  const alpha = 1 - Math.exp(-2 * Math.PI * 1_000 / duckOnly.sampleRate);
  let referenceLowSide = 0;
  for (let frame = 0; frame < duckOnly.frames; frame += 1) {
    const mid = (duckLeft[frame]! + duckRight[frame]!) * 0.5;
    const side = (duckLeft[frame]! - duckRight[frame]!) * 0.5;
    referenceLowSide += alpha * (side - referenceLowSide);
    const retainedSide = side - referenceLowSide;
    assert(Math.abs(duckWidthLeft[frame]! - Math.fround(mid + retainedSide)) < 1e-7,
      "width crossover must follow duck gain");
    assert(Math.abs(duckWidthRight[frame]! - Math.fround(mid - retainedSide)) < 1e-7,
      "width crossover must follow duck gain");
  }

  const tapped = (preFader: boolean) => {
    const source = bus({ id: "width-tap-source", input: song, gain: dB(-6), pan: bipolar(-1) }).width(norm(0));
    const wet = send({ id: "width-tap-return", source, level: dB(0), preFader, chain: [] });
    return project({
      arrangement: song,
      master: master({ input: bus({ id: "width-tap-main", input: [source, wet] }) }),
      executionContext: { projectRoot: root },
    });
  };
  const [preResult, postResult] = await Promise.all([
    render(tapped(true), "width-tap-return"),
    render(tapped(false), "width-tap-return"),
  ]);
  const pre = inspectWav(await readFile(preResult.path));
  const post = inspectWav(await readFile(postResult.path));
  assert.deepEqual(channel(pre, 0), channel(pre, 1), "pre-fader sends include width before pan");
  assert(channel(post, 1).every((value) => Math.abs(value) < 1e-7), "post-fader sends include the source pan");
  assert(Math.abs((preResult.measurements.peak.sample.value!.value
    - postResult.measurements.peak.sample.value!.value) - 6) < 0.01,
  "pre-fader sends exclude source gain while post-fader sends include it");
});

test("playable layer taps render through two rooted submix buses", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-submixes-"));
  const low = s(instrument((voice) => sine(voice.note).gain(dB(-15))).id("submix-low-synth"))
    .pattern("x ~ ~ ~").id("submix-low");
  const high = s(instrument((voice) => sine(voice.note).gain(dB(-15))).id("submix-high-synth"))
    .pattern("~ ~ x ~").id("submix-high");
  const song = arrange(section("submix-section", { length: beats(4), layers: [low, high] })).id("submix-song");
  const lowBus = bus({ id: "low-bus", input: low, pan: bipolar(-1) });
  const highBus = bus({ id: "high-bus", input: high, pan: bipolar(1) });
  const authored = project({
    arrangement: song,
    master: master({ input: bus({ id: "main", input: [lowBus, highBus] }) }),
    executionContext: { projectRoot: root },
  });

  const [masterRender, lowRender, highRender] = await Promise.all([
    render(authored, "master"), render(authored, "low-bus"), render(authored, "high-bus"),
  ]);
  const masterWav = inspectWav(await readFile(masterRender.path));
  const lowWav = inspectWav(await readFile(lowRender.path));
  const highWav = inspectWav(await readFile(highRender.path));
  const maximum = (values: Float32Array) => values.reduce((peak, value) => Math.max(peak, Math.abs(value)), 0);
  assert(maximum(channel(lowWav, 0)) > 0 && maximum(channel(lowWav, 1)) < 1e-7);
  assert(maximum(channel(highWav, 0)) < 1e-7 && maximum(channel(highWav, 1)) > 0);
  assert(maximum(channel(masterWav, 0)) > 0 && maximum(channel(masterWav, 1)) > 0);
  const partial = inspectWav(await readFile((await render(authored, "master", { range: sec(0.5, 1.5) })).path));
  assert.deepEqual(channel(partial, 0), channel(masterWav, 0).slice(24_000, 72_000));
  assert.deepEqual(channel(partial, 1), channel(masterWav, 1).slice(24_000, 72_000));

  const analysis = await render(authored, "master", { intent: "analysis" });
  assert.deepEqual(analysis.analysisTaps.map((tap) => tap.address), [
    { kind: "playable-input", id: "submix-low", summingPoint: "low-bus", inputIndex: 0 },
    { kind: "bus", id: "low-bus" },
    { kind: "playable-input", id: "submix-high", summingPoint: "high-bus", inputIndex: 0 },
    { kind: "bus", id: "high-bus" },
    { kind: "bus-input", id: "low-bus", summingPoint: "main", inputIndex: 0 },
    { kind: "bus-input", id: "high-bus", summingPoint: "main", inputIndex: 1 },
    { kind: "bus", id: "main" },
    { kind: "bus-input", id: "main", summingPoint: "master", inputIndex: 0 },
    { kind: "master", id: "master" },
  ]);
  for (const tap of analysis.analysisTaps) {
    assert.match(tap.reportHash, /^sha256:[0-9a-f]{64}$/);
    assert.match(tap.measurementsHash, /^sha256:[0-9a-f]{64}$/);
    assert.equal(tap.measurements.detail, "full");
  }
  assert.deepEqual(analysis.analysisTaps[1]!.measurements, analysis.analysisTaps[4]!.measurements,
    "a child post-fader boundary must equal the exact branch entering its parent sum");
  assert.deepEqual(analysis.analysisTaps[3]!.measurements, analysis.analysisTaps[5]!.measurements);
  assert.deepEqual(analysis.analysisTaps[6]!.measurements, analysis.analysisTaps[7]!.measurements);
  assert.deepEqual(analysis.analysisTaps[8]!.measurements, analysis.measurements);

  const lowAnalysis = await render(authored, "low-bus", { intent: "analysis" });
  assert.deepEqual(lowAnalysis.analysisTaps.map((tap) => tap.address), [
    { kind: "playable-input", id: "submix-low", summingPoint: "low-bus", inputIndex: 0 },
    { kind: "bus", id: "low-bus" },
  ]);
  assert.deepEqual(lowAnalysis.analysisTaps[1]!.measurements, lowAnalysis.measurements);
  assert.notEqual(lowAnalysis.renderHash, analysis.renderHash);

  const warmAnalysis = await render(authored, "master", { intent: "analysis" });
  assert.equal(warmAnalysis.cached, true);
  assert.deepEqual(warmAnalysis.analysisTaps, analysis.analysisTaps);
  assert.equal(warmAnalysis.cache.misses.length, 0);
  assert.equal(warmAnalysis.cache.hits.filter((key) => key.startsWith("analysis-tap:")).length, 9);

  const inspection = await render(authored, "master", {
    range: sec(0.5, 1.5), intent: "inspection",
  });
  assert.equal(inspection.analysisTaps.length, 9);
  assert.notEqual(inspection.analysisTaps[0]!.tapHash, analysis.analysisTaps[0]!.tapHash);

  const corruptTap = analysis.analysisTaps[4]!;
  const schemaRoot = resolve(root, ".audio", "cache", "schema-2_28");
  const profile = (await readdir(schemaRoot)).find((name) => name.startsWith("profile-"));
  assert(profile);
  const reportPath = resolve(
    schemaRoot,
    profile,
    "analysis-taps",
    corruptTap.tapHash.slice("sha256:".length),
    "report.json",
  );
  await writeFile(reportPath, "corrupt");
  const repaired = await render(authored, "master", { intent: "analysis" });
  assert.equal(repaired.cached, false,
    "an internal report cannot be reconstructed from final PCM, so exact routing reruns");
  assert.deepEqual(repaired.analysisTaps, analysis.analysisTaps);
  assert(repaired.diagnostics.some((diagnostic) => diagnostic.code === "CACHE_CORRUPT"));

  const raceRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-submix-tap-race-"));
  const racedProject = project({
    arrangement: song,
    master: master({
      input: bus({
        id: "main",
        input: [
          bus({ id: "low-bus", input: low, pan: bipolar(-1) }),
          bus({ id: "high-bus", input: high, pan: bipolar(1) }),
        ],
      }),
    }),
    executionContext: { projectRoot: raceRoot },
  });
  const raced = await Promise.all(Array.from({ length: 4 }, () =>
    render(racedProject, "master", { intent: "analysis" })));
  assert.equal(raced.filter((result) => !result.cached).length, 1);
  assert.equal(raced.filter((result) => result.cached).length, 3);
  assert(raced.every((result) => result.analysisTaps.length === 9));
  assert.equal(new Set(raced.map((result) => result.renderHash)).size, 1);
  assert.equal(new Set(raced.flatMap((result) =>
    result.analysisTaps.map((tap) => tap.reportHash))).size, 9);
});

test("contributors queries immutable direct-input spectra without rendering", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-contributors-"));
  const low = notes(["A3"], { duration: beats(4) })
    .sound(instrument((voice) => sine(voice.note).gain(dB(-12))).id("contributors-low-synth"))
    .id("contributors-low");
  const high = notes(["A4"], { duration: beats(4) })
    .sound(instrument((voice) => sine(voice.note).gain(dB(-18))).id("contributors-high-synth"))
    .id("contributors-high");
  const song = arrange(section("contributors-section", { length: beats(4), layers: [low, high] }))
    .id("contributors-song");
  const lowBus = bus({ id: "contributors-low-bus", input: low });
  const highBus = bus({ id: "contributors-high-bus", input: high });
  const authored = project({
    arrangement: song,
    master: master({ input: bus({ id: "main", input: [lowBus, highBus] }) }),
    executionContext: { projectRoot: root },
  });
  const [analysis, lowRender, highRender] = await Promise.all([
    render(authored, "master", { intent: "analysis" }),
    render(authored, "contributors-low-bus"),
    render(authored, "contributors-high-bus"),
  ]);
  const band = hz(100, 1_000) as FrequencyBand;
  const result = await contributors(authored, {
    renderHash: analysis.renderHash,
    summingPoint: "main",
    band,
  });
  assert.equal(result.status, "ok", JSON.stringify(result));
  if (result.status !== "ok") assert.fail("contributors must resolve the recorded main sum");
  assert.deepEqual(result.value.map(({ node }) => node), ["contributors-low-bus", "contributors-high-bus"]);
  assert(result.value.every(({ method }) => method === "pre-sum-tap-energy"));
  assert(Math.abs(result.value.reduce((sum, contributor) => sum + contributor.energyShare.value, 0) - 1) < 1e-12);

  const pcmEnergy = async (path: string): Promise<number> => {
    const wav = inspectWav(await readFile(path));
    let energy = 0;
    for (let channelIndex = 0; channelIndex < wav.channels; channelIndex += 1) {
      for (const sample of channel(wav, channelIndex)) energy += sample * sample;
    }
    return energy;
  };
  const [lowEnergy, highEnergy] = await Promise.all([pcmEnergy(lowRender.path), pcmEnergy(highRender.path)]);
  const expectedLowShare = lowEnergy / (lowEnergy + highEnergy);
  assert(Math.abs(result.value[0]!.energyShare.value - expectedLowShare) < 1e-3,
    "spectral shares must agree with independent source-target PCM energy for in-band tones");
  assert(Math.abs(result.value[0]!.peakFrequency.value - 220) < 12);
  assert(Math.abs(result.value[1]!.peakFrequency.value - 440) < 12);

  for (const range of [sec(0.25, 1.25), beats(0.5, 2.5), bars(0, 0.25)]) {
    const ranged = await contributors(authored, {
      renderHash: analysis.renderHash,
      summingPoint: "main",
      band,
      range,
      method: "pre-sum-tap-energy",
    });
    assert.equal(ranged.status, "ok");
    if (ranged.status === "ok") {
      assert.deepEqual(ranged.value.map(({ node }) => node), ["contributors-low-bus", "contributors-high-bus"]);
      assert(Math.abs(ranged.value.reduce((sum, contributor) => sum + contributor.energyShare.value, 0) - 1) < 1e-12);
    }
  }

  const manifestBytes = await readFile(result.analysisManifestPath, "utf8");
  const analysisManifest = JSON.parse(manifestBytes) as {
    schemaVersion: string;
    queryHash: string;
    method: string;
    identity: { renderHash: string; engineProfileHash: string; tapReferences: unknown[]; value: unknown };
  };
  assert(manifestBytes.startsWith("{\"identity\":"));
  assert.equal(manifestBytes.trimEnd().split("\n").length, 1);
  assert.equal(analysisManifest.schemaVersion, "1");
  assert.equal(analysisManifest.method, "pre-sum-tap-energy");
  assert.equal(analysisManifest.identity.renderHash, analysis.renderHash);
  assert.match(analysisManifest.identity.engineProfileHash, /^sha256:[0-9a-f]{64}$/);
  assert.equal(analysisManifest.identity.tapReferences.length, 2);
  assert.deepEqual(analysisManifest.identity.value, result.value);
  assert.equal(
    result.analysisManifestPath.endsWith(`/${analysisManifest.queryHash.slice("sha256:".length)}.manifest.json`),
    true,
  );

  const masterResult = await contributors(authored, {
    renderHash: analysis.renderHash,
    summingPoint: "master",
    band,
  });
  assert.equal(masterResult.status, "ok");
  if (masterResult.status === "ok") {
    assert.deepEqual(masterResult.value.map(({ node, energyShare }) => ({ node, energyShare })), [
      { node: "main", energyShare: { unit: "norm", value: 1 } },
    ]);
  }
  const unknown = await contributors(authored, {
    renderHash: analysis.renderHash,
    summingPoint: "missing-bus",
    band,
  });
  assert.deepEqual(unknown, {
    status: "unavailable", value: null, reason: "node-not-reachable", diagnostics: [],
  });
  await assert.rejects(
    contributors(authored, { renderHash: analysis.renderHash, summingPoint: "main", band, range: sec(0, 3) }),
    (error: unknown) => error instanceof AudioCodeError && error.code === "ANALYSIS_RANGE_OUT_OF_BOUNDS",
  );

  const foreign = project({
    arrangement: song,
    master: master({ input: bus({ id: "main", input: [lowBus, highBus], gain: dB(-1) }) }),
    executionContext: { projectRoot: root },
  });
  await assert.rejects(
    contributors(foreign, { renderHash: analysis.renderHash, summingPoint: "main", band }),
    (error: unknown) => error instanceof AudioCodeError && error.code === "ANALYSIS_PROJECT_MISMATCH",
  );
  assert.equal((await render(authored, "master", { intent: "analysis" })).cached, true,
    "a project-context mismatch must not quarantine a valid render");

  const exported = await render(authored, "master", { intent: "export" });
  assert.deepEqual(await contributors(authored, {
    renderHash: exported.renderHash, summingPoint: "main", band,
  }), { status: "unavailable", value: null, reason: "tap-not-recorded", diagnostics: [] });
  const short = await render(authored, "master", { intent: "analysis", range: sec(0, 0.05) });
  assert.deepEqual(await contributors(authored, {
    renderHash: short.renderHash, summingPoint: "main", band,
  }), { status: "unavailable", value: null, reason: "insufficient-data", diagnostics: [] });

  const silentRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-contributors-silence-"));
  const silentA = s(instrument((voice) => sine(voice.note).gain(dB(-1_000))).id("contributors-silent-a-synth"))
    .pattern("x").id("contributors-silent-a");
  const silentB = s(instrument((voice) => sine(voice.note).gain(dB(-1_000))).id("contributors-silent-b-synth"))
    .pattern("x").id("contributors-silent-b");
  const silentSong = arrange(section("contributors-silent-section", {
    length: beats(1), layers: [silentA, silentB],
  })).id("contributors-silent-song");
  const silentProject = project({
    arrangement: silentSong,
    master: master({ input: bus({ id: "main", input: [silentA, silentB] }) }),
    executionContext: { projectRoot: silentRoot },
  });
  const silentRender = await render(silentProject, "master", { intent: "analysis" });
  assert.deepEqual(await contributors(silentProject, {
    renderHash: silentRender.renderHash, summingPoint: "main", band,
  }), { status: "unavailable", value: null, reason: "insufficient-data", diagnostics: [] });

  await assert.rejects(
    contributors(authored, null as never),
    (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_ANALYSIS_OPTIONS",
  );
  await assert.rejects(
    contributors(authored, {
      renderHash: analysis.renderHash,
      summingPoint: "main",
      band,
      range: { kind: "beat-range", start: null, end: null } as never,
    }),
    (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_TIME_RANGE",
  );

  const directTap = analysis.analysisTaps.find((tap) => tap.address.summingPoint === "main")!;
  const schemaRoot = resolve(root, ".audio", "cache", "schema-2_28");
  const profile = (await readdir(schemaRoot)).find((name) => name.startsWith("profile-"));
  assert(profile);
  const payloadPath = resolve(
    schemaRoot,
    profile,
    "analysis-taps",
    directTap.tapHash.slice("sha256:".length),
    "contributor-spectrum.f64le",
  );
  await writeFile(payloadPath, "corrupt");
  const corrupted = await contributors(authored, {
    renderHash: analysis.renderHash, summingPoint: "main", band,
  });
  assert.equal(corrupted.status, "unavailable");
  if (corrupted.status === "unavailable") {
    assert.equal(corrupted.reason, "tap-not-recorded");
    assert(corrupted.diagnostics.some((diagnostic) => diagnostic.code === "CACHE_CORRUPT"));
  }
  const repaired = await render(authored, "master", { intent: "analysis" });
  assert.equal(repaired.cached, false,
    "a corrupt direct-input spectrum forces exact routed re-execution rather than query-time rendering");
  assert.equal(repaired.nativePcmHash, analysis.nativePcmHash);
  assert.equal((await contributors(authored, {
    renderHash: repaired.renderHash, summingPoint: "main", band,
  })).status, "ok");

  // An intact spectrum is not sufficient if its parent render is damaged.
  const pcmPath = resolve(schemaRoot, profile, "renders", analysis.renderHash.slice("sha256:".length), "native.pcm");
  const pcm = await readFile(pcmPath);
  pcm[0] = pcm[0]! ^ 1;
  await writeFile(pcmPath, pcm);
  const damagedParent = await contributors(authored, {
    renderHash: analysis.renderHash, summingPoint: "main", band,
  });
  assert.equal(damagedParent.status, "unavailable");
  if (damagedParent.status === "unavailable") {
    assert.equal(damagedParent.reason, "tap-not-recorded");
    assert(damagedParent.diagnostics.some((diagnostic) => diagnostic.code === "CACHE_CORRUPT"));
  }
  const recovered = await render(authored, "master", { intent: "analysis" });
  assert.equal(recovered.cached, false);
  assert.equal(recovered.nativePcmHash, analysis.nativePcmHash);
  pcm[0] = pcm[0]! ^ 1;
  assert.deepEqual(await readFile(pcmPath), pcm);

  await rm(resolve(payloadPath, ".."), { recursive: true });
  const evicted = await contributors(authored, {
    renderHash: analysis.renderHash, summingPoint: "main", band,
  });
  assert.equal(evicted.status, "unavailable");
  if (evicted.status === "unavailable") {
    assert.equal(evicted.reason, "tap-not-recorded");
    assert.deepEqual(evicted.diagnostics.map(({ code }) => code), ["TAP_NOT_RECORDED"]);
  }
});

test("spectral overlap reuses immutable routed grids with factual min/max power", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-spectral-overlap-"));
  const playable = (id: string, pitchName: "A3" | "A4", gainDb: number) =>
    notes([pitchName], { duration: beats(1) })
      .sound(instrument((voice) => sine(voice.note).gain(dB(gainDb))).id(`${id}-synth`))
      .id(id);
  const sourcePattern = playable("overlap-source", "A3", -24);
  const loudPattern = playable("overlap-loud", "A3", -12);
  const quietPattern = playable("overlap-quiet", "A3", -18);
  const highPattern = playable("overlap-high", "A4", -12);
  const silentPattern = playable("overlap-silent", "A3", -1_000);
  const song = arrange(section("overlap-section", {
    length: beats(1),
    layers: [sourcePattern, loudPattern, quietPattern, highPattern, silentPattern],
  })).id("overlap-song");
  const sourceBus = bus({ id: "overlap-ambiguous-source-bus", input: sourcePattern });
  const wet = send({
    id: "overlap-source-return", source: sourceBus, level: dB(-12), preFader: false, chain: [],
  });
  const loudBus = bus({ id: "overlap-loud-bus", input: loudPattern });
  const quietBus = bus({ id: "overlap-quiet-bus", input: quietPattern });
  const highBus = bus({ id: "overlap-high-bus", input: highPattern });
  const silentBus = bus({ id: "overlap-silent-bus", input: silentPattern });
  const authored = project({
    arrangement: song,
    master: master({
      input: bus({ id: "main", input: [sourceBus, wet, loudBus, quietBus, highBus, silentBus] }),
    }),
    executionContext: { projectRoot: root },
  });
  const analysis = await render(authored, "master", { intent: "analysis" });
  const schemaRoot = resolve(root, ".audio", "cache", "schema-2_28");
  const profile = (await readdir(schemaRoot)).find((name) => name.startsWith("profile-"));
  assert(profile);
  const activeBand = (result: Awaited<ReturnType<typeof spectralOverlap>>) => {
    assert.equal(result.status, "ok", JSON.stringify(result));
    if (result.status !== "ok") assert.fail("spectral overlap must be available");
    const band = result.value.find((entry) => entry.band.low.value === 120 && entry.band.high.value === 250);
    assert(band);
    return band;
  };

  const identical = await spectralOverlap(
    authored, analysis.renderHash, "overlap-loud-bus", "overlap-loud-bus",
  );
  assert(identical.status === "ok" && identical.value.every((band) => band.overlap.value === 1));
  assert.equal(activeBand(identical).dominant, undefined);

  const unequal = await spectralOverlap(
    authored, analysis.renderHash, "overlap-loud-bus", "overlap-quiet-bus",
  );
  const unequalBand = activeBand(unequal);
  assert(Math.abs(unequalBand.overlap.value - 10 ** (-6 / 10)) < 0.002);
  assert.equal(unequalBand.dominant, "overlap-loud-bus");

  const separated = await spectralOverlap(
    authored, analysis.renderHash, "overlap-loud-bus", "overlap-high-bus",
  );
  assert(activeBand(separated).overlap.value < 0.001);

  for (const range of [sec(0.05, 0.45), beats(0.1, 0.9), bars(0, 0.1)]) {
    const ranged = await spectralOverlap(
      authored,
      analysis.renderHash,
      "overlap-loud-bus",
      "overlap-quiet-bus",
      { range },
    );
    assert(Math.abs(activeBand(ranged).overlap.value - 10 ** (-6 / 10)) < 0.002);
  }

  const ambiguous = await spectralOverlap(
    authored, analysis.renderHash, "overlap-ambiguous-source-bus", "overlap-high-bus",
  );
  assert.equal(ambiguous.status, "unavailable");
  if (ambiguous.status === "unavailable") {
    assert.equal(ambiguous.reason, "unsupported-analysis");
    assert(ambiguous.diagnostics.some((diagnostic) => diagnostic.code === "AMBIGUOUS_ANALYSIS_NODE"));
  }
  assert.deepEqual(await spectralOverlap(
    authored, analysis.renderHash, "missing-node", "overlap-high-bus",
  ), { status: "unavailable", value: null, reason: "node-not-reachable", diagnostics: [] });
  assert.deepEqual(await spectralOverlap(
    authored, analysis.renderHash, "overlap-silent-bus", "overlap-silent-bus",
  ), { status: "unavailable", value: null, reason: "insufficient-data", diagnostics: [] });
  await assert.rejects(
    spectralOverlap(authored, analysis.renderHash, "overlap-loud-bus", "overlap-high-bus", {
      range: sec(0, 1),
    }),
    (error: unknown) => error instanceof AudioCodeError && error.code === "ANALYSIS_RANGE_OUT_OF_BOUNDS",
  );
  await assert.rejects(
    spectralOverlap(authored, analysis.renderHash, "overlap-loud-bus", "overlap-high-bus", null as never),
    (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_ANALYSIS_OPTIONS",
  );

  const foreign = project({
    arrangement: song,
    master: master({
      input: bus({
        id: "main",
        input: [sourceBus, wet, loudBus, quietBus, highBus, silentBus],
        gain: dB(-1),
      }),
    }),
    executionContext: { projectRoot: root },
  });
  await assert.rejects(
    spectralOverlap(foreign, analysis.renderHash, "overlap-loud-bus", "overlap-high-bus"),
    (error: unknown) => error instanceof AudioCodeError && error.code === "ANALYSIS_PROJECT_MISMATCH",
  );
  assert.equal((await readdir(resolve(schemaRoot, profile, "renders"))).length, 1,
    "analysis queries must not create, rerender, or quarantine target-render objects");

  if (unequal.status !== "ok") assert.fail("spectral overlap manifest requires a successful result");
  const manifest = JSON.parse(await readFile(unequal.analysisManifestPath, "utf8")) as {
    schemaVersion: string; method: string; queryHash: string;
    identity: { renderHash: string; nodes: string[]; tapReferences: unknown[]; value: unknown };
  };
  assert.equal(manifest.schemaVersion, "1");
  assert.equal(manifest.method, "spectral-overlap-minmax-power");
  assert.equal(manifest.identity.renderHash, analysis.renderHash);
  assert.deepEqual(manifest.identity.nodes, ["overlap-loud-bus", "overlap-quiet-bus"]);
  assert.equal(manifest.identity.tapReferences.length, 2);
  assert.deepEqual(manifest.identity.value, unequal.value);
  assert(unequal.analysisManifestPath.endsWith(`/${manifest.queryHash.slice("sha256:".length)}.manifest.json`));

  const exported = await render(authored, "master", { intent: "export" });
  assert.deepEqual(await spectralOverlap(
    authored, exported.renderHash, "overlap-loud-bus", "overlap-high-bus",
  ), { status: "unavailable", value: null, reason: "tap-not-recorded", diagnostics: [] });
  const short = await render(authored, "master", { intent: "analysis", range: sec(0, 0.05) });
  assert.deepEqual(await spectralOverlap(
    authored, short.renderHash, "overlap-loud-bus", "overlap-high-bus",
  ), { status: "unavailable", value: null, reason: "insufficient-data", diagnostics: [] });

  for (const sampleRate of [44_100, 96_000] as const) {
    const atRate = await render(authored, "master", { intent: "analysis", sampleRate });
    const compared = await spectralOverlap(
      authored, atRate.renderHash, "overlap-loud-bus", "overlap-quiet-bus",
    );
    assert(Math.abs(activeBand(compared).overlap.value - 10 ** (-6 / 10)) < 0.002);
  }

  const directTap = analysis.analysisTaps.find((tap) => tap.address.id === "overlap-high-bus"
    && tap.address.summingPoint === "main")!;
  const payloadPath = resolve(
    schemaRoot,
    profile,
    "analysis-taps",
    directTap.tapHash.slice("sha256:".length),
    "contributor-spectrum.f64le",
  );
  await writeFile(payloadPath, "corrupt");
  const corrupted = await spectralOverlap(
    authored, analysis.renderHash, "overlap-loud-bus", "overlap-high-bus",
  );
  assert.equal(corrupted.status, "unavailable");
  if (corrupted.status === "unavailable") {
    assert.equal(corrupted.reason, "tap-not-recorded");
    assert(corrupted.diagnostics.some((diagnostic) => diagnostic.code === "CACHE_CORRUPT"));
  }
  const repaired = await render(authored, "master", { intent: "analysis" });
  assert.equal(repaired.cached, false);
  assert.equal(repaired.nativePcmHash, analysis.nativePcmHash);
  assert.equal((await spectralOverlap(
    authored, repaired.renderHash, "overlap-loud-bus", "overlap-high-bus",
  )).status, "ok");
});

test("occupancy reports routed mean band power from immutable grids", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-occupancy-"));
  const playable = (id: string, pitchName: "A3" | "A4", gainDb: number) =>
    notes([pitchName], { duration: beats(2) })
      .sound(instrument((voice) => sine(voice.note).gain(dB(gainDb))).id(`${id}-synth`))
      .id(id);
  const loud = playable("occupancy-loud", "A3", -12);
  const quiet = playable("occupancy-quiet", "A3", -18);
  const high = playable("occupancy-high", "A4", -15);
  const silent = playable("occupancy-silent", "A3", -1_000);
  const song = arrange(section("occupancy-section", {
    length: beats(2), layers: [loud, quiet, high, silent],
  })).id("occupancy-song");
  const loudBus = bus({ id: "occupancy-loud-bus", input: loud });
  const quietBus = bus({ id: "occupancy-quiet-bus", input: quiet });
  const highBus = bus({ id: "occupancy-high-bus", input: high });
  const silentBus = bus({ id: "occupancy-silent-bus", input: silent });
  const authored = project({
    arrangement: song,
    master: master({ input: bus({ id: "main", input: [loudBus, quietBus, highBus, silentBus] }) }),
    executionContext: { projectRoot: root },
  });
  const analysis = await render(authored, "master", { intent: "analysis" });
  const result = await occupancy(authored, analysis.renderHash);
  assert.equal(result.status, "ok", JSON.stringify(result));
  if (result.status !== "ok") assert.fail("occupancy must resolve unique routed inputs");
  assert.equal(result.value.bands.length, 10);
  assert.equal(new Set(result.value.nodeOrder).size, result.value.nodeOrder.length);
  assert.deepEqual(Object.keys(result.value.nodes).sort(), [...result.value.nodeOrder].sort());
  for (const node of ["occupancy-loud-bus", "occupancy-quiet-bus", "occupancy-high-bus", "occupancy-silent-bus"]) {
    assert(result.value.nodeOrder.includes(node));
  }
  const metric = (node: string, low: number) => {
    const index = result.value.bands.findIndex((band) => band.low.value === low);
    assert(index >= 0);
    return result.value.nodes[node]![index]!;
  };
  const loudMetric = metric("occupancy-loud-bus", 120);
  const quietMetric = metric("occupancy-quiet-bus", 120);
  const highMetric = metric("occupancy-high-bus", 250);
  assert.equal(loudMetric.status, "ok");
  assert.equal(quietMetric.status, "ok");
  assert.equal(highMetric.status, "ok");
  assert(Math.abs(loudMetric.value!.value - quietMetric.value!.value - 6) < 0.002);
  assert(result.value.nodes["occupancy-silent-bus"]!.every((entry) =>
    entry.status === "unavailable" && entry.value === null && entry.reason === "silence"));

  for (const range of [sec(0.1, 0.9), beats(0.2, 1.8), bars(0, 0.45)]) {
    const ranged = await occupancy(authored, analysis.renderHash, { range });
    assert.equal(ranged.status, "ok");
    if (ranged.status === "ok") {
      const index = ranged.value.bands.findIndex((band) => band.low.value === 120);
      const loudDb = ranged.value.nodes["occupancy-loud-bus"]![index]!.value!.value;
      const quietDb = ranged.value.nodes["occupancy-quiet-bus"]![index]!.value!.value;
      assert(Math.abs(loudDb - quietDb - 6) < 0.002);
    }
  }

  const schemaRoot = resolve(root, ".audio", "cache", "schema-2_28");
  const profile = (await readdir(schemaRoot)).find((name) => name.startsWith("profile-"));
  assert(profile);
  assert.equal((await readdir(resolve(schemaRoot, profile, "renders"))).length, 1,
    "occupancy queries must not publish target renders");

  const manifest = JSON.parse(await readFile(result.analysisManifestPath, "utf8")) as {
    schemaVersion: string; method: string; queryHash: string;
    identity: { renderHash: string; tapReferences: unknown[]; bands: unknown; value: unknown };
  };
  assert.equal(manifest.schemaVersion, "1");
  assert.equal(manifest.method, "occupancy-mean-band-power");
  assert.equal(manifest.identity.renderHash, analysis.renderHash);
  assert.deepEqual(manifest.identity.bands, result.value.bands.map((band) =>
    [band.low.value, band.high.value]));
  assert.deepEqual(manifest.identity.value, result.value);
  assert.equal(manifest.identity.tapReferences.length, result.value.nodeOrder.length);
  assert(result.analysisManifestPath.endsWith(`/${manifest.queryHash.slice("sha256:".length)}.manifest.json`));

  for (const [sampleRate, sourceRender, sourceOccupancy] of [
    [48_000, await render(authored, "occupancy-loud-bus"), result],
    ...await Promise.all(([44_100, 96_000] as const).map(async (sampleRate) => {
      const atRate = await render(authored, "master", { intent: "analysis", sampleRate });
      return [
        sampleRate,
        await render(authored, "occupancy-loud-bus", { sampleRate }),
        await occupancy(authored, atRate.renderHash),
      ] as const;
    })),
  ] as const) {
    assert.equal(sourceOccupancy.status, "ok");
    if (sourceOccupancy.status !== "ok") assert.fail("rate-specific occupancy must be available");
    const index = sourceOccupancy.value.bands.findIndex((band) => band.low.value === 120);
    const reported = sourceOccupancy.value.nodes["occupancy-loud-bus"]![index]!.value!.value;
    const expected = periodicHannBandDbfs(inspectWav(await readFile(sourceRender.path)), 120, 250);
    assert(expected !== null);
    assert(Math.abs(reported - expected) < 2e-6,
      `occupancy at ${sampleRate} Hz must match an independent direct DFT over source PCM`);
  }

  const sourceBus = bus({ id: "occupancy-ambiguous-bus", input: loud });
  const wet = send({ id: "occupancy-return", source: sourceBus, level: dB(-12), preFader: false, chain: [] });
  const ambiguousProject = project({
    arrangement: song,
    master: master({ input: bus({ id: "main", input: [sourceBus, wet, quietBus, highBus, silentBus] }) }),
    executionContext: { projectRoot: root },
  });
  const ambiguousRender = await render(ambiguousProject, "master", { intent: "analysis" });
  const ambiguous = await occupancy(ambiguousProject, ambiguousRender.renderHash);
  assert.equal(ambiguous.status, "unavailable");
  if (ambiguous.status === "unavailable") {
    assert.equal(ambiguous.reason, "unsupported-analysis");
    assert(ambiguous.diagnostics.some((diagnostic) => diagnostic.code === "AMBIGUOUS_ANALYSIS_NODE"));
  }

  const foreign = project({
    arrangement: song,
    master: master({ input: bus({
      id: "main", input: [loudBus, quietBus, highBus, silentBus], gain: dB(-1),
    }) }),
    executionContext: { projectRoot: root },
  });
  await assert.rejects(
    occupancy(foreign, analysis.renderHash),
    (error: unknown) => error instanceof AudioCodeError && error.code === "ANALYSIS_PROJECT_MISMATCH",
  );
  await assert.rejects(
    occupancy(authored, analysis.renderHash, { range: sec(0, 2) }),
    (error: unknown) => error instanceof AudioCodeError && error.code === "ANALYSIS_RANGE_OUT_OF_BOUNDS",
  );
  await assert.rejects(
    occupancy(authored, analysis.renderHash, null as never),
    (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_ANALYSIS_OPTIONS",
  );
  await assert.rejects(
    occupancy(authored, analysis.renderHash, { extra: true } as never),
    (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_ANALYSIS_OPTIONS",
  );
  const exported = await render(authored, "master", { intent: "export" });
  assert.deepEqual(await occupancy(authored, exported.renderHash), {
    status: "unavailable", value: null, reason: "tap-not-recorded", diagnostics: [],
  });
  const short = await render(authored, "master", { intent: "analysis", range: sec(0, 0.05) });
  assert.deepEqual(await occupancy(authored, short.renderHash), {
    status: "unavailable", value: null, reason: "insufficient-data", diagnostics: [],
  });

  const directTap = analysis.analysisTaps.find((tap) => tap.address.id === "occupancy-high-bus"
    && tap.address.summingPoint === "main")!;
  const payloadPath = resolve(
    schemaRoot,
    profile,
    "analysis-taps",
    directTap.tapHash.slice("sha256:".length),
    "contributor-spectrum.f64le",
  );
  await writeFile(payloadPath, "corrupt");
  const corrupted = await occupancy(authored, analysis.renderHash);
  assert.equal(corrupted.status, "unavailable");
  if (corrupted.status === "unavailable") {
    assert.equal(corrupted.reason, "tap-not-recorded");
    assert(corrupted.diagnostics.some((diagnostic) => diagnostic.code === "CACHE_CORRUPT"));
  }
  const repaired = await render(authored, "master", { intent: "analysis" });
  assert.equal(repaired.cached, false);
  assert.equal(repaired.nativePcmHash, analysis.nativePcmHash);
  assert.equal((await occupancy(authored, repaired.renderHash)).status, "ok");
});

test("transients filters immutable routed measurements without loading spectra", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-transients-query-"));
  const pulse = s(instrument(() => impulse().gain(dB(-6))).id("transients-query-synth"))
    .pattern("x x x x")
    .id("transients-query-pattern");
  const song = arrange(section("transients-query-section", {
    length: beats(4), layers: [pulse],
  })).id("transients-query-song");
  const pulseBus = bus({ id: "transients-query-bus", input: pulse });
  const authored = project({
    arrangement: song,
    master: master({ input: bus({ id: "main", input: pulseBus }) }),
    executionContext: { projectRoot: root },
  });
  const analysis = await render(authored, "master", { intent: "analysis" });
  const result = await transients(authored, analysis.renderHash, "transients-query-bus");
  assert.equal(result.status, "ok", JSON.stringify(result));
  if (result.status !== "ok") assert.fail("transient query must resolve a unique routed input");
  assert.deepEqual(result.value.positions.map((position) => position.value), [0, 500, 1_000, 1_500]);

  for (const range of [sec(0.4, 1.1), beats(0.8, 2.2), bars(0.2, 0.55)]) {
    const ranged = await transients(authored, analysis.renderHash, "transients-query-bus", { range });
    assert.equal(ranged.status, "ok");
    if (ranged.status === "ok") {
      assert.deepEqual(ranged.value.positions.map((position) => position.value), [500, 1_000]);
    }
  }

  const schemaRoot = resolve(root, ".audio", "cache", "schema-2_28");
  const profile = (await readdir(schemaRoot)).find((name) => name.startsWith("profile-"));
  assert(profile);
  assert.equal((await readdir(resolve(schemaRoot, profile, "renders"))).length, 1,
    "transient queries must not publish target renders");
  const manifest = JSON.parse(await readFile(result.analysisManifestPath, "utf8")) as {
    schemaVersion: string; method: string; queryHash: string;
    identity: { renderHash: string; node: string; tapReference: unknown; value: unknown };
  };
  assert.equal(manifest.schemaVersion, "1");
  assert.equal(manifest.method, "persisted-energy-flux-transients");
  assert.equal(manifest.identity.renderHash, analysis.renderHash);
  assert.equal(manifest.identity.node, "transients-query-bus");
  assert.deepEqual(manifest.identity.value, result.value);
  assert(result.analysisManifestPath.endsWith(`/${manifest.queryHash.slice("sha256:".length)}.manifest.json`));

  for (const [sampleRate, sourceAnalysis, sourceRender] of [
    [48_000, analysis, await render(authored, "transients-query-bus")],
    ...await Promise.all(([44_100, 96_000] as const).map(async (sampleRate) => [
      sampleRate,
      await render(authored, "master", { intent: "analysis", sampleRate }),
      await render(authored, "transients-query-bus", { sampleRate }),
    ] as const)),
  ] as const) {
    const queried = await transients(authored, sourceAnalysis.renderHash, "transients-query-bus");
    assert.equal(queried.status, "ok");
    if (queried.status !== "ok") assert.fail("rate-specific transient query must be available");
    const expected = energyFluxTransientPositions(inspectWav(await readFile(sourceRender.path)));
    assert.deepEqual(queried.value.positions.map((position) => position.value), expected,
      `transient positions at ${sampleRate} Hz must match direct source-PCM detection`);
  }

  assert.deepEqual(await transients(authored, analysis.renderHash, "missing-node"), {
    status: "unavailable", value: null, reason: "node-not-reachable", diagnostics: [],
  });
  const wet = send({ id: "transients-query-return", source: pulseBus, level: dB(-12), preFader: false, chain: [] });
  const ambiguousProject = project({
    arrangement: song,
    master: master({ input: bus({ id: "main", input: [pulseBus, wet] }) }),
    executionContext: { projectRoot: root },
  });
  const ambiguousRender = await render(ambiguousProject, "master", { intent: "analysis" });
  const ambiguous = await transients(
    ambiguousProject, ambiguousRender.renderHash, "transients-query-bus",
  );
  assert.equal(ambiguous.status, "unavailable");
  if (ambiguous.status === "unavailable") {
    assert.equal(ambiguous.reason, "unsupported-analysis");
    assert(ambiguous.diagnostics.some((diagnostic) => diagnostic.code === "AMBIGUOUS_ANALYSIS_NODE"));
  }

  const silentRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-transients-query-silent-"));
  const silent = s(instrument((voice) => sine(voice.note).gain(dB(-1_000)).id("transients-query-silent-signal"))
    .id("transients-query-silent-synth")).pattern("x").id("transients-query-silent-pattern");
  const silentSong = arrange(section("transients-query-silent-section", {
    length: beats(1), layers: [silent],
  })).id("transients-query-silent-song");
  const silentProject = project({
    arrangement: silentSong,
    master: master({ input: bus({ id: "main", input: silent }) }),
    executionContext: { projectRoot: silentRoot },
  });
  const silentRender = await render(silentProject, "master", { intent: "analysis" });
  const silentResult = await transients(
    silentProject, silentRender.renderHash, "transients-query-silent-pattern",
  );
  assert.equal(silentResult.status, "ok");
  if (silentResult.status === "ok") assert.deepEqual(silentResult.value.positions, []);
  const short = await render(authored, "master", { intent: "analysis", range: sec(0, 0.005) });
  const shortResult = await transients(authored, short.renderHash, "transients-query-bus");
  assert.equal(shortResult.status, "ok");
  if (shortResult.status === "ok") assert.deepEqual(shortResult.value.positions, []);

  const foreign = project({
    arrangement: song,
    master: master({ input: bus({ id: "main", input: pulseBus, gain: dB(-1) }) }),
    executionContext: { projectRoot: root },
  });
  await assert.rejects(
    transients(foreign, analysis.renderHash, "transients-query-bus"),
    (error: unknown) => error instanceof AudioCodeError && error.code === "ANALYSIS_PROJECT_MISMATCH",
  );
  await assert.rejects(
    transients(authored, analysis.renderHash, "transients-query-bus", { range: sec(0, 3) }),
    (error: unknown) => error instanceof AudioCodeError && error.code === "ANALYSIS_RANGE_OUT_OF_BOUNDS",
  );
  await assert.rejects(
    transients(authored, analysis.renderHash, "transients-query-bus", null as never),
    (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_ANALYSIS_OPTIONS",
  );
  const exported = await render(authored, "master", { intent: "export" });
  assert.deepEqual(await transients(authored, exported.renderHash, "transients-query-bus"), {
    status: "unavailable", value: null, reason: "tap-not-recorded", diagnostics: [],
  });

  const directTap = analysis.analysisTaps.find((tap) => tap.address.id === "transients-query-bus"
    && tap.address.summingPoint === "main")!;
  const tapRoot = resolve(
    schemaRoot, profile, "analysis-taps", directTap.tapHash.slice("sha256:".length),
  );
  const spectrumPath = resolve(tapRoot, "contributor-spectrum.f64le");
  const spectrum = await readFile(spectrumPath);
  await writeFile(spectrumPath, Buffer.alloc(spectrum.length, 0xff));
  assert.equal((await transients(
    authored, analysis.renderHash, "transients-query-bus",
  )).status, "ok", "report-only queries must not load or validate spectral bytes");
  const damagedGrid = await occupancy(authored, analysis.renderHash);
  assert.equal(damagedGrid.status, "unavailable");
  const repairedGrid = await render(authored, "master", { intent: "analysis" });
  assert.equal(repairedGrid.cached, false);
  assert.equal(repairedGrid.nativePcmHash, analysis.nativePcmHash);

  const reportPath = resolve(tapRoot, "report.json");
  await writeFile(reportPath, "corrupt");
  const corrupted = await transients(
    authored, repairedGrid.renderHash, "transients-query-bus",
  );
  assert.equal(corrupted.status, "unavailable");
  if (corrupted.status === "unavailable") {
    assert.equal(corrupted.reason, "tap-not-recorded");
    assert(corrupted.diagnostics.some((diagnostic) => diagnostic.code === "CACHE_CORRUPT"));
  }
  const repairedReport = await render(authored, "master", { intent: "analysis" });
  assert.equal(repairedReport.cached, false);
  assert.equal(repairedReport.nativePcmHash, analysis.nativePcmHash);
  assert.equal((await transients(
    authored, repairedReport.renderHash, "transients-query-bus",
  )).status, "ok");
});

test("dynamics selects immutable RMS windows and factual adjacent dB changes", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-dynamics-query-"));
  const tone = notes(["A3"], { duration: beats(4), velocity: norm(1) })
    .sound(instrument((voice) => sine(voice.note).gain(dB(-12))).id("dynamics-query-synth"))
    .id("dynamics-query-pattern");
  const song = arrange(section("dynamics-query-section", {
    length: beats(4), layers: [tone],
  })).id("dynamics-query-song");
  const toneBus = bus({ id: "dynamics-query-bus", input: tone });
  const authored = project({
    arrangement: song,
    master: master({ input: bus({ id: "main", input: toneBus }) }),
    executionContext: { projectRoot: root },
  });
  const analysis = await render(authored, "master", { intent: "analysis" });
  const result = await dynamics(authored, analysis.renderHash, "dynamics-query-bus");
  assert.equal(result.status, "ok", JSON.stringify(result));
  if (result.status !== "ok") assert.fail("dynamics must resolve a unique routed input");
  assert.deepEqual(result.value.rms.start, { unit: "ms", value: 0 });
  assert.deepEqual(result.value.rms.window, { unit: "ms", value: 50 });
  assert.deepEqual(result.value.rms.hop, { unit: "ms", value: 10 });
  assert.equal(result.value.rms.values.length, 196);
  assert.equal(result.value.movements.length, 195);
  for (let index = 1; index < result.value.rms.values.length; index += 1) {
    const expected = 20 * Math.log10(result.value.rms.values[index]! / result.value.rms.values[index - 1]!);
    assert.equal(result.value.movements[index - 1]!.at.value, index * 10);
    assert(Math.abs(result.value.movements[index - 1]!.delta.value - expected) < 1e-12);
  }

  for (const range of [sec(0.4, 1.1), beats(0.8, 2.2), bars(0.2, 0.55)]) {
    const ranged = await dynamics(authored, analysis.renderHash, "dynamics-query-bus", { range });
    assert.equal(ranged.status, "ok");
    if (ranged.status === "ok") {
      assert.deepEqual(ranged.value.rms.start, { unit: "ms", value: 400 });
      assert.equal(ranged.value.rms.values.length, 66);
      assert.equal(ranged.value.movements.length, 65);
      assert.deepEqual(ranged.value.rms.values, result.value.rms.values.slice(40, 106));
    }
  }

  const schemaRoot = resolve(root, ".audio", "cache", "schema-2_28");
  const profile = (await readdir(schemaRoot)).find((name) => name.startsWith("profile-"));
  assert(profile);
  assert.equal((await readdir(resolve(schemaRoot, profile, "renders"))).length, 1,
    "dynamics queries must not publish target renders");
  const manifest = JSON.parse(await readFile(result.analysisManifestPath, "utf8")) as {
    schemaVersion: string; method: string; queryHash: string;
    identity: { renderHash: string; node: string; tapReference: unknown; value: unknown };
  };
  assert.equal(manifest.schemaVersion, "1");
  assert.equal(manifest.method, "persisted-rms-adjacent-db");
  assert.equal(manifest.identity.renderHash, analysis.renderHash);
  assert.equal(manifest.identity.node, "dynamics-query-bus");
  assert.deepEqual(manifest.identity.value, result.value);
  assert(result.analysisManifestPath.endsWith(`/${manifest.queryHash.slice("sha256:".length)}.manifest.json`));

  for (const [sampleRate, sourceAnalysis, sourceRender] of [
    [48_000, analysis, await render(authored, "dynamics-query-bus")],
    ...await Promise.all(([44_100, 96_000] as const).map(async (sampleRate) => [
      sampleRate,
      await render(authored, "master", { intent: "analysis", sampleRate }),
      await render(authored, "dynamics-query-bus", { sampleRate }),
    ] as const)),
  ] as const) {
    const queried = await dynamics(authored, sourceAnalysis.renderHash, "dynamics-query-bus");
    assert.equal(queried.status, "ok");
    if (queried.status !== "ok") assert.fail("rate-specific dynamics must be available");
    const expected = rmsEnvelope(inspectWav(await readFile(sourceRender.path)));
    assert.equal(queried.value.rms.values.length, expected.length);
    for (let index = 0; index < expected.length; index += 1) {
      assert(Math.abs(queried.value.rms.values[index]! - expected[index]!) < 1e-12,
        `RMS window ${index} at ${sampleRate} Hz must match direct source-PCM energy`);
    }
    const expectedMovements = expected.slice(1).map((value, index) =>
      20 * Math.log10(value / expected[index]!));
    assert.equal(queried.value.movements.length, expectedMovements.length);
    for (let index = 0; index < expectedMovements.length; index += 1) {
      assert(Math.abs(queried.value.movements[index]!.delta.value - expectedMovements[index]!) < 1e-12);
    }
  }

  assert.deepEqual(await dynamics(authored, analysis.renderHash, "missing-node"), {
    status: "unavailable", value: null, reason: "node-not-reachable", diagnostics: [],
  });
  const wet = send({ id: "dynamics-query-return", source: toneBus, level: dB(-12), preFader: false, chain: [] });
  const ambiguousProject = project({
    arrangement: song,
    master: master({ input: bus({ id: "main", input: [toneBus, wet] }) }),
    executionContext: { projectRoot: root },
  });
  const ambiguousRender = await render(ambiguousProject, "master", { intent: "analysis" });
  const ambiguous = await dynamics(ambiguousProject, ambiguousRender.renderHash, "dynamics-query-bus");
  assert.equal(ambiguous.status, "unavailable");
  if (ambiguous.status === "unavailable") {
    assert.equal(ambiguous.reason, "unsupported-analysis");
    assert(ambiguous.diagnostics.some((diagnostic) => diagnostic.code === "AMBIGUOUS_ANALYSIS_NODE"));
  }

  const silentRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-dynamics-query-silent-"));
  const silent = notes(["A3"], { duration: beats(1) })
    .sound(instrument((voice) => sine(voice.note).gain(dB(-1_000))).id("dynamics-query-silent-synth"))
    .id("dynamics-query-silent-pattern");
  const silentSong = arrange(section("dynamics-query-silent-section", {
    length: beats(1), layers: [silent],
  })).id("dynamics-query-silent-song");
  const silentProject = project({
    arrangement: silentSong,
    master: master({ input: bus({ id: "main", input: silent }) }),
    executionContext: { projectRoot: silentRoot },
  });
  const silentRender = await render(silentProject, "master", { intent: "analysis" });
  const silentResult = await dynamics(
    silentProject, silentRender.renderHash, "dynamics-query-silent-pattern",
  );
  assert.equal(silentResult.status, "ok");
  if (silentResult.status === "ok") {
    assert(silentResult.value.rms.values.every((value) => value === 0));
    assert.deepEqual(silentResult.value.movements, []);
  }
  const short = await render(authored, "master", { intent: "analysis", range: sec(0, 0.04) });
  const shortResult = await dynamics(authored, short.renderHash, "dynamics-query-bus");
  assert.equal(shortResult.status, "ok");
  if (shortResult.status === "ok") {
    assert.deepEqual(shortResult.value.rms.values, []);
    assert.deepEqual(shortResult.value.movements, []);
  }

  const foreign = project({
    arrangement: song,
    master: master({ input: bus({ id: "main", input: toneBus, gain: dB(-1) }) }),
    executionContext: { projectRoot: root },
  });
  await assert.rejects(
    dynamics(foreign, analysis.renderHash, "dynamics-query-bus"),
    (error: unknown) => error instanceof AudioCodeError && error.code === "ANALYSIS_PROJECT_MISMATCH",
  );
  await assert.rejects(
    dynamics(authored, analysis.renderHash, "dynamics-query-bus", { range: sec(0, 3) }),
    (error: unknown) => error instanceof AudioCodeError && error.code === "ANALYSIS_RANGE_OUT_OF_BOUNDS",
  );
  await assert.rejects(
    dynamics(authored, analysis.renderHash, "dynamics-query-bus", null as never),
    (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_ANALYSIS_OPTIONS",
  );
  const exported = await render(authored, "master", { intent: "export" });
  assert.deepEqual(await dynamics(authored, exported.renderHash, "dynamics-query-bus"), {
    status: "unavailable", value: null, reason: "tap-not-recorded", diagnostics: [],
  });

  const directTap = analysis.analysisTaps.find((tap) => tap.address.id === "dynamics-query-bus"
    && tap.address.summingPoint === "main")!;
  const tapRoot = resolve(
    schemaRoot, profile, "analysis-taps", directTap.tapHash.slice("sha256:".length),
  );
  const spectrumPath = resolve(tapRoot, "contributor-spectrum.f64le");
  const spectrum = await readFile(spectrumPath);
  await writeFile(spectrumPath, Buffer.alloc(spectrum.length, 0xff));
  assert.equal((await dynamics(
    authored, analysis.renderHash, "dynamics-query-bus",
  )).status, "ok", "dynamics must not load or validate spectral bytes");
  assert.equal((await occupancy(authored, analysis.renderHash)).status, "unavailable");
  const repairedGrid = await render(authored, "master", { intent: "analysis" });
  assert.equal(repairedGrid.cached, false);
  assert.equal(repairedGrid.nativePcmHash, analysis.nativePcmHash);

  const reportPath = resolve(tapRoot, "report.json");
  await writeFile(reportPath, "corrupt");
  const corrupted = await dynamics(authored, repairedGrid.renderHash, "dynamics-query-bus");
  assert.equal(corrupted.status, "unavailable");
  if (corrupted.status === "unavailable") {
    assert.equal(corrupted.reason, "tap-not-recorded");
    assert(corrupted.diagnostics.some((diagnostic) => diagnostic.code === "CACHE_CORRUPT"));
  }
  const repairedReport = await render(authored, "master", { intent: "analysis" });
  assert.equal(repairedReport.cached, false);
  assert.equal(repairedReport.nativePcmHash, analysis.nativePcmHash);
  assert.equal((await dynamics(
    authored, repairedReport.renderHash, "dynamics-query-bus",
  )).status, "ok");
});

test("phase correlation uses immutable bandwise complex tap captures", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-phase-correlation-"));
  const playable = (id: string, makeSignal: (voice: Parameters<Parameters<typeof instrument>[0]>[0]) => ReturnType<typeof sine>) =>
    notes(["A3"], { duration: beats(4), velocity: norm(1) })
      .sound(instrument((voice) => makeSignal(voice).gain(dB(-18))).id(`${id}-synth`))
      .id(`${id}-pattern`);
  const base = playable("phase-base", (voice) => sine(voice.note));
  const same = playable("phase-same", (voice) => sine(voice.note));
  const inverted = playable("phase-inverted", (voice) => sine(voice.note).mul(-1));
  const quadrature = playable("phase-quadrature", (voice) => sine(voice.note));
  const unrelated = notes(["A4"], { duration: beats(4), velocity: norm(1) })
    .sound(instrument((voice) => sine(voice.note).gain(dB(-18))).id("phase-unrelated-synth"))
    .id("phase-unrelated-pattern");
  const silent = playable("phase-silent", (voice) => sine(voice.note).mul(0));
  const buses = [
    bus({ id: "phase-base-bus", input: base }),
    bus({ id: "phase-same-bus", input: same }),
    bus({ id: "phase-inverted-bus", input: inverted }),
    bus({
      id: "phase-quadrature-bus",
      input: quadrature,
      chain: [delayFx({
        time: ms(1_000 / (4 * 220)), feedback: norm(0), mix: norm(1), maxTail: ms(2),
      }).id("phase-quadrature-delay")],
    }),
    bus({ id: "phase-unrelated-bus", input: unrelated }),
    bus({ id: "phase-silent-bus", input: silent }),
  ];
  const song = arrange(section("phase-section", {
    length: beats(4), layers: [base, same, inverted, quadrature, unrelated, silent],
  })).id("phase-song");
  const authored = project({
    arrangement: song,
    master: master({ input: bus({ id: "phase-main", input: buses }) }),
    executionContext: { projectRoot: root },
  });
  const pairs = [
    ["phase-base-bus", "phase-same-bus"],
    ["phase-base-bus", "phase-inverted-bus"],
    ["phase-base-bus", "phase-quadrature-bus"],
    ["phase-base-bus", "phase-unrelated-bus"],
    ["phase-base-bus", "phase-silent-bus"],
  ] as const;
  const renders = await Promise.all(([44_100, 48_000, 96_000] as const).map((sampleRate) =>
    render(authored, "master", { intent: "analysis", sampleRate })));
  for (const [sampleRate, analysis] of ([44_100, 48_000, 96_000] as const).map((rate, index) =>
    [rate, renders[index]!] as const)) {
    const result = await phaseCorrelation(authored, analysis.renderHash, pairs, { range: sec(0.25, 1.75) });
    assert.equal(result.status, "ok", JSON.stringify(result));
    if (result.status !== "ok") assert.fail("phase correlation must resolve recorded routed inputs");
    assert.equal(result.value.length, pairs.length * 10);
    assert.deepEqual(result.value.slice(0, 10).map(({ pair }) => pair),
      Array.from({ length: 10 }, () => [...pairs[0]]));
    const band = (pairIndex: number) => result.value[pairIndex * 10 + 2]!;
    assert.equal(band(0).band.low.value, 120);
    assert.equal(band(0).correlation.status, "ok");
    assert(Math.abs(band(0).correlation.value! - 1) < 1e-12);
    assert(Math.abs(band(1).correlation.value! + 1) < 1e-12);
    assert(Math.abs(band(2).correlation.value!) < 0.04,
      `quarter-period delay must be near quadrature at ${sampleRate} Hz`);
    assert(Math.abs(band(3).correlation.value!) < 0.05,
      `different-frequency signals must have near-zero aligned cross-power at ${sampleRate} Hz`);
    assert.deepEqual(band(4).correlation, { value: null, status: "unavailable", reason: "silence" });
    assert(result.value.every(({ correlation }) =>
      correlation.value === null || (correlation.value >= -1 && correlation.value <= 1)));
  }

  const primary = renders[1]!;
  const ranged = await phaseCorrelation(authored, primary.renderHash, [pairs[1]], { range: beats(0.5, 2.5) });
  assert.equal(ranged.status, "ok");
  if (ranged.status === "ok") assert(Math.abs(ranged.value[2]!.correlation.value! + 1) < 1e-12);
  const manifest = ranged.status === "ok"
    ? JSON.parse(await readFile(ranged.analysisManifestPath, "utf8")) as {
        method: string; identity: { pairs: unknown; value: unknown; phaseAlgorithmVersion: string };
      }
    : assert.fail("ranged phase query must be available");
  assert.equal(manifest.method, "bandwise-real-cross-power");
  assert.deepEqual(manifest.identity.pairs, [pairs[1]]);
  assert.deepEqual(manifest.identity.value, ranged.value);
  assert.equal(manifest.identity.phaseAlgorithmVersion,
    "stereo-periodic-hann4096-hop2048-f64-complex-grid-v1");

  assert.deepEqual(await phaseCorrelation(authored, primary.renderHash, [["missing", "phase-base-bus"]]), {
    status: "unavailable", value: null, reason: "node-not-reachable", diagnostics: [],
  });
  await assert.rejects(
    phaseCorrelation(authored, primary.renderHash, [pairs[0], pairs[0]]),
    (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_ANALYSIS_OPTIONS",
  );
  await assert.rejects(
    phaseCorrelation(authored, primary.renderHash, []),
    (error: unknown) => error instanceof AudioCodeError && error.code === "INVALID_ANALYSIS_OPTIONS",
  );
  await assert.rejects(
    phaseCorrelation(authored, primary.renderHash, [pairs[0]], { range: sec(0, 3) }),
    (error: unknown) => error instanceof AudioCodeError && error.code === "ANALYSIS_RANGE_OUT_OF_BOUNDS",
  );
  const exported = await render(authored, "master", { intent: "export" });
  assert.deepEqual(await phaseCorrelation(authored, exported.renderHash, [pairs[0]]), {
    status: "unavailable", value: null, reason: "tap-not-recorded", diagnostics: [],
  });
  const short = await render(authored, "master", { intent: "analysis", range: sec(0, 0.05) });
  assert.deepEqual(await phaseCorrelation(authored, short.renderHash, [pairs[0]]), {
    status: "unavailable", value: null, reason: "insufficient-data", diagnostics: [],
  });

  const directTap = primary.analysisTaps.find((tap) => tap.address.id === "phase-base-bus"
    && tap.address.summingPoint === "phase-main")!;
  const schemaRoot = resolve(root, ".audio", "cache", "schema-2_28");
  const profile = (await readdir(schemaRoot)).find((name) => name.startsWith("profile-"));
  assert(profile);
  const phasePath = resolve(
    schemaRoot, profile, "analysis-taps", directTap.tapHash.slice("sha256:".length),
    "phase-spectrum.f64le",
  );
  const phaseBytes = await readFile(phasePath);
  await writeFile(phasePath, Buffer.alloc(phaseBytes.length, 0xff));
  const corrupted = await phaseCorrelation(authored, primary.renderHash, [pairs[0]]);
  assert.equal(corrupted.status, "unavailable");
  if (corrupted.status === "unavailable") {
    assert.equal(corrupted.reason, "tap-not-recorded");
    assert(corrupted.diagnostics.some(({ code }) => code === "CACHE_CORRUPT"));
  }
  const repaired = await render(authored, "master", { intent: "analysis" });
  assert.equal(repaired.cached, false);
  assert.equal(repaired.nativePcmHash, primary.nativePcmHash);
  assert.equal(repaired.encodedFileHash, primary.encodedFileHash);
  assert.equal((await phaseCorrelation(authored, repaired.renderHash, [pairs[0]])).status, "ok");
});

test("submix and master EQ chains are audible, ordered, target-aware, and exact under partial replay", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-eq-"));
  const tone = notes(["A3"], { duration: beats(2) })
    .sound(instrument((voice) => sine(voice.note).gain(dB(-12))).id("eq-synth"))
    .id("eq-tone");
  const song = arrange(section("eq-section", { length: beats(2), layers: [tone] })).id("eq-song");
  const highpass = eq([{ type: "highpass", frequency: hz(1_000), q: q(Math.SQRT1_2) }]).id("eq-highpass");
  const shelf = eq([{ type: "high-shelf", frequency: hz(2_000), gain: dB(9) }]).id("eq-shelf");
  const lowpass = eq([{ type: "lowpass", frequency: hz(120), q: q(Math.SQRT1_2) }]).id("eq-master-lowpass");
  const authored = (chain: readonly [typeof highpass, typeof shelf]) => project({
    arrangement: song,
    master: master({
      input: bus({ id: "eq-bus", input: song, chain }),
      chain: [lowpass],
    }),
    executionContext: { projectRoot: root },
  });

  const [masterRender, busRender, reversed] = await Promise.all([
    render(authored([highpass, shelf]), "master"),
    render(authored([highpass, shelf]), "eq-bus"),
    render(authored([shelf, highpass]), "eq-bus"),
  ]);
  assert.notEqual(masterRender.nativePcmHash, busRender.nativePcmHash, "master EQ must be absent from a bus target");
  assert.notEqual(busRender.nativePcmHash, reversed.nativePcmHash, "authored chain order must reach native execution");
  assert(busRender.measurements.peak.sample.value!.value < -30, "the high-pass must audibly attenuate the 220 Hz tone");

  const full = inspectWav(await readFile(masterRender.path));
  const partial = inspectWav(await readFile((await render(authored([highpass, shelf]), "master", {
    range: sec(0.25, 0.75),
  })).path));
  for (let channelIndex = 0; channelIndex < full.channels; channelIndex += 1) {
    assert.deepEqual(channel(partial, channelIndex), channel(full, channelIndex).slice(12_000, 36_000));
  }
});

test("compressor ratio, timing, chain order, target isolation, and exact replay reach real PCM", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-compressor-"));
  const tone = notes(["A4"], { duration: beats(2) })
    .sound(instrument((voice) => sine(voice.note).gain(dB(-3))).id("compressor-synth"))
    .id("compressor-tone");
  const song = arrange(section("compressor-section", { length: beats(2), layers: [tone] })).id("compressor-song");
  const hard = compressor({
    threshold: dbfs(-18), ratio: ratio(4), attack: ms(0), release: ms(0), detector: "peak",
  }).id("hard-compressor");
  const timed = compressor({
    threshold: dbfs(-18), ratio: ratio(4), attack: ms(20), release: ms(120), detector: "peak",
  }).id("timed-compressor");
  const masterDynamics = compressor({
    threshold: dbfs(-24), ratio: ratio(2), attack: ms(0), release: ms(0), detector: "peak",
  }).id("master-compressor");
  const cut = eq([{ type: "peak", frequency: hz(440), gain: dB(-9), q: q(1) }]).id("compressor-eq");
  const authored = (chain: readonly (typeof hard)[], masterChain: readonly (typeof hard)[] = []) => project({
    arrangement: song,
    master: master({ input: bus({ id: "compressor-bus", input: song, chain }), chain: masterChain }),
    executionContext: { projectRoot: root },
  });
  const [plainResult, hardResult, timedResult, orderedResult, reversedResult, busResult, masterResult] = await Promise.all([
    render(authored([]), "compressor-bus"),
    render(authored([hard]), "compressor-bus"),
    render(authored([timed]), "compressor-bus"),
    render(authored([cut, hard]), "compressor-bus"),
    render(authored([hard, cut]), "compressor-bus"),
    render(authored([hard], [masterDynamics]), "compressor-bus"),
    render(authored([hard], [masterDynamics]), "master"),
  ]);
  const maximum = (values: Float32Array, start = 0, end = values.length) => {
    let peak = 0;
    for (let index = start; index < end; index += 1) peak = Math.max(peak, Math.abs(values[index]!));
    return peak;
  };
  const plain = channel(inspectWav(await readFile(plainResult.path)));
  const compressed = channel(inspectWav(await readFile(hardResult.path)));
  const inputPeak = maximum(plain);
  const inputDb = 20 * Math.log10(inputPeak);
  const expectedPeak = 10 ** ((-18 + (inputDb + 18) / 4) / 20);
  assert(Math.abs(maximum(compressed) - expectedPeak) < 2e-5, "steady-state peak must follow threshold and ratio");

  const timedPcm = channel(inspectWav(await readFile(timedResult.path)));
  assert(maximum(timedPcm, 0, 480) > maximum(compressed, 0, 480), "attack must preserve more of the initial transient");
  assert(maximum(timedPcm, 12_000, 24_000) < maximum(timedPcm, 0, 480), "the detector must settle into gain reduction");
  assert.notEqual(orderedResult.nativePcmHash, reversedResult.nativePcmHash, "EQ/compressor chain order must be audible");
  assert.equal(busResult.nativePcmHash, hardResult.nativePcmHash, "a bus target must exclude master compression");
  assert(masterResult.measurements.peak.sample.value!.value < busResult.measurements.peak.sample.value!.value);

  const full = inspectWav(await readFile(masterResult.path));
  const partial = inspectWav(await readFile((await render(authored([hard], [masterDynamics]), "master", {
    range: sec(0.25, 0.75),
  })).path));
  for (let channelIndex = 0; channelIndex < full.channels; channelIndex += 1) {
    assert.deepEqual(channel(partial, channelIndex), channel(full, channelIndex).slice(12_000, 36_000));
  }
});

test("lookahead latency is compensated, reported, trimmed, and exact across nested buses, sends, and master chains", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-latency-"));
  const identity = (id: string, lookahead: number) => compressor({
    threshold: dbfs(-18), ratio: ratio(1), attack: ms(0), release: ms(0),
    detector: "peak", lookahead: ms(lookahead),
  }).id(id);

  const positive = notes(["A4"], { duration: beats(2), velocity: norm(1) })
    .sound(instrument((voice) => sine(voice.note).gain(dB(-12))).id("latency-positive-voice"))
    .id("latency-positive");
  const negative = notes(["A4"], { duration: beats(2), velocity: norm(1) })
    .sound(instrument((voice) => sine(voice.note).gain(dB(-12)).mul(-1)).id("latency-negative-voice"))
    .id("latency-negative");
  const nullSong = arrange(section("latency-null-section", {
    length: beats(2), layers: [positive, negative],
  })).id("latency-null-song");
  const nullProject = project({
    arrangement: nullSong,
    master: master({
      input: bus({
        id: "latency-null-main",
        input: [
          bus({ id: "latency-positive-bus", input: positive }),
          bus({ id: "latency-negative-bus", input: negative, chain: [identity("latency-null-lookahead", 10)] }),
        ],
      }),
      chain: [identity("latency-null-master-lookahead", 7)],
    }),
    executionContext: { projectRoot: root },
  });
  const [positiveResult, negativeResult, nullMainResult, nullMasterResult] = await Promise.all([
    render(nullProject, "latency-positive-bus"),
    render(nullProject, "latency-negative-bus"),
    render(nullProject, "latency-null-main"),
    render(nullProject, "master"),
  ]);
  assert.equal(positiveResult.latency.frames, 0);
  assert.equal(negativeResult.latency.frames, 480);
  assert.equal(nullMainResult.latency.frames, 480);
  assert.equal(nullMasterResult.latency.frames, 816);
  assert.equal(nullMasterResult.latency.seconds.value, 816 / 48_000);
  const latencyManifest = JSON.parse(await readFile(nullMasterResult.manifestPath, "utf8")) as {
    schemaVersion: string;
    latency: typeof nullMasterResult.latency;
  };
  assert.equal(latencyManifest.schemaVersion, "1.9");
  assert.deepEqual(latencyManifest.latency, nullMasterResult.latency);
  const positivePcm = channel(inspectWav(await readFile(positiveResult.path)));
  const negativePcm = channel(inspectWav(await readFile(negativeResult.path)));
  for (let frame = 0; frame < positivePcm.length; frame += 1) {
    assert.equal(Math.abs(negativePcm[frame]! + positivePcm[frame]!), 0,
      "a compensated identity path must retain authored coordinates");
  }
  for (const result of [nullMainResult, nullMasterResult]) {
    const wav = inspectWav(await readFile(result.path));
    assert.equal(wav.frames, 48_000, "processor latency must not extend the authored duration");
    assert(channel(wav).every((sample) => sample === 0), "unequal-latency parallel paths must null after compensation");
  }
  const nullFull = inspectWav(await readFile(nullMasterResult.path));
  const nullPartial = inspectWav(await readFile((await render(nullProject, "master", {
    range: sec(0.123, 0.731),
  })).path));
  for (let channelIndex = 0; channelIndex < nullFull.channels; channelIndex += 1) {
    assert.deepEqual(
      channel(nullPartial, channelIndex),
      channel(nullFull, channelIndex).slice(5_904, 35_088),
      "non-block-aligned partial replay must equal the compensated full-render slice",
    );
  }
  const [null44100, null96000] = await Promise.all([
    render(nullProject, "master", { sampleRate: 44_100 }),
    render(nullProject, "master", { sampleRate: 96_000 }),
  ]);
  assert.equal(null44100.latency.frames, 750, "each processor must round latency at the selected sample rate");
  assert.equal(null96000.latency.frames, 1_632);
  assert.equal(inspectWav(await readFile(null44100.path)).frames, 44_100);
  assert.equal(inspectWav(await readFile(null96000.path)).frames, 96_000);

  const tone = notes(["A3"], { duration: beats(2), velocity: norm(1) })
    .sound(instrument((voice) => sine(voice.note).gain(dB(-18))).id("latency-route-voice"))
    .id("latency-route-tone");
  const routeSong = arrange(section("latency-route-section", { length: beats(2), layers: [tone] }))
    .id("latency-route-song");
  const routedProject = (preFader: boolean) => {
    const source = bus({ id: "latency-source", input: tone, chain: [identity("latency-source-fx", 5)] });
    const nested = bus({ id: "latency-nested", input: source, chain: [identity("latency-nested-fx", 7)] });
    const wet = send({
      id: "latency-return", source, level: dB(0), preFader,
      chain: [identity("latency-return-fx", 11)],
    });
    return project({
      arrangement: routeSong,
      master: master({
        input: bus({ id: "latency-route-main", input: [nested, wet], chain: [identity("latency-main-fx", 13)] }),
        chain: [identity("latency-master-fx", 17)],
      }),
      executionContext: { projectRoot: root },
    });
  };
  for (const preFader of [true, false]) {
    const authored = routedProject(preFader);
    const results = await Promise.all([
      render(authored, "latency-source"),
      render(authored, "latency-nested"),
      render(authored, "latency-return"),
      render(authored, "latency-route-main"),
      render(authored, "master"),
    ]);
    assert.deepEqual(results.map((result) => result.latency.frames), [240, 576, 768, 1_392, 2_208]);
    for (const result of results) {
      assert.equal(result.latency.seconds.value, result.latency.frames / 48_000);
      assert.equal(inspectWav(await readFile(result.path)).frames, 48_000);
    }
  }
});

test("the explicit true-peak limiter is ceiling-safe, transparent below threshold, compensated, and exactly seekable", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-limiter-"));
  const tone = (id: string, level: number, invert = false) => notes(["A4"], {
    duration: beats(2), velocity: norm(1),
  }).sound(instrument((voice) => {
    const signal = sine(voice.note).gain(dB(level));
    return invert ? signal.mul(-1) : signal;
  }).id(`${id}-voice`)).id(id);
  const hot = tone("limiter-hot", 0);
  const hotSong = arrange(section("limiter-hot-section", { length: beats(2), layers: [hot] })).id("limiter-hot-song");
  const ceiling = limiter({ ceiling: dbtp(-6), release: ms(80), lookahead: ms(2) }).id("limiter-ceiling");
  const hotProject = project({
    arrangement: hotSong,
    master: master({ input: bus({ id: "limiter-hot-bus", input: hot }), chain: [ceiling], ceiling: dbtp(-6) }),
    executionContext: { projectRoot: root },
  });
  const limited = await render(hotProject, "master", { intent: "export", quality: "final" });
  assert.equal(limited.latency.frames, 108, "limiter latency is 12 fixed FIR frames plus rounded authored lookahead");
  assert(limited.measurements.peak.truePeak.value!.value <= -6 + 1e-5,
    `true peak must respect the explicit ceiling, got ${limited.measurements.peak.truePeak.value!.value} dBTP`);
  assert.equal(inspectWav(await readFile(limited.path)).frames, 48_000,
    "limiter latency must not extend the authored duration");

  const quiet = tone("limiter-quiet", -12);
  const quietSong = arrange(section("limiter-quiet-section", { length: beats(2), layers: [quiet] })).id("limiter-quiet-song");
  const quietProject = (withLimiter: boolean) => project({
    arrangement: quietSong,
    master: master({
      input: bus({ id: "limiter-quiet-bus", input: quiet }),
      chain: withLimiter ? [limiter({ ceiling: dbtp(-6), release: ms(80) }).id("limiter-transparent")] : [],
    }),
    executionContext: { projectRoot: root },
  });
  const [quietPlain, quietLimited] = await Promise.all([
    render(quietProject(false), "master"),
    render(quietProject(true), "master"),
  ]);
  assert.equal(quietLimited.latency.frames, 12);
  assert.equal(quietLimited.nativePcmHash, quietPlain.nativePcmHash,
    "audio whose measured true peak fits must be bit-exact through the limiter");

  const full = inspectWav(await readFile(limited.path));
  const partial = inspectWav(await readFile((await render(hotProject, "master", {
    range: sec(0.123, 0.731), intent: "export", quality: "final",
  })).path));
  for (let channelIndex = 0; channelIndex < full.channels; channelIndex += 1) {
    assert.deepEqual(channel(partial, channelIndex), channel(full, channelIndex).slice(5_904, 35_088));
  }

  const positive = tone("limiter-null-positive", -12);
  const negative = tone("limiter-null-negative", -12, true);
  const nullSong = arrange(section("limiter-null-section", {
    length: beats(2), layers: [positive, negative],
  })).id("limiter-null-song");
  const nullProject = project({
    arrangement: nullSong,
    master: master({
      input: bus({
        id: "limiter-null-main",
        input: [
          bus({ id: "limiter-null-dry", input: positive }),
          bus({
            id: "limiter-null-wet", input: negative,
            chain: [limiter({ ceiling: dbtp(-6), release: ms(80) }).id("limiter-null-fx")],
          }),
        ],
      }),
    }),
    executionContext: { projectRoot: root },
  });
  const nulled = await render(nullProject, "master");
  assert.equal(nulled.latency.frames, 12);
  assert(channel(inspectWav(await readFile(nulled.path))).every((sample) => sample === 0),
    "the limiter's fixed latency must be compensated before a parallel bus sum");

  const routeTone = tone("limiter-route-tone", -18);
  const routeSong = arrange(section("limiter-route-section", { length: beats(2), layers: [routeTone] }))
    .id("limiter-route-song");
  const routedProject = (preFader: boolean) => {
    const source = bus({
      id: "limiter-route-source", input: routeTone,
      chain: [limiter({ ceiling: dbtp(-6), release: ms(80) }).id("limiter-route-source-fx")],
    });
    const nested = bus({
      id: "limiter-route-nested", input: source,
      chain: [limiter({ ceiling: dbtp(-6), release: ms(80), lookahead: ms(1) }).id("limiter-route-nested-fx")],
    });
    const wet = send({
      id: "limiter-route-return", source, level: dB(0), preFader,
      chain: [limiter({ ceiling: dbtp(-6), release: ms(80), lookahead: ms(2) }).id("limiter-route-return-fx")],
    });
    return project({
      arrangement: routeSong,
      master: master({
        input: bus({ id: "limiter-route-main", input: [nested, wet] }),
        chain: [limiter({ ceiling: dbtp(-3), release: ms(80) }).id("limiter-route-master-fx")],
      }),
      executionContext: { projectRoot: root },
    });
  };
  for (const preFader of [true, false]) {
    const authored = routedProject(preFader);
    const results = await Promise.all([
      render(authored, "limiter-route-source"),
      render(authored, "limiter-route-nested"),
      render(authored, "limiter-route-return"),
      render(authored, "limiter-route-main"),
      render(authored, "master"),
    ]);
    assert.deepEqual(results.map((result) => result.latency.frames), [12, 72, 120, 120, 132]);
  }

  const detector = tone("limiter-detector", -12);
  const program = tone("limiter-program", -18);
  const duckSong = arrange(section("limiter-detector-section", {
    length: beats(2), layers: [detector, program],
  })).id("limiter-detector-song");
  const duckProject = (withLatency: boolean) => {
    const detectorBus = bus({
      id: "limiter-detector-bus", input: detector,
      chain: withLatency ? [limiter({
        ceiling: dbtp(-6), release: ms(80), lookahead: ms(1),
      }).id("limiter-detector-fx")] : [],
    });
    const programBus = bus({
      id: "limiter-program-bus", input: program,
      chain: withLatency ? [limiter({ ceiling: dbtp(-6), release: ms(80) }).id("limiter-program-fx")] : [],
    }).duck(detectorBus, { amount: dB(-6), attack: ms(0), release: ms(80), detector: "peak" });
    return project({
      arrangement: duckSong,
      master: master({ input: bus({ id: "limiter-detector-main", input: [detectorBus, programBus] }) }),
      executionContext: { projectRoot: root },
    });
  };
  const [duckBaseline, duckAligned] = await Promise.all([
    render(duckProject(false), "limiter-program-bus"),
    render(duckProject(true), "limiter-program-bus"),
  ]);
  assert.equal(duckAligned.latency.frames, 60);
  assert.equal(duckAligned.nativePcmHash, duckBaseline.nativePcmHash,
    "limiter latency on detector and program routes must be compensated before ducking");
});

test("delay effects render exact repeats, finite target tails, sends, and partial slices", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-delay-effect-"));
  const hit = notes(["A4"], { duration: beats(0.01), velocity: norm(1) })
    .sound(instrument(() => impulse()).id("delay-effect-impulse"))
    .nudge(beats(0.9))
    .id("delay-effect-hit");
  const song = arrange(section("delay-effect-section", { length: beats(1), layers: [hit] }))
    .id("delay-effect-song");
  const echo = () => delayFx({
    time: beats(0.2), feedback: norm(0.5), damping: norm(0), stereo: "ping-pong", mix: norm(1),
  }).id("delay-effect-echo");
  const authored = (mode: "none" | "dry" | "echo", masterEcho = false) => {
    const source = bus({ id: "delay-effect-source", input: hit });
    const chain = mode === "none" ? [] : mode === "dry" ? [delayFx({
      time: ms(100), feedback: norm(1), mix: norm(0),
    }).id("delay-effect-dry")] : [echo()];
    return project({
      arrangement: song,
      master: master({
        input: bus({ id: "delay-effect-main", input: source, chain }),
        chain: masterEcho ? [delayFx({
          time: ms(50), feedback: norm(0), mix: norm(1),
        }).id("delay-effect-master")] : [],
      }),
      tempo: bpm(120),
      executionContext: { projectRoot: root },
    });
  };

  const [plain, dry] = await Promise.all([
    render(authored("none"), "delay-effect-main"),
    render(authored("dry"), "delay-effect-main"),
  ]);
  assert.equal(dry.latency.frames, 0, "delay tails are not processor latency");
  assert.equal(dry.nativePcmHash, plain.nativePcmHash, "mix zero must be an exact dry identity");
  assert.equal(inspectWav(await readFile(dry.path)).frames, 24_000,
    "a dry-only delay has no reachable effect tail");

  const delayedProject = authored("echo");
  const fullResult = await render(delayedProject, "delay-effect-main");
  const full = inspectWav(await readFile(fullResult.path));
  assert.equal(fullResult.latency.frames, 0);
  assert.equal(full.frames, 120_000,
    "feedback 0.5 at 100 ms must append twenty repeats through the pinned -120 dB tail bound");
  const left = channel(full, 0);
  assert(left[26_400]! > 0.9, "the first fully wet repeat must land exactly 100 ms after the impulse");
  assert(Math.abs(left[31_200]! - left[26_400]! * 0.5) < 1e-6,
    "the second repeat must follow the declared feedback gain");
  const manifest = JSON.parse(await readFile(fullResult.manifestPath, "utf8")) as {
    schemaVersion: string;
    tail: unknown;
    range: { endFrame: number };
  };
  assert.equal(manifest.schemaVersion, "1.9");
  assert.equal(manifest.tail, "auto");
  assert.equal(manifest.range.endFrame, 120_000);

  const truncated = inspectWav(await readFile((await render(delayedProject, "delay-effect-main", {
    tail: "truncate",
  })).path));
  assert.equal(truncated.frames, 24_000);
  assert(channel(truncated, 0).every((sample) => sample === 0),
    "a fully wet echo after the source boundary must be absent from a truncated render");

  const cappedResult = await render(delayedProject, "delay-effect-main", { tail: ms(250) });
  const capped = inspectWav(await readFile(cappedResult.path));
  assert.equal(capped.frames, 36_000);
  assert(channel(capped, 0)[26_400]! > 0 && channel(capped, 0)[31_200]! > 0);
  const cappedManifest = JSON.parse(await readFile(cappedResult.manifestPath, "utf8")) as {
    tail: { unit: string; value: number };
    range: { endFrame: number };
  };
  assert.deepEqual(cappedManifest.tail, { unit: "ms", value: 250 });
  assert.equal(cappedManifest.range.endFrame, 36_000,
    "manifest range must describe the emitted tail-extended boundary");

  const hardCapped = project({
    arrangement: song,
    master: master({
      input: bus({
        id: "delay-effect-hard-cap",
        input: hit,
        chain: [delayFx({
          time: ms(50), feedback: norm(1), mix: norm(1), maxTail: ms(150),
        }).id("delay-effect-hard-cap-fx")],
      }),
    }),
    tempo: bpm(120),
    executionContext: { projectRoot: root },
  });
  const hardCappedAudio = inspectWav(await readFile((await render(
    hardCapped, "delay-effect-hard-cap", { tail: ms(300) },
  )).path));
  const hardCappedLeft = channel(hardCappedAudio, 0);
  assert.equal(hardCappedAudio.frames, 38_400);
  assert(hardCappedLeft[24_000]! > 0 && hardCappedLeft[26_400]! > 0 && hardCappedLeft[28_800]! > 0);
  assert.equal(hardCappedLeft[31_200], 0,
    "an explicit render tail must not let feedback escape the effect's own half-open maxTail boundary");

  const partial = inspectWav(await readFile((await render(delayedProject, "delay-effect-main", {
    range: sec(0.4, 0.5), tail: ms(250),
  })).path));
  assert.equal(partial.frames, 16_800);
  for (let channelIndex = 0; channelIndex < full.channels; channelIndex += 1) {
    assert.deepEqual(channel(partial, channelIndex), channel(full, channelIndex).slice(19_200, 36_000));
  }

  const [busTarget, masterTarget] = await Promise.all([
    render(authored("echo", true), "delay-effect-main"),
    render(authored("echo", true), "master"),
  ]);
  assert.equal(inspectWav(await readFile(busTarget.path)).frames, 120_000,
    "a bus target excludes a downstream master effect tail");
  assert.equal(inspectWav(await readFile(masterTarget.path)).frames, 122_400,
    "serial bus and master effect tails must add without becoming latency");

  for (const preFader of [true, false]) {
    const source = bus({ id: `delay-send-source-${preFader}`, input: hit, gain: dB(-3) });
    const wet = send({
      id: `delay-send-return-${preFader}`,
      source,
      level: dB(0),
      preFader,
      chain: [echo()],
    });
    const sent = project({
      arrangement: song,
      master: master({ input: bus({ id: `delay-send-main-${preFader}`, input: [source, wet] }) }),
      tempo: bpm(120),
      executionContext: { projectRoot: root },
    });
    const [sourceResult, wetResult, mainResult] = await Promise.all([
      render(sent, source.explicitId!),
      render(sent, wet.explicitId!),
      render(sent, `delay-send-main-${preFader}`),
    ]);
    assert.deepEqual(
      await Promise.all([sourceResult, wetResult, mainResult].map(async (result) =>
        inspectWav(await readFile(result.path)).frames)),
      [24_000, 120_000, 120_000],
      "the send return owns its tail while the dry source target remains finite",
    );
  }
});

test("algorithmic reverb is diffuse, tail-aware, sendable, and exactly replayable", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-reverb-"));
  const hit = notes(["A4"], { duration: beats(0.01), velocity: norm(1) })
    .sound(instrument(() => impulse()).id("reverb-impulse"))
    .nudge(beats(0.9))
    .id("reverb-hit");
  const song = arrange(section("reverb-section", { length: beats(1), layers: [hit] }))
    .id("reverb-song");
  const room = (wetMix: number, damping = 0.2, maxTail: number | null = 100) => reverb({
    size: norm(0.5),
    decay: ms(300),
    damping: norm(damping),
    predelay: ms(10),
    mix: norm(wetMix),
    ...(maxTail === null ? {} : { maxTail: ms(maxTail) }),
  }).id(`reverb-room-${wetMix}-${damping}-${maxTail}`);
  const authored = (wetMix: number, damping = 0.2, maxTail: number | null = 100) => project({
    arrangement: song,
    master: master({ input: bus({ id: "reverb-main", input: hit, chain: [room(wetMix, damping, maxTail)] }) }),
    tempo: bpm(120),
    executionContext: { projectRoot: root },
  });

  const [dryResult, wetResult, blendResult] = await Promise.all([
    render(authored(0), "reverb-main", { tail: ms(100) }),
    render(authored(1), "reverb-main", { tail: ms(100) }),
    render(authored(0.25), "reverb-main", { tail: ms(100) }),
  ]);
  const dry = inspectWav(await readFile(dryResult.path));
  const wet = inspectWav(await readFile(wetResult.path));
  const blend = inspectWav(await readFile(blendResult.path));
  assert.equal(dryResult.latency.frames, 0, "reverb tail is not processor latency");
  assert.deepEqual([dry.frames, wet.frames, blend.frames], [28_800, 28_800, 28_800]);
  for (let channelIndex = 0; channelIndex < 2; channelIndex += 1) {
    const dryChannel = channel(dry, channelIndex);
    const wetChannel = channel(wet, channelIndex);
    const blendChannel = channel(blend, channelIndex);
    for (let frame = 0; frame < blend.frames; frame += 1) {
      assert(Math.abs(blendChannel[frame]! - Math.fround(
        dryChannel[frame]! * 0.75 + wetChannel[frame]! * 0.25,
      )) < 1e-7, "mix must be a linear dry/wet balance without signal-dependent normalization");
    }
  }
  const wetLeft = channel(wet, 0);
  const wetRight = channel(wet, 1);
  assert.equal(wetLeft[21_600], 0, "predelay and comb diffusion must affect only the wet path");
  const firstWetLeft = wetLeft.findIndex((sample) => sample !== 0);
  const firstWetRight = wetRight.findIndex((sample) => sample !== 0);
  assert(firstWetLeft > 21_600 + 480 && firstWetRight > firstWetLeft,
    "predelay plus decorrelated comb lengths must pin distinct stereo wet onsets");
  assert(wetLeft.slice(21_600).filter((sample) => sample !== 0).length > 1_000,
    "the topology must produce a diffuse field rather than one delay tap");
  assert.notDeepEqual(wetLeft, wetRight, "right-channel spread must decorrelate the stereo field");

  const autoResult = await render(authored(1, 0.2, null), "reverb-main");
  const auto = inspectWav(await readFile(autoResult.path));
  assert(auto.frames > 24_000, "automatic RT60 plus diffusion tail must extend a whole render");
  const autoManifest = JSON.parse(await readFile(autoResult.manifestPath, "utf8")) as {
    schemaVersion: string;
    tail: string;
    range: { endFrame: number };
  };
  assert.equal(autoManifest.schemaVersion, "1.9");
  assert.equal(autoManifest.tail, "auto");
  assert.equal(autoManifest.range.endFrame, auto.frames);

  const hardResult = await render(authored(1, 0.2, 50), "reverb-main", { tail: ms(150) });
  const hard = inspectWav(await readFile(hardResult.path));
  const hardLeft = channel(hard, 0);
  assert.equal(hard.frames, 31_200);
  assert(hardLeft.slice(24_000, 26_400).some((sample) => sample !== 0));
  assert(hardLeft.slice(26_400).every((sample) => sample === 0),
    "a longer render request must not expose reverb beyond its half-open maxTail boundary");

  const [openResult, dampedResult] = await Promise.all([
    render(authored(1, 0, 150), "reverb-main", { tail: ms(150) }),
    render(authored(1, 1, 150), "reverb-main", { tail: ms(150) }),
  ]);
  const lateEnergy = async (result: Awaited<ReturnType<typeof render>>) => {
    const audio = inspectWav(await readFile(result.path));
    return [...channel(audio, 0).slice(26_000), ...channel(audio, 1).slice(26_000)]
      .reduce((sum, sample) => sum + Math.abs(sample), 0);
  };
  assert(await lateEnergy(dampedResult) < await lateEnergy(openResult),
    "full damping must reduce late high-frequency feedback energy");

  const partial = inspectWav(await readFile((await render(authored(1, 0.2, null), "reverb-main", {
    range: sec(0.45, 0.5), tail: ms(100),
  })).path));
  assert.equal(partial.frames, 7_200);
  for (let channelIndex = 0; channelIndex < 2; channelIndex += 1) {
    assert.deepEqual(channel(partial, channelIndex), channel(auto, channelIndex).slice(21_600, 28_800));
  }

  const serial = project({
    arrangement: song,
    master: master({
      input: bus({ id: "reverb-serial-bus", input: hit, chain: [room(1, 0.2, 50)] }),
      chain: [reverb({
        size: norm(0.25), decay: ms(200), damping: norm(0.4), predelay: ms(0),
        mix: norm(1), maxTail: ms(75),
      }).id("reverb-serial-master")],
    }),
    tempo: bpm(120),
    executionContext: { projectRoot: root },
  });
  const [busResult, masterResult] = await Promise.all([
    render(serial, "reverb-serial-bus"),
    render(serial, "master"),
  ]);
  assert.deepEqual([
    inspectWav(await readFile(busResult.path)).frames,
    inspectWav(await readFile(masterResult.path)).frames,
  ], [26_400, 30_000], "serial reverb tails add and bus targets exclude downstream master tails");

  for (const preFader of [true, false]) {
    const source = bus({ id: `reverb-send-source-${preFader}`, input: hit, gain: dB(-3) });
    const wetReturn = send({
      id: `reverb-send-return-${preFader}`,
      source,
      level: dB(-12),
      preFader,
      chain: [room(1, 0.2, 100)],
    });
    const sent = project({
      arrangement: song,
      master: master({ input: bus({ id: `reverb-send-main-${preFader}`, input: [source, wetReturn] }) }),
      tempo: bpm(120),
      executionContext: { projectRoot: root },
    });
    const [sourceResult, returnResult, mainResult] = await Promise.all([
      render(sent, source.explicitId!),
      render(sent, wetReturn.explicitId!),
      render(sent, `reverb-send-main-${preFader}`),
    ]);
    const [sourceAudio, returnAudio, mainAudio] = await Promise.all([
      readFile(sourceResult.path).then(inspectWav),
      readFile(returnResult.path).then(inspectWav),
      readFile(mainResult.path).then(inspectWav),
    ]);
    assert.deepEqual([sourceAudio.frames, returnAudio.frames, mainAudio.frames], [24_000, 28_800, 28_800]);
    assert(channel(returnAudio, 0).slice(24_000).some((sample) => sample !== 0));
    assert(channel(mainAudio, 0).slice(24_000).some((sample) => sample !== 0),
      "the routed wet return must contribute an audible diffuse tail to the main bus");
  }
});

test("distortion kinds are distinct, linearly mixed, routed, and graph-truthful", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-distortion-"));
  const tone = notes(["A4"], { duration: beats(1), velocity: norm(1) })
    .sound(instrument((voice) => sine(voice.note).gain(dB(-3)).mul(voice.gate)).id("distortion-tone-voice"))
    .id("distortion-tone");
  const song = arrange(section("distortion-section", { length: beats(1), layers: [tone] }))
    .id("distortion-song");
  const authored = (kind: "soft" | "tape" | "tube" | "transistor" | "fold", drive = 0.7, wetMix = 1) => project({
    arrangement: song,
    master: master({
      input: bus({
        id: "distortion-main",
        input: tone,
        chain: [distortion({ drive: norm(drive), kind, mix: norm(wetMix) }).id("distortion-fx")],
      }),
    }),
    tempo: bpm(120),
    executionContext: { projectRoot: root },
  });
  const kinds = ["soft", "tape", "tube", "transistor", "fold"] as const;
  const kindResults = await Promise.all(kinds.map((kind) => render(authored(kind), "distortion-main")));
  assert.equal(new Set(kindResults.map((result) => result.nativePcmHash)).size, kinds.length,
    "every accepted authored kind must produce distinct PCM");
  assert(kindResults.every((result) => result.latency.frames === 800));
  assert.deepEqual(await Promise.all(kindResults.map(async (result) =>
    inspectWav(await readFile(result.path)).frames)), kinds.map(() => 24_000),
  "distortion compensates its 800-frame lookahead without appending a tail");

  const [plainResult, zeroResult, dryResult, wetResult, blendResult] = await Promise.all([
    render(project({
      arrangement: song,
      master: master({ input: bus({ id: "distortion-plain", input: tone }) }),
      tempo: bpm(120), executionContext: { projectRoot: root },
    }), "distortion-plain"),
    render(authored("fold", 0, 1), "distortion-main"),
    render(authored("fold", 1, 0), "distortion-main"),
    render(authored("fold", 1, 1), "distortion-main"),
    render(authored("fold", 1, 0.25), "distortion-main"),
  ]);
  assert.equal(zeroResult.latency.frames, 0);
  assert.equal(dryResult.latency.frames, 0);
  assert.equal(zeroResult.nativePcmHash, plainResult.nativePcmHash, "drive zero must be exact identity");
  assert.equal(dryResult.nativePcmHash, plainResult.nativePcmHash, "mix zero must be exact identity");
  const [plain, wet, blend] = await Promise.all([
    readFile(plainResult.path).then(inspectWav),
    readFile(wetResult.path).then(inspectWav),
    readFile(blendResult.path).then(inspectWav),
  ]);
  for (let channelIndex = 0; channelIndex < 2; channelIndex += 1) {
    const dryChannel = channel(plain, channelIndex);
    const wetChannel = channel(wet, channelIndex);
    const blendChannel = channel(blend, channelIndex);
    for (let frame = 0; frame < plain.frames; frame += 1) {
      assert(Math.abs(blendChannel[frame]! - Math.fround(
        dryChannel[frame]! * 0.75 + wetChannel[frame]! * 0.25,
      )) < 1e-7);
    }
  }

  const partial = inspectWav(await readFile((await render(authored("tube"), "distortion-main", {
    range: sec(0.123, 0.321),
  })).path));
  const tubeFull = inspectWav(await readFile(kindResults[2]!.path));
  assert.equal(partial.frames, 9_504);
  for (let channelIndex = 0; channelIndex < 2; channelIndex += 1) {
    assert.deepEqual(channel(partial, channelIndex), channel(tubeFull, channelIndex).slice(5_904, 15_408));
  }

  const orderedBefore = project({
    arrangement: song,
    master: master({ input: bus({
      id: "distortion-before", input: tone,
      chain: [
        distortion({ drive: norm(0.8), kind: "tube" }).id("distortion-before-fx"),
        eq([{ type: "highpass", frequency: hz(600) }]).id("distortion-after-eq"),
      ],
    }) }),
    executionContext: { projectRoot: root },
  });
  const orderedAfter = project({
    arrangement: song,
    master: master({ input: bus({
      id: "distortion-after", input: tone,
      chain: [
        eq([{ type: "highpass", frequency: hz(600) }]).id("distortion-before-eq"),
        distortion({ drive: norm(0.8), kind: "tube" }).id("distortion-after-fx"),
      ],
    }) }),
    executionContext: { projectRoot: root },
  });
  assert.notEqual(
    (await render(orderedBefore, "distortion-before")).nativePcmHash,
    (await render(orderedAfter, "distortion-after")).nativePcmHash,
    "processor chain order must be audible",
  );

  for (const preFader of [true, false]) {
    const source = bus({ id: `distortion-source-${preFader}`, input: tone, gain: dB(-3) });
    const wetReturn = send({
      id: `distortion-return-${preFader}`, source, level: dB(-9), preFader,
      chain: [distortion({ drive: norm(0.9), kind: "transistor" }).id(`distortion-send-fx-${preFader}`)],
    });
    const sent = project({
      arrangement: song,
      master: master({ input: bus({ id: `distortion-send-main-${preFader}`, input: [source, wetReturn] }) }),
      executionContext: { projectRoot: root },
    });
    const [sourceResult, returnResult, mainResult] = await Promise.all([
      render(sent, source.explicitId!), render(sent, wetReturn.explicitId!),
      render(sent, `distortion-send-main-${preFader}`),
    ]);
    assert.deepEqual(await Promise.all([sourceResult, returnResult, mainResult].map(async (result) =>
      inspectWav(await readFile(result.path)).frames)), [24_000, 24_000, 24_000]);
    assert.notEqual(returnResult.nativePcmHash, sourceResult.nativePcmHash);
  }

  const graphResults = await Promise.all((["soft", "tape", "tube", "transistor"] as const).map((kind) =>
    render(standalone(saturate(sine(hz(220)).gain(dB(-3)), norm(0.7), { kind }), {
      duration: sec(0.05), executionContext: { projectRoot: root },
    }), "master")));
  assert.equal(new Set(graphResults.map((result) => result.nativePcmHash)).size, 4,
    "graph saturation kind must no longer be inert at the native boundary");
});

test("send returns render pre/post taps, ordered wet gain staging, isolated targets, stereo balance, and exact replay", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-send-"));
  const tone = notes(["A4"], { duration: beats(2) })
    .sound(instrument((voice) => sine(voice.note).gain(dB(-12))).id("send-synth"))
    .id("send-tone");
  const song = arrange(section("send-section", { length: beats(2), layers: [tone] })).id("send-song");
  const authored = (options: {
    sourceGain: number;
    level: number;
    preFader: boolean;
    returnGain?: number;
    returnPan?: number;
    compress?: boolean;
  }) => {
    const dry = bus({ id: "send-dry", input: tone, gain: dB(options.sourceGain) });
    const dynamics = compressor({
      threshold: dbfs(-36), ratio: ratio(4), attack: ms(0), release: ms(0), detector: "peak",
    }).id("send-compressor");
    const wet = send({
      id: "send-return",
      source: dry,
      level: dB(options.level),
      preFader: options.preFader,
      chain: options.compress ? [dynamics] : [],
      gain: dB(options.returnGain ?? 0),
      pan: bipolar(options.returnPan ?? 0),
    });
    return project({
      arrangement: song,
      master: master({ input: bus({ id: "send-main", input: [dry, wet] }) }),
      executionContext: { projectRoot: root },
    });
  };

  const [pre, post, source, staged, compressed, masterResult] = await Promise.all([
    render(authored({ sourceGain: -18, level: 0, preFader: true }), "send-return"),
    render(authored({ sourceGain: -18, level: 0, preFader: false }), "send-return"),
    render(authored({ sourceGain: 0, level: -6, preFader: true, returnGain: -3, returnPan: -1 }), "send-dry"),
    render(authored({ sourceGain: 0, level: -6, preFader: true, returnGain: -3, returnPan: -1 }), "send-return"),
    render(authored({ sourceGain: 0, level: -12, preFader: true, returnGain: -6, compress: true }), "send-return"),
    render(authored({ sourceGain: -18, level: -6, preFader: true, returnGain: -3 }), "master"),
  ]);
  assert(Math.abs((pre.measurements.peak.sample.value!.value - post.measurements.peak.sample.value!.value) - 18) < 0.01);

  const stagedWav = inspectWav(await readFile(staged.path));
  const maximum = (values: Float32Array) => values.reduce((peak, value) => Math.max(peak, Math.abs(value)), 0);
  assert(maximum(channel(stagedWav, 0)) > 0 && maximum(channel(stagedWav, 1)) < 1e-7);
  assert(Math.abs((source.measurements.peak.sample.value!.value - staged.measurements.peak.sample.value!.value) - 9) < 0.01);

  const sourceDb = source.measurements.peak.sample.value!.value;
  const detectorDb = sourceDb - 12;
  const expectedCompressedDb = -36 + (detectorDb + 36) / 4 - 6;
  assert(Math.abs(compressed.measurements.peak.sample.value!.value - expectedCompressedDb) < 0.02,
    "send level must precede the return compressor and return gain must follow it");

  const dryWithReturn = await render(authored({ sourceGain: -18, level: -6, preFader: true, returnGain: -3 }), "send-dry");
  assert.equal(dryWithReturn.nativePcmHash, post.nativePcmHash,
    "a source-bus target excludes its separate return (and post-fader send at unity matches that source)");

  const tapped = await render(
    authored({ sourceGain: -18, level: -6, preFader: true }),
    "master",
    { intent: "analysis" },
  );
  const sendTap = tapped.analysisTaps.find((tap) =>
    tap.address.kind === "send-input" && tap.address.summingPoint === "send-return");
  assert.deepEqual(sendTap?.address, {
    kind: "send-input",
    id: "send-dry",
    summingPoint: "send-return",
    inputIndex: 0,
    tap: "pre-fader",
  });
  const returnBoundary = tapped.analysisTaps.find((tap) =>
    tap.address.kind === "bus" && tap.address.id === "send-return");
  assert.deepEqual(sendTap?.measurements, returnBoundary?.measurements,
    "an effect-free unity return boundary must equal its exact send input");

  const full = inspectWav(await readFile(masterResult.path));
  const partial = inspectWav(await readFile((await render(
    authored({ sourceGain: -18, level: -6, preFader: true, returnGain: -3 }),
    "master",
    { range: sec(0.25, 0.75) },
  )).path));
  for (let channelIndex = 0; channelIndex < full.channels; channelIndex += 1) {
    assert.deepEqual(channel(partial, channelIndex), channel(full, channelIndex).slice(12_000, 36_000));
  }
});

test("bus-sourced ducking is detector-only, bounded, band-selective, target-aware, and exact under partial replay", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-duck-"));
  const trigger = notes(["C4"], { duration: beats(0.5), velocity: norm(1) })
    .sound(instrument((voice) => sine(voice.note)).id("duck-trigger-instrument"))
    .id("duck-trigger");
  const bass = notes(["A3"], { duration: beats(4), velocity: norm(1) })
    .sound(instrument((voice) => sine(voice.note).gain(dB(-12))).id("duck-program-instrument"))
    .id("duck-program");
  const song = arrange(section("duck-section", { length: beats(4), layers: [trigger, bass] })).id("duck-song");
  const authored = (options: { amount: number; detector?: "peak" | "rms"; band?: FrequencyBand; hold?: number; detectorLookahead?: number }) => {
    const detectorChain = options.detectorLookahead === undefined ? [] : [compressor({
      threshold: dbfs(-18), ratio: ratio(1), attack: ms(0), release: ms(0), detector: "peak",
      lookahead: ms(options.detectorLookahead),
    }).id("duck-detector-lookahead")];
    const detectorBus = bus({ id: "duck-detector", input: trigger, pan: bipolar(-1), chain: detectorChain });
    const programBus = bus({ id: "duck-program", input: bass });
    const ducked = programBus.duck(detectorBus, {
      amount: dB(options.amount),
      attack: ms(0),
      release: ms(100),
      hold: ms(options.hold ?? 100),
      detector: options.detector ?? "peak",
      ...(options.band ? { band: options.band } : {}),
    });
    return project({
      arrangement: song,
      master: master({
        input: bus({ id: "duck-main", input: [detectorBus, ducked] }),
        chain: [eq([{ type: "lowpass", frequency: hz(8_000), q: q(Math.SQRT1_2) }]).id("duck-master-eq")],
      }),
      executionContext: { projectRoot: root },
    });
  };

  const [plainResult, peakResult, rmsResult, bandResult, noHoldResult, detectorResult, masterResult, alignedDetectorResult] = await Promise.all([
    render(authored({ amount: 0 }), "duck-program"),
    render(authored({ amount: -6 }), "duck-program"),
    render(authored({ amount: -6, detector: "rms" }), "duck-program"),
    render(authored({ amount: -6, band: hz(1_000, 2_000) }), "duck-program"),
    render(authored({ amount: -6, hold: 0 }), "duck-program"),
    render(authored({ amount: -6 }), "duck-detector"),
    render(authored({ amount: -6 }), "master"),
    render(authored({ amount: -6, detectorLookahead: 10 }), "duck-program"),
  ]);
  const plain = inspectWav(await readFile(plainResult.path));
  const peak = inspectWav(await readFile(peakResult.path));
  const rms = inspectWav(await readFile(rmsResult.path));
  const banded = inspectWav(await readFile(bandResult.path));
  const noHold = inspectWav(await readFile(noHoldResult.path));
  const detector = inspectWav(await readFile(detectorResult.path));
  const maximum = (values: Float32Array, start: number, end: number) => {
    let result = 0;
    for (let index = start; index < end; index += 1) result = Math.max(result, Math.abs(values[index]!));
    return result;
  };
  const steady = [3_000, 9_000] as const;
  const plainPeak = maximum(channel(plain), ...steady);
  const peakRatio = maximum(channel(peak), ...steady) / plainPeak;
  const rmsRatio = maximum(channel(rms), ...steady) / plainPeak;
  const detectorLeft = channel(detector, 0);
  const detectorRight = channel(detector, 1);
  const detectorLevel = maximum(detectorLeft, ...steady);
  assert(detectorLevel > 0.99 && maximum(detectorRight, ...steady) < 1e-7);
  const peakReductionDb = 20 * Math.log10(peakRatio);
  assert(peakReductionDb >= -6.001 && Math.abs(peakReductionDb + 6) < 0.05,
    "a near-full-scale sinusoidal detector must approach but never exceed the declared attenuation");
  assert(peakRatio < rmsRatio && rmsRatio < 1, "one hard-panned detector channel must distinguish peak from stereo RMS");
  assert(maximum(channel(banded), ...steady) > maximum(channel(peak), ...steady) * 1.5,
    "a band excluding the detector frequency must reduce ducking without filtering the program");

  const peakProgram = channel(peak);
  const peakProgramRight = channel(peak, 1);
  const plainProgram = channel(plain);
  for (const frame of [3_000, 6_000, 9_000]) {
    assert(Math.abs(peakProgram[frame]! - peakProgramRight[frame]!) < 1e-7
      && Math.abs(peakProgram[frame]!) <= Math.abs(plainProgram[frame]!) + 1e-7,
    "the hard-left detector must control linked gain without entering the stereo program");
  }
  const heldRatio = maximum(peakProgram, 12_500, 15_000) / maximum(plainProgram, 12_500, 15_000);
  const unheldRatio = maximum(channel(noHold), 12_500, 15_000) / maximum(plainProgram, 12_500, 15_000);
  const releasedRatio = maximum(peakProgram, 22_000, 24_000) / maximum(plainProgram, 22_000, 24_000);
  assert(heldRatio < unheldRatio && releasedRatio > heldRatio,
    "hold must delay recovery relative to the same detector with no hold, then release must recover");
  assert.notEqual(masterResult.nativePcmHash, peakResult.nativePcmHash,
    "a ducked-bus target must exclude the separate audible detector route and master chain");
  assert.equal(alignedDetectorResult.latency.frames, 480);
  assert.equal(alignedDetectorResult.nativePcmHash, peakResult.nativePcmHash,
    "a bus detector and program must remain sample-aligned across unequal processor latency");

  const full = peak;
  const partial = inspectWav(await readFile((await render(authored({ amount: -6 }), "duck-program", {
    range: sec(0.1, 0.6),
  })).path));
  for (let channelIndex = 0; channelIndex < full.channels; channelIndex += 1) {
    assert.deepEqual(channel(partial, channelIndex), channel(full, channelIndex).slice(4_800, 28_800));
  }
});

test("ghost ducking starts at project origin while a placed detector follows repeated section coordinates", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-ghost-duck-"));
  const detectorVoice = instrument((voice) => sine(voice.note))
    .id("timeline-detector-voice");
  const placed = s(detectorVoice).pattern("x ~ ~ ~").id("timeline-placed-trigger");
  const ghost = s(detectorVoice).pattern("x ~ ~ ~").id("timeline-ghost-trigger");
  const program = notes(["A3"], { duration: beats(4), velocity: norm(1) })
    .sound(instrument((voice) => sine(voice.note).gain(dB(-12))).id("timeline-program-voice"))
    .id("timeline-program");
  const intro = section("timeline-intro", { length: bars(1), layers: [program] });
  const drop = section("timeline-drop", { length: bars(1), layers: [program, placed] });
  const song = arrange(intro, drop.repeat(2)).id("timeline-song");
  const authored = (source: "ghost" | "placed", amount: number, programLookahead?: number) => {
    const detectorBus = bus({ id: "timeline-detector-bus", input: placed, pan: bipolar(-1) });
    const programChain = programLookahead === undefined ? [] : [compressor({
      threshold: dbfs(-18), ratio: ratio(1), attack: ms(0), release: ms(0), detector: "peak",
      lookahead: ms(programLookahead),
    }).id("timeline-program-lookahead")];
    const programBus = bus({ id: "timeline-program-bus", input: program, chain: programChain });
    const pumped = programBus.duck(source === "ghost" ? ghost : placed, {
      amount: dB(amount),
      attack: ms(0),
      release: ms(80),
      hold: ms(20),
      detector: "peak",
    });
    return project({
      arrangement: song,
      master: master({ input: bus({ id: "timeline-main", input: [detectorBus, pumped] }) }),
      tempo: bpm(240),
      executionContext: { projectRoot: root },
    });
  };

  const [plainResult, ghostResult, placedResult, detectorResult, masterResult, alignedGhostResult, alignedPlacedResult] = await Promise.all([
    render(authored("placed", 0), "timeline-program-bus"),
    render(authored("ghost", -6), "timeline-program-bus"),
    render(authored("placed", -6), "timeline-program-bus"),
    render(authored("placed", -6), "timeline-detector-bus"),
    render(authored("ghost", -6), "master"),
    render(authored("ghost", -6, 10), "timeline-program-bus"),
    render(authored("placed", -6, 10), "timeline-program-bus"),
  ]);
  const plain = inspectWav(await readFile(plainResult.path));
  const ghostWav = inspectWav(await readFile(ghostResult.path));
  const placedWav = inspectWav(await readFile(placedResult.path));
  const detectorWav = inspectWav(await readFile(detectorResult.path));
  const plainLeft = channel(plain);
  const ghostLeft = channel(ghostWav);
  const ghostRight = channel(ghostWav, 1);
  const placedLeft = channel(placedWav);
  const maximum = (values: Float32Array, start: number, end: number) => {
    let peak = 0;
    for (let frame = start; frame < end; frame += 1) peak = Math.max(peak, Math.abs(values[frame]!));
    return peak;
  };

  assert.deepEqual(placedLeft.slice(0, 40_000), plainLeft.slice(0, 40_000),
    "the placed detector must not replay as a ghost during the intro");
  assert(maximum(ghostLeft, 2_000, 10_000) < maximum(plainLeft, 2_000, 10_000) * 0.65,
    "the unplaced ghost must pump from project frame zero at 240 BPM");
  for (const [start, end] of [[50_000, 58_000], [98_000, 106_000]] as const) {
    assert(maximum(placedLeft, start, end) < maximum(plainLeft, start, end) * 0.65,
      "the placed detector must repeat at each later section instance");
  }
  for (const frame of [3_000, 52_000, 100_000]) {
    assert(Math.abs(ghostLeft[frame]! - ghostRight[frame]!) < 1e-7
      && Math.abs(ghostLeft[frame]!) <= Math.abs(plainLeft[frame]!) + 1e-7,
    "a ghost may control linked gain but must never enter the program bus");
  }
  assert(maximum(channel(detectorWav), 50_000, 58_000) > 0.79
    && maximum(channel(detectorWav, 1), 50_000, 58_000) < 1e-7,
  "the placed detector remains an ordinary addressable arrangement tap");
  assert.notEqual(masterResult.nativePcmHash, ghostResult.nativePcmHash,
    "the ducked program target excludes the separately audible placed detector bus");
  assert.equal(alignedGhostResult.latency.frames, 480);
  assert.equal(alignedPlacedResult.latency.frames, 480);
  assert.equal(alignedGhostResult.nativePcmHash, ghostResult.nativePcmHash,
    "a ghost detector must align to the program chain's actual latency");
  assert.equal(alignedPlacedResult.nativePcmHash, placedResult.nativePcmHash,
    "a placed detector must align to the program chain's actual latency");

  const partial = inspectWav(await readFile((await render(authored("placed", -6), "timeline-program-bus", {
    range: sec(1.2, 2.2),
  })).path));
  for (let channelIndex = 0; channelIndex < placedWav.channels; channelIndex += 1) {
    assert.deepEqual(channel(partial, channelIndex), channel(placedWav, channelIndex).slice(57_600, 105_600));
  }
});

test("WAV clips render in section and arrangement coordinates with exact truncation", async () => {
  const sourceRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-clip-source-"));
  const source = await render(standalone(sine(hz(240)).gain(dB(-9)), {
    duration: sec(1),
    executionContext: { projectRoot: sourceRoot },
  }), "master");
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-clips-"));
  const clipEntry = await registry(root).import(source.path, { as: "clips/tone" });

  const sectionClip = audioClip(sample("clips/tone"), {
    sourceRange: sec(0, 0.8),
    start: beats(1),
    duration: beats(3),
    gain: dB(-6),
  }).fade({ in: ms(5), out: ms(5) }).id("section-tone");
  const directClip = audioClip(sample("clips/tone"), {
    sourceRange: sec(0, 0.5),
    start: beats(3),
    duration: beats(1),
  }).id("direct-tone");
  const song = arrange(
    section("clip-section", { length: beats(2), layers: [sectionClip] }),
    directClip,
  ).id("clip-song");
  const authored = project({
    arrangement: song,
    master: master({ input: bus({
      id: "main",
      input: [
        bus({ id: "section-clips", input: sectionClip }),
        bus({ id: "direct-clips", input: directClip }),
      ],
    }) }),
    executionContext: { projectRoot: root },
  });

  const fullResult = await render(authored, "master");
  const decodedKey = `decoded-asset:${assetObjectHash(clipEntry)}`;
  assert(fullResult.cache.misses.includes(decodedKey));
  const full = inspectWav(await readFile(fullResult.path));
  assert.equal(full.frames, 96_000, "the direct clip end at beat four defines the arrangement end");
  const values = channel(full);
  const energy = (start: number, end: number) => values.slice(start, end).reduce((sum, value) => sum + value * value, 0);
  assert.equal(energy(0, 23_000), 0, "the section-relative clip starts at beat one");
  assert(energy(25_000, 47_000) > 1, "the section clip sounds before the section end");
  assert.equal(energy(49_000, 71_000), 0, "section truncation leaves the following half beat silent");
  assert(energy(73_000, 95_000) > 1, "the arrangement-relative direct clip overlays at beat three");

  const [localResult, directResult] = await Promise.all([
    render(authored, "section-clips"),
    render(authored, "direct-clips"),
  ]);
  assert(localResult.cache.hits.includes(decodedKey));
  assert(directResult.cache.hits.includes(decodedKey));
  const localOnly = inspectWav(await readFile(localResult.path));
  const directOnly = inspectWav(await readFile(directResult.path));
  const localValues = channel(localOnly);
  const directValues = channel(directOnly);
  assert(localValues.slice(25_000, 47_000).some((value) => value !== 0));
  assert(localValues.slice(73_000, 95_000).every((value) => value === 0));
  assert(directValues.slice(25_000, 47_000).every((value) => value === 0));
  assert(directValues.slice(73_000, 95_000).some((value) => value !== 0));

  const partial = inspectWav(await readFile((await render(authored, "master", { range: sec(0.5, 1.5) })).path));
  assert.deepEqual(channel(partial), values.slice(24_000, 72_000));
});

test("materialization clips reuse frozen PCM across section instances, routing, and partial replay", async () => {
  const projectRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-materialization-clips-"));
  const artifactRoot = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-materialization-clips-store-"));
  const executionContext = { projectRoot, artifactRoot };
  const frozen = sine(hz(240)).gain(dB(-9)).freeze({ duration: ms(250) }).id("placed-frozen-tone");
  const local = audioClip(frozen, { duration: beats(0.5), gain: dB(-6) }).id("placed-frozen-local");
  const direct = audioClip(frozen.id("renamed-frozen-tone"), {
    start: beats(1), duration: beats(0.5),
  }).id("placed-frozen-direct");
  const song = arrange(
    section("placed-frozen-section", { length: beats(0.5), layers: [local] }).repeat(2),
    direct,
  ).id("placed-frozen-song");
  const authored = project({
    arrangement: song,
    master: master({ input: bus({ id: "placed-frozen-main", input: song }) }),
    tempo: bpm(120),
    executionContext,
  });
  const fullResult = await render(authored, "master");
  const materializationKey = [...fullResult.cache.hits, ...fullResult.cache.misses]
    .find((key) => key.startsWith("materialization:"));
  assert(materializationKey);
  assert(fullResult.cache.misses.includes(materializationKey));
  const full = inspectWav(await readFile(fullResult.path));
  const values = channel(full);
  assert.equal(full.frames, 36_000);
  const first = values.slice(0, 12_000);
  const second = values.slice(12_000, 24_000);
  const third = values.slice(24_000, 36_000);
  assert.deepEqual(first, second, "repeated section instances must replay one materialized object exactly");
  for (let frame = 0; frame < third.length; frame += 1) {
    assert(Math.abs(first[frame]! - third[frame]! * 10 ** (-6 / 20)) < 1.0e-6);
  }

  const standaloneResult = await render(standalone(frozen, { executionContext }), "master");
  assert(standaloneResult.cache.hits.includes(materializationKey));
  assert.deepEqual(channel(inspectWav(await readFile(standaloneResult.path))), third,
    "one timeline placement must consume the same finite PCM as standalone materialization playback");

  const schemaRoot = resolve(artifactRoot, "cache/schema-2_28");
  const profile = (await readdir(schemaRoot)).find((name) => name.startsWith("profile-"));
  assert(profile);
  const object = resolve(
    schemaRoot,
    profile,
    "materializations",
    materializationKey.slice("materialization:sha256:".length),
  );
  await writeFile(resolve(object, "native.pcm"), "broken");
  const repaired = await render(authored, "master", { encoding: "wav-pcm24" });
  assert(repaired.cache.misses.includes(materializationKey));
  assert(repaired.diagnostics.some((diagnostic) =>
    diagnostic.code === "CACHE_CORRUPT" && diagnostic.details?.cacheKey === materializationKey));
  assert.equal(repaired.nativePcmHash, fullResult.nativePcmHash);

  const partial = inspectWav(await readFile((await render(authored, "master", {
    range: sec(0.25, 0.75),
  })).path));
  assert.deepEqual(channel(partial), values.slice(12_000, 36_000));

  const boundVoice = instrument((event) => sine(event.note).mul(event.param("level")), {
    ampEnvelope: env.adsr({ attack: ms(0), decay: ms(0), sustain: norm(1), release: ms(40) }),
    parameters: [{ name: "level", default: norm(0.5), min: norm(0), max: norm(1) }],
  }).id("placed-bound-voice");
  const bound = boundVoice.freeze(
    { level: norm(0.25) },
    { note: hz(220), duration: ms(80), tail: ms(40) },
  );
  const boundClip = audioClip(bound, { duration: beats(0.24) }).id("placed-bound-clip");
  const boundSong = arrange(boundClip).id("placed-bound-song");
  const boundProject = project({
    arrangement: boundSong,
    master: master({ input: bus({ id: "placed-bound-main", input: boundSong }) }),
    tempo: bpm(120),
    executionContext,
  });
  const [placedBound, standaloneBound] = await Promise.all([
    render(boundProject, "master"),
    render(standalone(bound, { executionContext }), "master"),
  ]);
  assert.equal(placedBound.nativePcmHash, standaloneBound.nativePcmHash);
  const boundKey = [...placedBound.cache.hits, ...placedBound.cache.misses]
    .find((key) => key.startsWith("materialization:"));
  assert(boundKey);
  assert([...standaloneBound.cache.hits, ...standaloneBound.cache.misses].includes(boundKey));

  const defaulted = boundVoice.freeze({ note: hz(220), duration: ms(80), tail: ms(40) });
  const defaultedClip = audioClip(defaulted, { duration: beats(0.24) }).id("placed-defaulted-clip");
  const defaultedSong = arrange(defaultedClip).id("placed-defaulted-song");
  const [placedDefaulted, standaloneDefaulted] = await Promise.all([
    render(project({
      arrangement: defaultedSong,
      master: master({ input: bus({ id: "placed-defaulted-main", input: defaultedSong }) }),
      tempo: bpm(120),
      executionContext,
    }), "master"),
    render(standalone(defaulted, { executionContext }), "master", { encoding: "wav-pcm24" }),
  ]);
  assert.equal(placedDefaulted.nativePcmHash, standaloneDefaulted.nativePcmHash,
    "an unbound frozen instrument must keep its declared parameter default on the timeline path");

  const placedSeeded = (localSeed: number | "inherit", renderSeed: number, id: string, encoding: "wav-f32" | "wav-pcm24" = "wav-f32") => {
    const source = freeze(noise().randomStream("placed-frozen-noise"), {
      duration: ms(20), seed: localSeed,
    }).id(`${id}-source`);
    const placedClip = audioClip(source, { duration: beats(0.04) }).id(`${id}-clip`);
    const placedSong = arrange(placedClip).id(`${id}-song`);
    return render(project({
      arrangement: placedSong,
      master: master({ input: bus({ id: `${id}-main`, input: placedSong }) }),
      tempo: bpm(120),
      executionContext,
    }), "master", { seed: renderSeed, encoding });
  };
  const inheritedOne = await placedSeeded("inherit", 1, "placed-inherited-one");
  const inheritedTwo = await placedSeeded("inherit", 2, "placed-inherited-two");
  const inheritedKey = (result: Awaited<ReturnType<typeof render>>) =>
    [...result.cache.hits, ...result.cache.misses].find((key) => key.startsWith("materialization:"));
  assert.notEqual(inheritedKey(inheritedOne), inheritedKey(inheritedTwo));
  assert.notEqual(inheritedOne.nativePcmHash, inheritedTwo.nativePcmHash);
  const localOne = await placedSeeded(7, 1, "placed-local-one");
  const localTwo = await placedSeeded(7, 2, "placed-local-two", "wav-pcm24");
  assert.equal(inheritedKey(localOne), inheritedKey(localTwo));
  assert.equal(localOne.nativePcmHash, localTwo.nativePcmHash);
  assert(localTwo.cache.hits.includes(inheritedKey(localOne)!));
});

test("an amp envelope removes the hard gate and is audible in the rendered PCM", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-adsr-"));
  const context = { projectRoot: root };
  const shape = { oscillators: [{ wave: "saw" as const, level: dB(-12) }], filter: { cutoff: hz(1800) } };
  const gated = subtractive(shape).id("gated");
  const shaped = subtractive({ ...shape, ampEnvelope: env.adsr({ attack: ms(40), decay: ms(120), sustain: norm(0.6), release: ms(300) }) }).id("shaped");
  const play = (instrument: typeof gated, id: string) =>
    render(standalone(notes(["C3"], { duration: beats(1) }).sound(instrument).id(id), { executionContext: context }), "master");

  const [hard, soft] = await Promise.all([play(gated, "gated-part"), play(shaped, "shaped-part")]);
  const hardWav = inspectWav(await readFile(hard.path));
  const softWav = inspectWav(await readFile(soft.path));

  // The 300ms release lengthens the render by exactly its own duration.
  assert.equal(softWav.frames - hardWav.frames, Math.round(0.3 * 48000));

  const values = channel(softWav);
  const peakNear = (seconds: number) => {
    const centre = Math.round(seconds * 48000);
    let maximum = 0;
    for (let index = Math.max(0, centre - 240); index < Math.min(values.length, centre + 240); index += 1) {
      maximum = Math.max(maximum, Math.abs(values[index]!));
    }
    return maximum;
  };
  const body = peakNear(0.2);
  assert(peakNear(0.004) < body * 0.5, "the attack ramp should still be climbing 4ms in");
  // Sustain is 0.6 of the peak the attack reaches, and the voice still sounds
  // after its NoteOff at 0.5s -- the hard-gated render is silent there.
  assert(body > 0, "the enveloped voice must sound");
  assert(peakNear(0.55) > 0, "the release tail must still sound after NoteOff");
  assert.equal(channel(hardWav).length, hardWav.frames);
});

test("layered instruments render together and are audibly more than one layer", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-layers-"));
  const context = { projectRoot: root };
  const drum = kick808({ level: dB(-14) }).id("drum");
  const lead = subtractive({ oscillators: [{ wave: "saw", level: dB(-20) }] }).id("lead");
  const drumPart = note("C2", { duration: beats(1) }).sound(drum).id("drum-part");
  const leadPart = notes(["C4", "E4"], { duration: beats(1) }).sound(lead).id("lead-part");

  const both = await render(standalone([drumPart, leadPart], { executionContext: context }), "master");
  const drumOnly = await render(standalone(drumPart, { executionContext: context }), "master");
  const leadOnly = await render(standalone(leadPart, { executionContext: context }), "master");

  const energy = async (path: string) => {
    const values = channel(inspectWav(await readFile(path)));
    let total = 0;
    for (const sample of values) total += sample * sample;
    return total;
  };
  const [layered, drumEnergy, leadEnergy] = await Promise.all([energy(both.path), energy(drumOnly.path), energy(leadOnly.path)]);
  assert(Number.isFinite(layered) && layered > 0);
  // Dropping a layer would leave the sum equal to one of the parts.
  assert(layered > drumEnergy * 1.05, "layered render must carry more energy than the drum alone");
  assert(layered > leadEnergy * 1.05, "layered render must carry more energy than the lead alone");
  assert.notEqual(both.nativePcmHash, drumOnly.nativePcmHash);
  assert.notEqual(both.nativePcmHash, leadOnly.nativePcmHash);
  assert(both.measurements.peak.sample.value!.value < 0, "the example layers must not clip");
});

test("layer gain scales a layer and the ceiling fails an export instead of limiting it", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-gain-"));
  const context = { projectRoot: root };
  const lead = subtractive({ oscillators: [{ wave: "saw" }] }).id("lead");
  const layers = (gainDb: number) => [
    note("C2", { duration: beats(1) }).sound(kick808().id("drum")).id("drum-part"),
    notes(["C3", "G3"], { duration: beats(1) }).sound(lead).gain(dB(gainDb)).id("lead-part"),
  ];
  const peakOf = async (gainDb: number) =>
    (await render(standalone(layers(gainDb), { executionContext: context }), "master")).measurements.peak.sample.value!.value;

  // Attenuating one layer must lower the mix; the engine never normalizes it back.
  const [loud, quiet] = await Promise.all([peakOf(0), peakOf(-24)]);
  assert(quiet < loud - 3, `attenuating a layer should lower the peak (${loud} -> ${quiet})`);

  // A ceiling is a verification constraint, not a limiter: the preview still
  // renders the same audio and reports a warning.
  const hot = standalone(layers(0), { executionContext: context, ceiling: dbtp(-6) });
  const preview = await render(hot, "master");
  assert.equal(preview.measurements.peak.sample.value!.value, loud, "the ceiling must not change the audio");
  assert.equal(preview.diagnostics.length, 1);
  assert.equal((preview.diagnostics[0] as { code: string }).code, "MASTER_CONSTRAINT_VIOLATION");
  assert.equal((preview.diagnostics[0] as { severity: string }).severity, "warning");

  const diagnostic = await render(hot, "master", { intent: "inspection" });
  assert.equal(diagnostic.measurements.detail, "full");
  assert.equal(diagnostic.nativePcmHash, preview.nativePcmHash);
  assert.equal(diagnostic.diagnostics[0]?.code, "MASTER_CONSTRAINT_VIOLATION");
  assert.equal(diagnostic.diagnostics[0]?.severity, "warning");

  // The same project fails outright when exported.
  await assert.rejects(
    () => render(hot, "master", { intent: "export", quality: "final" }),
    (error: unknown) => error instanceof Error && "code" in error && error.code === "MASTER_CONSTRAINT_VIOLATION",
  );
  // A mix under its ceiling exports cleanly.
  const safe = standalone(layers(-24), { executionContext: context, ceiling: dbtp(-1) });
  assert.equal((await render(safe, "master", { intent: "export" })).diagnostics.length, 0,
    "export intent must default to final quality");
  await assert.rejects(
    () => render(safe, "master", { intent: "export", quality: "preview" }),
    (error: unknown) => error instanceof Error && "code" in error && error.code === "INVALID_RENDER_OPTIONS",
    "export-plus-preview must be refused before rendering",
  );
});

test("a mini-notation rhythm renders hits at the frames the pattern declares", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-beat-"));
  // One cycle is a bar of four beats; at 120bpm that is two seconds, so the
  // eight slots of this pattern are 0.25s apart and hits land at 0, 0.75, 1.5.
  const beat = s(kick808({ decay: ms(60) }).id("kick")).pattern("x ~ ~ x ~ ~ x ~").id("kick-part");
  const result = await render(standalone([beat], { executionContext: { projectRoot: root } }), "master");
  const wav = inspectWav(await readFile(result.path));
  const values = channel(wav);
  assert.equal(wav.frames, 2 * 48000);

  const energyNear = (seconds: number) => {
    const centre = Math.round(seconds * 48000);
    let total = 0;
    for (let index = centre; index < Math.min(values.length, centre + 2400); index += 1) total += values[index]! * values[index]!;
    return total;
  };
  // A hit starts at each declared onset, and the rest slots stay quiet.
  for (const onset of [0, 0.75, 1.5]) {
    assert(energyNear(onset) > 1, `expected a hit at ${onset}s`);
  }
  for (const rest of [0.25, 1.0, 1.75]) {
    assert(energyNear(rest) < energyNear(0) / 10, `expected ${rest}s to be a rest`);
  }
});

test("beat-to-frame scheduling is exact at tempos other than 120", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-tempo-"));
  // "x ~ x ~" is four slots over one four-beat cycle, so hits land on beats 0
  // and 2 whatever the tempo, and the render is exactly four beats long.
  const layer = s(kick808({ decay: ms(40) }).id("kick")).pattern("x ~ x ~").gain(dB(-6)).id("kick-part");
  for (const tempo of [90, 137, 140]) {
    const rendered = await render(standalone([layer], { executionContext: { projectRoot: root }, tempo: bpm(tempo) }), "master");
    const wav = inspectWav(await readFile(rendered.path));
    // 137 and 140 bpm do not divide the sample rate evenly; the frame count is
    // the rounded beat position, not a truncation.
    assert.equal(wav.frames, Math.round((4 * 60 / tempo) * 48000), `frame count at ${tempo}bpm`);

    const values = channel(wav);
    let peak = 0;
    for (const value of values) peak = Math.max(peak, Math.abs(value));
    const onsets: number[] = [];
    let quiet = true;
    for (let index = 0; index < values.length; index += 1) {
      const level = Math.abs(values[index]!);
      if (level > peak * 0.25) { if (quiet) onsets.push(index / 48000); quiet = false; }
      else if (level < peak * 0.05) quiet = true;
    }
    // The second hit is on beat 2; allow the attack ramp but nothing more.
    const expected = 2 * (60 / tempo);
    const second = onsets.find((onset) => onset > expected - 0.01);
    assert(second !== undefined && Math.abs(second - expected) < 0.002, `second hit at ${tempo}bpm: ${second} vs ${expected}`);
  }
});

test("a partial render of a playable project equals the full render's slice", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-playable-range-"));
  const context = { projectRoot: root };
  const bass = subtractive({
    oscillators: [{ wave: "saw" }],
    filter: { cutoff: hz(1200) },
    ampEnvelope: env.adsr({ attack: ms(5), decay: ms(80), sustain: norm(0.8), release: ms(120) }),
  }).id("bass");
  // A percussive pattern plus a note sustained across the whole project, so a
  // sub-range starting mid-note has to replay from the origin to be right.
  const project = standalone([
    s(kick808({ decay: ms(40) }).id("kick")).pattern("x ~ x ~").gain(dB(-8)).id("kick-part"),
    notes(["C3"], { duration: beats(4) }).sound(bass).gain(dB(-12)).id("bass-part"),
  ], { executionContext: context });

  const full = channel(inspectWav(await readFile((await render(project, "master")).path)));
  for (const [from, to] of [[0, 0.1], [0.4, 0.9], [1.2, 1.6], [0.9, 2]] as const) {
    const part = channel(inspectWav(await readFile((await render(project, "master", { range: sec(from, to) })).path)));
    assert.equal(part.length, Math.round((to - from) * 48000), `frame count for ${from}..${to}`);
    const offset = Math.round(from * 48000);
    for (let index = 0; index < part.length; index += 1) {
      assert.equal(part[index], full[offset + index], `sample ${index} of range ${from}..${to}`);
    }
  }
});

test("a monophonic line does not overflow against a voice that has already stopped", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-mono-"));
  const context = { projectRoot: root };
  // Four sequential hits on one voice: each NoteOff lands on the same frame as
  // the next NoteOn, and with no amplitude release the voice is silent there.
  // `steal: "none"` must not report overflow against it.
  const line = (steal: "none" | "oldest") =>
    standalone([
      s(subtractive({ oscillators: [{ wave: "saw" }] }).voices(1, { steal }).id(`mono-${steal}`))
        .pattern("x*4").gain(dB(-9)).id("line"),
    ], { executionContext: context });

  const strict = await render(line("none"), "master");
  const stealing = await render(line("oldest"), "master");
  assert(strict.measurements.peak.sample.value!.value < 0);
  // Sequential notes never actually contend, so both policies sound the same.
  assert.equal(strict.measurements.peak.sample.value!.value, stealing.measurements.peak.sample.value!.value);

  // Genuine contention is still refused: three simultaneous notes on one voice.
  await assert.rejects(
    () => render(standalone([
      notes(["C3", "E3", "G3"], { duration: beats(2) })
        .sound(subtractive({ oscillators: [{ wave: "saw" }] }).voices(1, { steal: "none" }).id("chord-mono"))
        .id("chord-line"),
    ], { executionContext: context }), "master"),
    (error: unknown) => error instanceof Error && "code" in error && error.code === "VOICE_OVERFLOW",
  );
});

test("the whole project can be rendered by an explicit range at any tempo", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-fullrange-"));
  // Deriving a range end from the rendered frame count is the obvious thing to
  // do, and at most tempos that value is not exactly representable: four beats
  // at 97bpm is 2.4742291666666665 seconds. The options file must carry it
  // exactly, or the range ends fractionally past the project and is refused.
  for (const tempo of [97, 137, 173]) {
    const project = standalone([
      s(kick808({ decay: ms(40) }).id("kick")).pattern("x ~ x ~").id("kick-part"),
    ], { executionContext: { projectRoot: root }, tempo: bpm(tempo) });

    const full = inspectWav(await readFile((await render(project, "master")).path));
    const whole = await render(project, "master", { range: sec(0, full.frames / 48000) });
    const sliced = inspectWav(await readFile(whole.path));
    assert.equal(sliced.frames, full.frames, `full-project range at ${tempo}bpm`);

    const a = channel(full);
    const b = channel(sliced);
    for (let index = 0; index < a.length; index += 1) {
      assert.equal(b[index], a[index], `sample ${index} at ${tempo}bpm`);
    }
  }
});

test("an out-of-range render says by how much it is out of range", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-rangemsg-"));
  const project = standalone([
    s(kick808({ decay: ms(40) }).id("kick")).pattern("x ~").id("kick-part"),
  ], { executionContext: { projectRoot: root } });
  await assert.rejects(
    () => render(project, "master", { range: sec(0, 99) }),
    (error: unknown) => error instanceof Error && "code" in error && error.code === "INVALID_TIME_RANGE"
      // The message must name the request and the bound, not just say "invalid".
      && /99/.test(error.message) && /project/.test(error.message),
  );
});

test("a scale-degree melody renders the pitches the key says it should", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-degrees-"));
  // Degree 3 of D minor from D2 is G2. A pure sine makes the rendered pitch
  // measurable, so this checks the audio rather than only the IR.
  const voice = instrument((context) => sine(context.note)).id("voice");
  // A long note: the zero-crossing estimator quantizes, so a short one at
  // ~98Hz cannot be resolved to better than a couple of percent.
  const single = degrees("3", { key: key("D", "minor"), octave: 2, duration: beats(8) });
  const rendered = await render(
    standalone([single.sound(voice).id("line")], { executionContext: { projectRoot: root } }),
    "master",
  );
  const wav = inspectWav(await readFile(rendered.path));
  const measured = estimatedFrequency(channel(wav), wav.sampleRate);
  const expected = degreePitch(3, key("D", "minor"), 2).frequency.value;
  assert(Math.abs(measured - expected) < expected * 0.01, `heard ${measured}Hz, expected ${expected}Hz`);

  // The same line an octave up is exactly twice the frequency.
  const higher = await render(
    standalone([degrees("3", { key: key("D", "minor"), octave: 3, duration: beats(8) }).sound(voice).id("line")], { executionContext: { projectRoot: root } }),
    "master",
  );
  const higherWav = inspectWav(await readFile(higher.path));
  const higherHeard = estimatedFrequency(channel(higherWav), higherWav.sampleRate);
  assert(Math.abs(higherHeard - expected * 2) < expected * 0.02, `heard ${higherHeard}Hz, expected ${expected * 2}Hz`);
});

test("CLI evaluates an explicit TypeScript project and emits one JSON value", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-cli-"));
  const packageUrl = pathToFileURL(resolve("dist/index.js")).href;
  const projectPath = resolve(root, "song.ts");
  await writeFile(projectPath, `import { standalone, sine, hz, dB, sec } from ${JSON.stringify(packageUrl)};\nexport default standalone(sine(hz(523.25)).gain(dB(-15)).id("lead"), { duration: sec(0.03) });\n`);
  const buildResult = await execFileAsync(process.execPath, [resolve("dist/cli.js"), "build", projectPath, "--json"], { encoding: "utf8" });
  const built = JSON.parse(buildResult.stdout) as { ok: boolean; projectHash: string };
  assert.equal(built.ok, true); assert.match(built.projectHash, /^sha256:/);
  const renderResult = await execFileAsync(process.execPath, [resolve("dist/cli.js"), "render", "master", projectPath, "--range", "seconds:0..0.02", "--json"], { encoding: "utf8" });
  const rendered = JSON.parse(renderResult.stdout) as { path: string };
  assert.equal(inspectWav(await readFile(rendered.path)).frames, 960);
  const tailedResult = await execFileAsync(process.execPath, [
    resolve("dist/cli.js"), "render", "master", projectPath,
    "--range", "seconds:0..0.02", "--tail", "ms:10", "--json",
  ], { encoding: "utf8" });
  const tailed = JSON.parse(tailedResult.stdout) as { path: string };
  assert.equal(inspectWav(await readFile(tailed.path)).frames, 1_440,
    "the CLI must forward an explicit millisecond tail to the same render boundary");
});

/**
 * RMS of the first difference over RMS of the signal: a cheap spectral-tilt
 * proxy. A first difference is a 6 dB/octave high-pass, so opening a lowpass
 * raises this ratio and closing it lowers it.
 */
function brightness(values: Float32Array, from: number, to: number): number {
  let high = 0; let total = 0;
  for (let index = Math.max(1, from); index < Math.min(values.length, to); index += 1) {
    const difference = values[index]! - values[index - 1]!;
    high += difference * difference;
    total += values[index]! * values[index]!;
  }
  return total === 0 ? 0 : Math.sqrt(high / total);
}

test("a filter envelope sweeps each voice from its own NoteOn", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-filter-env-"));
  const context = { projectRoot: root };
  const shape = {
    oscillators: [{ wave: "saw" as const, level: dB(-12) }],
    ampEnvelope: env.adsr({ attack: ms(2), decay: ms(400), sustain: norm(0.9), release: ms(50) }),
  };
  const flat = subtractive({ ...shape, filter: { cutoff: hz(400) } }).id("flat");
  const swept = subtractive({
    ...shape,
    filter: { cutoff: hz(400), envAmount: octaves(5), resonance: norm(0.3) },
    filterEnvelope: env.adsr({ attack: ms(2), decay: ms(200), sustain: norm(0), release: ms(50) }),
  }).id("swept");

  const play = (instrument: typeof flat, id: string) =>
    render(standalone(notes(["C2"], { duration: beats(2) }).sound(instrument).gain(dB(-6)).id(id), { executionContext: context }), "master");
  const [plain, sweep] = await Promise.all([play(flat, "flat-part"), play(swept, "swept-part")]);
  const plainValues = channel(inspectWav(await readFile(plain.path)));
  const sweepValues = channel(inspectWav(await readFile(sweep.path)));

  // The envelope opens the filter five octaves at NoteOn and closes it again
  // over its 200ms decay, so the sweep starts far brighter than the static
  // cutoff and lands back on it once the envelope reaches sustain 0.
  const onset = brightness(sweepValues, 100, 2_000);
  const tail = brightness(sweepValues, 24_000, 28_000);
  const flatOnset = brightness(plainValues, 100, 2_000);
  const flatTail = brightness(plainValues, 24_000, 28_000);
  assert(onset > tail * 4, `onset ${onset} should be far brighter than tail ${tail}`);
  assert(onset > flatOnset * 4, `a static cutoff must not sweep (${flatOnset})`);
  assert(Math.abs(tail - flatTail) < flatTail * 0.5, "the closed sweep must land back on its base cutoff");
  assert.notEqual(plain.nativePcmHash, sweep.nativePcmHash);
  // A filter driven to its open extreme must stay a filter, not diverge.
  assert(sweepValues.every((value) => Number.isFinite(value) && Math.abs(value) <= 1));

  // Two voices entering a beat apart each run the envelope from their own
  // NoteOn, so the later voice is bright where the first one has gone dark.
  const stagger = await render(standalone([
    notes(["C2"], { duration: beats(2) }).sound(swept).gain(dB(-8)).id("first"),
    notes(["G2"], { duration: beats(1) }).sound(swept.id("swept-late")).gain(dB(-8)).nudge(beats(1)).id("second"),
  ], { executionContext: context }), "master");
  const staggered = channel(inspectWav(await readFile(stagger.path)));
  const beatFrames = Math.round(0.5 * 48_000);
  const beforeSecondVoice = brightness(staggered, beatFrames - 2_400, beatFrames - 400);
  const afterSecondVoice = brightness(staggered, beatFrames + 100, beatFrames + 2_000);
  assert(
    afterSecondVoice > beforeSecondVoice * 2,
    `the second voice's own envelope must re-open the filter (${beforeSecondVoice} -> ${afterSecondVoice})`,
  );
});

test("a project-scoped LFO is seekable: any sub-range equals the full render's slice", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-e2e-lfo-"));
  const context = { projectRoot: root };
  const sweep = control.map(lfo.sine(hz(3)), {
    input: [bipolar(-1), bipolar(1)],
    output: [hz(220), hz(880)],
    curve: "exponential",
  });
  const project = standalone(sine(sweep).gain(dB(-9)).id("swept-tone"), { duration: sec(1), executionContext: context });
  const first = await render(project, "master");
  const second = await render(project, "master");
  assert.equal(first.nativePcmHash, second.nativePcmHash);

  const full = channel(inspectWav(await readFile(first.path)));
  // Ranges deliberately unaligned to the 512-frame block grid: a project-scoped
  // control must be replayed from project time zero, not from the block start.
  for (const [from, to] of [[0, 0.1], [0.137, 0.42], [0.5, 0.5107], [0.61, 1]] as const) {
    const part = channel(inspectWav(await readFile((await render(project, "master", { range: sec(from, to) })).path)));
    const offset = Math.round(from * 48_000);
    assert.equal(part.length, Math.round(to * 48_000) - offset, `frame count for ${from}..${to}`);
    for (let index = 0; index < part.length; index += 1) {
      assert.equal(part[index], full[offset + index], `sample ${index} of range ${from}..${to}`);
    }
  }

  // The modulation is audible and the rate is part of canonical identity.
  const slow = channel(inspectWav(await readFile((await render(
    standalone(sine(control.map(lfo.sine(hz(1)), { input: [bipolar(-1), bipolar(1)], output: [hz(220), hz(880)], curve: "exponential" })).gain(dB(-9)).id("swept-tone"), { duration: sec(1), executionContext: context }),
    "master",
  )).path)));
  assert.notEqual(estimatedFrequency(full.subarray(0, 12_000), 48_000), estimatedFrequency(slow.subarray(0, 12_000), 48_000));
});
