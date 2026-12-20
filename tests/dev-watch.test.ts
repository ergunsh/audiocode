import assert from "node:assert/strict";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { discoverWatchFiles } from "../packages/sdk/src/dev/dependencies.js";
import { DevFileWatcher } from "../packages/sdk/src/dev/watcher.js";

test("filesystem notifications and fallback polling report one unchanged save once", async () => {
  const root = await mkdtemp(join(tmpdir(), "audiocode-watch-deduplicate-"));
  const file = join(root, "settings.ts");
  const received: string[][] = [];
  const watcher = new DevFileWatcher(paths => received.push([...paths]));
  try {
    await writeFile(file, "export const gain = 0;\n");
    await watcher.replace([file]);
    await delay(100);
    await writeFile(file, "export const gain = -3;\n");
    // Keep evaluation open across two fallback polls. Re-observing this same
    // file version must not cancel it or queue a semantic-noop generation.
    await delay(850);
    assert.deepEqual(received, [[file]]);
  } finally {
    watcher.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("replacing watch ownership preserves a save pending after evaluation", async () => {
  const root = await mkdtemp(join(tmpdir(), "audiocode-watch-pending-"));
  const file = join(root, "settings.ts");
  const replacement = join(root, "replacement.ts");
  const received: string[][] = [];
  const watcher = new DevFileWatcher(paths => received.push([...paths]));
  try {
    await writeFile(file, "export const gain = 0;\n");
    await watcher.replace([file]);
    await writeFile(file, "export const gain = -3;\n");
    await watcher.replace([file]);
    await delay(500);
    assert.deepEqual(received, [[file]], "a new watch snapshot must not acknowledge an unreported save");
    await writeFile(replacement, "export const gain = -6;\n");
    await rename(replacement, file);
    await delay(500);
    assert.deepEqual(received, [[file], [file]], "atomic editor replacement remains visible");
    await rm(file);
    await delay(500);
    await writeFile(file, "export const gain = -9;\n");
    await delay(500);
    assert.deepEqual(received, [[file], [file], [file], [file]], "deletion and recreation remain visible");
    watcher.close();
    await writeFile(file, "export const gain = -12;\n");
    await delay(400);
    assert.equal(received.length, 4);
  } finally {
    watcher.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("a same-size import change retires the old dependency and watches the new one", async () => {
  const root = await mkdtemp(join(tmpdir(), "audiocode-watch-imports-"));
  const entry = join(root, "song.ts");
  const old = join(root, "old.ts");
  const next = join(root, "new.ts");
  const received: string[][] = [];
  const watcher = new DevFileWatcher(paths => received.push([...paths]));
  try {
    await Promise.all([entry, old, next].map(path => writeFile(path, "export default 1;")));
    await watcher.replace([entry, old]);
    await watcher.replace([entry, next]);
    await watcher.replace([next, entry]);
    await Promise.all([old, next].map(path => writeFile(path, "export default 220;")));
    await delay(500);
    assert.deepEqual(received, [[next]]);
  } finally {
    watcher.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("watch discovery follows multiline imports and re-exports recursively", async () => {
  const root = await mkdtemp(join(tmpdir(), "audiocode-watch-multiline-"));
  try {
    await writeFile(join(root, "song.ts"), 'import {\n  frequency,\n} from "./voice.ts";\nexport default frequency;\n');
    await writeFile(join(root, "voice.ts"), 'export {\n  frequency,\n} from "./notes.ts";\n');
    await writeFile(join(root, "notes.ts"), "export const frequency = 220;\n");
    const files = await discoverWatchFiles(join(root, "song.ts"), root, join(root, ".audio"), []);
    for (const name of ["song.ts", "voice.ts", "notes.ts"]) {
      assert(files.includes(join(root, name)), `multiline dependency ${name} must be watched`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
