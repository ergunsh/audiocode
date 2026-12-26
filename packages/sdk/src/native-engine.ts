import { existsSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { engineBackend, hostEngineFile, localEngineFile } from "./engine-backend.js";
import { AudioCodeError } from "./units.js";

export function packagedEnginePath(root: string, backend = engineBackend()): string {
  if (!["darwin", "linux"].includes(process.platform) || !["arm64", "x64"].includes(process.arch)) {
    throw new AudioCodeError("UNSUPPORTED_PLATFORM", `unsupported native host: ${process.platform}-${process.arch}`);
  }
  // A multi-host archive never falls back to another host's executable.
  if (existsSync(resolve(root, "native"))) {
    return resolve(root, "native", `${process.platform}-${process.arch}`, hostEngineFile(backend));
  }
  return resolve(root, "engine/target", localEngineFile(backend));
}

export function resolveNativeEngine(): string {
  if (process.env.AUDIOCODE_ENGINE) return resolve(process.env.AUDIOCODE_ENGINE);
  const here = dirname(fileURLToPath(import.meta.url));
  // Only test output is nested under dist-tests/packages/sdk/src. Resolve
  // the root from the module layout before looking for an executable. A
  // partial installation must never pick up an unrelated ancestor build.
  const source = basename(here) === "src" && basename(dirname(here)) === "sdk";
  const parent = resolve(here, source ? "../../.." : "..");
  const root = source && basename(parent) === "dist-tests" ? dirname(parent) : parent;
  const backend = engineBackend();
  const file = packagedEnginePath(root, backend);
  if (!existsSync(file)) {
    const build = backend === "blood" ? "npm run build:engine:blood" : "AUDIOCODE_BACKEND=rust npm run build:engine";
    throw new AudioCodeError("ENGINE_NOT_FOUND",
      "Missing " + backend + " engine. Install a package for this host, set AUDIOCODE_ENGINE or build from source with " + build + ".");
  }
  return file;
}
