import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { defaultBackend, engineBackend, hostEngineFile, localEngineFile } from "../packages/sdk/src/engine-backend.js";
import { packagedEnginePath, resolveNativeEngine } from "../packages/sdk/src/native-engine.js";

test("engine selection is explicit and rejects misspelled backend names", () => {
  assert.equal(defaultBackend, "blood");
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

test("an installed SDK only uses the requested executable in its own package", async t => {
  const root = await mkdtemp(join(tmpdir(), "audiocode-installed-selector-"));
  const { AUDIOCODE_BACKEND, AUDIOCODE_ENGINE } = process.env;
  t.after(async () => {
    if (AUDIOCODE_BACKEND === undefined) delete process.env.AUDIOCODE_BACKEND;
    else process.env.AUDIOCODE_BACKEND = AUDIOCODE_BACKEND;
    if (AUDIOCODE_ENGINE === undefined) delete process.env.AUDIOCODE_ENGINE;
    else process.env.AUDIOCODE_ENGINE = AUDIOCODE_ENGINE;
    await rm(root, { force: true, recursive: true });
  });
  const pkg = join(root, "consumer/node_modules/audiocode");
  const dist = join(pkg, "dist");
  await mkdir(dist, { recursive: true });
  await writeFile(join(pkg, "package.json"), '{"type":"module"}');
  for (const file of ["native-engine.js", "engine-backend.js", "units.js"]) {
    await copyFile(new URL("../packages/sdk/src/" + file, import.meta.url), join(dist, file));
  }
  const sdk = await import(pathToFileURL(join(dist, "native-engine.js")).href);
  const target = process.platform + "-" + process.arch;
  await mkdir(join(pkg, "native", target), { recursive: true });
  await mkdir(join(root, "native", target), { recursive: true });
  delete process.env.AUDIOCODE_ENGINE;
  for (const backend of ["rust", "blood"] as const) {
    process.env.AUDIOCODE_BACKEND = backend;
    const name = hostEngineFile(backend);
    const expected = join(pkg, "native", target, name);
    await writeFile(join(root, "native", target, name), "unrelated");
    assert.throws(() => sdk.resolveNativeEngine(), { code: "ENGINE_NOT_FOUND" });
    await writeFile(expected, "installed");
    assert.equal(sdk.resolveNativeEngine(), expected);
  }
});
