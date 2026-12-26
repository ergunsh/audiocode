import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { defaultBackend, engineBackend, hostEngineFile, localEngineFile } from "../packages/sdk/src/engine-backend.js";
import { packagedEnginePath, resolveNativeEngine } from "../packages/sdk/src/native-engine.js";

test("engine selection is explicit and rejects misspelled backend names", () => {
  assert.equal(engineBackend(""), defaultBackend);
  assert.equal(engineBackend("rust"), "rust");
  assert.equal(engineBackend("blood"), "blood");
  assert.throws(() => engineBackend("bload"), /AUDIOCODE_BACKEND/);
  assert.equal(localEngineFile("rust"), "release/audio-engine");
  assert.equal(localEngineFile("blood"), "blood/release/audio-engine");
  assert.equal(hostEngineFile("rust"), "audio-engine");
  assert.equal(hostEngineFile("blood"), "audio-engine-blood");
});

test("explicit paths override backend lookup including an invalid environment value", t => {
  const { AUDIOCODE_BACKEND, AUDIOCODE_ENGINE } = process.env;
  t.after(() => {
    if (AUDIOCODE_BACKEND === undefined) delete process.env.AUDIOCODE_BACKEND;
    else process.env.AUDIOCODE_BACKEND = AUDIOCODE_BACKEND;
    if (AUDIOCODE_ENGINE === undefined) delete process.env.AUDIOCODE_ENGINE;
    else process.env.AUDIOCODE_ENGINE = AUDIOCODE_ENGINE;
  });
  delete process.env.AUDIOCODE_BACKEND;
  assert.equal(engineBackend(), defaultBackend);
  process.env.AUDIOCODE_BACKEND = "invalid";
  process.env.AUDIOCODE_ENGINE = "custom/audio-engine";
  assert.equal(resolveNativeEngine(), resolve("custom/audio-engine"));
  delete process.env.AUDIOCODE_ENGINE;
  assert.throws(resolveNativeEngine, /AUDIOCODE_BACKEND/);
});

test("a host archive never substitutes Rust or a local executable for missing Blood", async t => {
  const root = await mkdtemp(join(tmpdir(), "audiocode-selector-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const local = join(root, "engine/target/blood/release");
  await mkdir(local, { recursive: true });
  await writeFile(join(local, "audio-engine"), "local");
  assert.equal(packagedEnginePath(root, "blood"), join(local, "audio-engine"));
  const host = join(root, "native", process.platform + "-" + process.arch);
  await mkdir(host, { recursive: true });
  await writeFile(join(host, "audio-engine"), "rust");
  assert.equal(packagedEnginePath(root, "rust"), join(host, "audio-engine"));
  assert.equal(packagedEnginePath(root, "blood"), join(host, "audio-engine-blood"));
});
