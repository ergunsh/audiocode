import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AudioCodeError } from "./units.js";

export function packagedEnginePath(root: string): string {
  if (!["darwin", "linux"].includes(process.platform) || !["arm64", "x64"].includes(process.arch)) {
    throw new AudioCodeError("UNSUPPORTED_PLATFORM", `unsupported native host: ${process.platform}-${process.arch}`);
  }
  // A multi-host archive never falls back to another host's executable.
  if (existsSync(resolve(root, "native"))) {
    return resolve(root, "native", `${process.platform}-${process.arch}`, "audio-engine");
  }
  return resolve(root, "engine/target/release/audio-engine");
}

export function resolveNativeEngine(): string {
  if (process.env.AUDIOCODE_ENGINE) return resolve(process.env.AUDIOCODE_ENGINE);
  const here = dirname(fileURLToPath(import.meta.url));
  const roots = [resolve(here, ".."), resolve(here, "../../../..")];
  const paths = roots.map(packagedEnginePath);
  return paths.find(existsSync) ?? paths[0]!;
}
