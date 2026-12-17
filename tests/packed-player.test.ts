import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

  await t.test("checked preview rejects errors before startup and shares one isolated build with the listener", async () => {
    const cli = resolve(consumer, "node_modules/.bin/audiocode");
    const entry = resolve(consumer, "score.ts");
    const marker = resolve(consumer, "evaluations");
    const source = `
      import { appendFileSync } from 'node:fs';
      import { standalone, sine, hz, sec } from 'audiocode';
      appendFileSync(${JSON.stringify(marker)}, 'x');
      export default standalone(sine(hz(330)), {duration: sec(1)});
    `;
    await writeFile(resolve(consumer, "tsconfig.json"), JSON.stringify({
      compilerOptions: {module: "NodeNext", strict: true, skipLibCheck: true, types: ["node"]},
      files: ["score.ts"],
    }));
    const checked = (file: string) => startDev(file, undefined, cli, {AUDIOCODE_ENGINE: undefined}, ["--check", "--reuse"]);
    await writeFile(entry, source + 'const bad: number = "wrong";');
    await assert.rejects(checked(entry), /TS2322/);
    await assert.rejects(readFile(marker), {code: "ENOENT"});
    await writeFile(entry, source);
    await assert.rejects(checked(projectPath), /does not include/);
    await writeFile(entry, 'export default {};');
    await assert.rejects(checked(entry), /default-export an AudioProject/);
    await writeFile(entry, source);
    const dev = await checked(entry);
    try {
      assert.equal(await readFile(marker, "utf8"), "x");
      const {origin, hash} = new URL(dev.startup.url);
      const post = (path: string, body: unknown, cookie = "") => fetch(origin + path, {
        method: "POST", headers: {Origin: origin, "Content-Type": "application/json", Cookie: cookie},
        body: JSON.stringify(body),
      });
      const auth = await post("/api/bootstrap", {capability: hash.slice("#bootstrap=".length)});
      const cookie = auth.headers.get("set-cookie")!.split(";")[0]!;
      const {selected} = await auth.json() as {selected: string};
      const listener = "checked_preview_listener";
      const select = async (intent: number) => {
        const reply = await post("/api/workspace/select", {listener, project: selected, intent}, cookie);
        assert.equal(reply.status, 202);
        const deadline = Date.now() + 10000;
        while (Date.now() < deadline) {
          const response = await fetch(origin + "/api/workspace?listener=" + listener, {headers: {Origin: origin, Cookie: cookie}});
          const {workspace} = await response.json() as {workspace: {status: string}};
          if (workspace.status === "ready") return;
          assert.equal(workspace.status, "building");
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.fail("checked preview did not become ready");
      };
      await select(1);
      assert.equal(await readFile(marker, "utf8"), "x");
      await post("/api/workspace/release", {listener}, cookie);
      await writeFile(entry, source.replace("330", "440"));
      await select(3);
      assert.equal(await readFile(marker, "utf8"), "xx");
    } finally {
      await stopDev(dev);
    }
  });
});
