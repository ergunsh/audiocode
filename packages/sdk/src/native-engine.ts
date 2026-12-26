import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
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
  const roots = [resolve(here, ".."), resolve(here, "../../../..")];
  const backend = engineBackend();
  const paths = roots.map(root => packagedEnginePath(root, backend));
  const found = paths.find(existsSync);
  if (!found && backend === "blood") {
    throw new AudioCodeError("ENGINE_NOT_FOUND", "Blood engine unavailable for this host. Build with npm run build:engine:blood or set AUDIOCODE_ENGINE.");
  }
  return found ?? paths[0]!;
}
