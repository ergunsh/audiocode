#!/usr/bin/env node
// Renders a project and checks the invariants that must hold for every project,
// whatever it contains. Write an ordinary .ts project, point this at it, and
// anything it reports is a bug in the system rather than in the project.
//
//   node scripts/probe-project.mjs path/to/project.ts
//
// Exits non-zero if any invariant fails.

import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { nearestFrame } from "./probe-frame-rounding.mjs";

const target = process.argv[2];
if (!target) throw new Error("usage: probe-project.mjs <project.ts>");

const dist = resolve(import.meta.dirname, "../dist");
const { build, render } = await import(`${dist}/runtime.js`);

const failures = [];
const notes = [];
const check = (ok, message) => { (ok ? notes : failures).push(message); return ok; };

async function loadProject(path) {
  // Import the original module exactly where the CLI does. Relocating emitted
  // JavaScript changes `import.meta.dirname`, which silently changes an
  // explicitly authored project/artifact capability root and breaks assets.
  const module = await import(`${pathToFileURL(path).href}?probe=${Date.now()}`);
  if (!module.default) throw new Error("project must default-export an AudioProject");
  return module.default;
}

// Interleaved stereo samples, for whole-output and exact slice comparisons.
function pcm(buffer) {
  const frames = (buffer.length - 44) / 8;
  const samples = new Float32Array(frames * 2);
  for (let index = 0; index < samples.length; index += 1) samples[index] = buffer.readFloatLE(44 + index * 4);
  return samples;
}

// Clipped sample count across BOTH channels, which is what the engine reports.
function clippedSamples(buffer) {
  const frames = (buffer.length - 44) / 8;
  let count = 0;
  for (let index = 0; index < frames; index += 1) {
    if (Math.abs(buffer.readFloatLE(44 + index * 8)) >= 1) count += 1;
    if (Math.abs(buffer.readFloatLE(44 + index * 8 + 4)) >= 1) count += 1;
  }
  return count;
}

const project = await loadProject(resolve(target));

// 1. Build must succeed, and the two implementations must agree on the hash.
//    `build` raises CANONICALIZATION_MISMATCH itself when they do not.
let built;
try {
  built = await build(project);
  check(built.ok, "build succeeds");
} catch (error) {
  failures.push(`build failed: ${error.code ?? ""} ${error.message}`);
}

// 2. Render must succeed. A project may legitimately be refused (voice
//    overflow, a ceiling violation on export); that is reported, not asserted.
let first;
try {
  first = await render(project, "master");
} catch (error) {
  console.log(JSON.stringify({ ok: false, refused: { code: error.code, message: error.message } }, null, 2));
  process.exit(failures.length > 0 ? 1 : 0);
}

const firstBuffer = await readFile(first.path);
const samples = pcm(firstBuffer);
check(samples.length > 0, "render produces frames");
check(samples.every(Number.isFinite), "every sample is finite");
check(samples.some((value) => value !== 0), "render is not silent");

// 3. Determinism: the same project renders byte-identically.
const second = await render(project, "master");
check(first.nativePcmHash === second.nativePcmHash, "repeated renders are byte-identical");
check(first.renderHash === second.renderHash, "repeated renders share a render hash");

// 4. Exact partial rendering: any authored sub-range equals a full truncated
// render's slice. The default full render may append an effect/graph tail, and
// those response frames are not themselves a legal authored range endpoint.
const truncated = await render(project, "master", { tail: "truncate" });
const sourceSamples = pcm(await readFile(truncated.path));
const seconds = sourceSamples.length / 2 / 48000;
const nearEnd = Math.max(0, (sourceSamples.length / 2 - 1) / 48000);
const { sec } = await import(`${dist}/index.js`);
for (const [from, to] of [[0, Math.min(0.05, seconds / 4)], [seconds / 3, seconds * 2 / 3], [seconds / 2, nearEnd]]) {
  if (!(to > from)) continue;
  const part = pcm(await readFile((await render(project, "master", { range: sec(from, to) })).path));
  const offset = nearestFrame(from);
  const expected = nearestFrame(to) - offset;
  if (!check(part.length === expected * 2, `range ${from.toFixed(3)}..${to.toFixed(3)} has ${expected} frames`)) continue;
  let mismatch = -1;
  for (let index = 0; index < part.length; index += 1) {
    if (part[index] !== sourceSamples[offset * 2 + index]) { mismatch = index; break; }
  }
  check(mismatch === -1, `range ${from.toFixed(3)}..${to.toFixed(3)} equals the full render's slice${mismatch === -1 ? "" : ` (differs at frame ${Math.floor(mismatch / 2)}, channel ${mismatch % 2})`}`);
}

// 5. Measurements must describe the audio that was actually produced.
let peak = 0;
for (const value of samples) peak = Math.max(peak, Math.abs(value));
const reported = first.measurements.peak.sample.value?.value;
if (reported !== undefined) {
  const measured = 20 * Math.log10(peak);
  check(Math.abs(reported - measured) < 0.01, `reported peak ${reported.toFixed(3)} matches the PCM ${measured.toFixed(3)} dBFS`);
}
const clipped = clippedSamples(firstBuffer);
check(first.measurements.clipping.samples === clipped, `reported clipping ${first.measurements.clipping.samples} matches the PCM ${clipped}`);

console.log(JSON.stringify({
  ok: failures.length === 0,
  frames: samples.length / 2,
  sourceFrames: sourceSamples.length / 2,
  seconds: Number((samples.length / 2 / 48000).toFixed(4)),
  sourceSeconds: Number(seconds.toFixed(4)),
  peakDbfs: Number((20 * Math.log10(peak)).toFixed(3)),
  clippedSamples: clipped,
  diagnostics: first.diagnostics,
  checked: notes.length,
  failures,
}, null, 2));
process.exit(failures.length === 0 ? 0 : 1);
