import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseRenderArguments } from "../packages/sdk/src/cli-render.js";
import { inspectWav } from "./audio-helpers.js";

test("render accepts a single target, an optional project and unique supported flags", () => {
  for (const args of [
    [], [""], ["--summary"], ["master", ""], ["master", "a.ts", "b.ts"],
    ["master", "--stem", "bass"], ["master", "--state-accuracy", "approximate"],
    ["master", "--dry-run"], ["master", "--json", "--json"], ["master", "--summary", "--summary"],
    ["master", "--intent", "preview", "--intent", "export"], ["master", "--seed", "0", "--seed", "0"],
    ["master", "--sample-rate"], ["master", "--sample-rate", "--json"],
  ]) {
    assert.throws(() => parseRenderArguments(args), { code: "INVALID_COMMAND" }, JSON.stringify(args));
  }
  assert.deepEqual(parseRenderArguments(["master"]).options, {});
  const parsed = parseRenderArguments(["--json", "bass", "--intent", "inspection", "song.ts", "--seed", "-5",
    "--sample-rate", "96000", "--quality", "final", "--range", "all", "--encoding", "wav-pcm24", "--tail", "auto"]);
  assert.deepEqual(parsed, { target: "bass", projectPath: "song.ts", summary: false, options: {
    intent: "inspection", quality: "final", seed: -5, sampleRate: 96000, range: "all", encoding: "wav-pcm24", tail: "auto",
  } });
});

test("render rejects bad values instead of dropping them or using defaults", () => {
  for (const args of [
    ["--sample-rate", "nope"], ["--sample-rate", "0"], ["--sample-rate", "32000"], ["--sample-rate", "48e3"],
    ["--intent", "mix"], ["--quality", ""], ["--encoding", "mp3"], ["--intent", "export", "--quality", "preview"],
    ["--seed", ""], ["--seed", "0.5"], ["--seed", "9007199254740993"],
    ["--tail", "forever"], ["--tail", "ms:-1"], ["--tail", "ms:3600000.1"],
  ]) {
    assert.throws(() => parseRenderArguments(["master", ...args]), { code: "INVALID_RENDER_OPTIONS" }, JSON.stringify(args));
  }
  for (const range of ["bars:1..8", "seconds:-1..2", "seconds:2..1", "seconds:1..1", "seconds:0..0.00001"]) {
    assert.throws(() => parseRenderArguments(["master", "--range", range]), { code: "INVALID_TIME_RANGE" }, range);
  }
  // The same interval rounds to one frame at 96 kHz, regardless of flag order.
  assert.equal(parseRenderArguments(["master", "--range", "seconds:0..0.00001", "--sample-rate", "96000"]).options.sampleRate, 96000);
});

test("the render CLI rejects invalid requests before executing the project and honors valid settings", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "audiocode-cli-render-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL("../packages/sdk/src/cli.js", import.meta.url));
  const sdk = new URL("../packages/sdk/src/index.js", import.meta.url).href;
  await writeFile(join(cwd, "audiocode.project.ts"), `
    import { writeFileSync } from "node:fs";
    import { sine, hz, dB, standalone, sec } from ${JSON.stringify(sdk)};
    writeFileSync("evaluated", "yes");
    export default standalone(sine(hz(440)).gain(dB(-12)), { duration: sec(0.1) });
  `);
  function run(args: string[], status: number) {
    const result = spawnSync(process.execPath, [cli, "render", "master", ...args, "--json"], { cwd, encoding: "utf8" });
    assert.equal(result.status, status, result.stdout + result.stderr);
    assert.ok(result.stdout, result.stderr);
    return JSON.parse(result.stdout);
  }
  const invalid = run(["--sample-rate", "nope"], 1);
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error.code, "INVALID_RENDER_OPTIONS");
  assert.deepEqual(await readdir(cwd), ["audiocode.project.ts"]);
  const result = run(["--range", "seconds:0.01..0.05", "--sample-rate", "44100", "--tail", "ms:0", "--seed", "0",
    "--encoding", "wav-f32", "--intent", "preview", "--summary"], 0);
  assert.equal(result.summary, true);
  assert.equal(result.measurements.detail, "basic");
  assert.equal(await readFile(join(cwd, "evaluated"), "utf8"), "yes");
  const wav = inspectWav(await readFile(result.path));
  assert.equal(wav.sampleRate, 44100);
  assert.equal(wav.frames, 1764);

  const alias = run(["--intent", "inspection"], 0);
  const analysis = run(["--intent", "analysis"], 0);
  assert.equal(analysis.cached, true);
  assert.equal(alias.renderHash, analysis.renderHash);
  assert.equal(alias.manifestPath, analysis.manifestPath);
  assert.equal(JSON.parse(await readFile(alias.manifestPath, "utf8")).intent, "analysis");
  assert.equal(alias.measurements.detail, "full");
  assert.equal(alias.analysisTaps.length, 1);
  assert.deepEqual(alias.analysisTaps, analysis.analysisTaps);
});
