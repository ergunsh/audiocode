import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { startDev, stopDev } from "./support/dev-process.js";

const execFileAsync = promisify(execFile);

test("the packed audiocode executable serves its bundled player outside the checkout", async t => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-dev-packed-"));
  t.after(() => rm(root, {recursive: true, force: true}));
  const packed = resolve(root, "packed");
  const consumer = resolve(root, "consumer");
  const npmEnv = { ...process.env, npm_config_cache: resolve(root, "npm-cache") };
  await Promise.all([mkdir(packed), mkdir(consumer)]);
  const { stdout } = await execFileAsync("npm", ["pack", "--json", "--pack-destination", packed], {
    encoding: "utf8",
    env: npmEnv,
  });
  const packResult = JSON.parse(stdout) as [{ filename: string; files: { path: string }[] }];
  assert(packResult[0]!.files.some((entry) => entry.path === "dist/dev/companion/index.html"));
  const tarball = resolve(packed, packResult[0]!.filename);
  await writeFile(resolve(consumer, "package.json"), `${JSON.stringify({ private: true, type: "module" }, null, 2)}\n`);
  await execFileAsync("npm", ["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", "--no-package-lock", tarball], {
    cwd: consumer,
    encoding: "utf8",
    env: npmEnv,
  });
  const projectPath = resolve(consumer, "song.js");
  await writeFile(projectPath, "import { standalone, sine, hz, sec } from 'audiocode';\nexport default standalone(sine(hz(220)).id('packed-tone'), { duration: sec(0.02) });\n");
  const started = await startDev(projectPath, undefined, resolve(consumer, "node_modules/.bin/audiocode"), {AUDIOCODE_ENGINE: undefined});
  try {
    const page = await fetch(new URL(started.startup.url).origin);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /AudioCode companion/);
  } finally {
    await stopDev(started);
  }
});
