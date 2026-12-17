import { resolveNativeEngine } from "./native-engine.js";
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import type { AssetIR, LockfileData } from "./ir.js";
import { AudioCodeError } from "./units.js";

const execFileAsync = promisify(execFile);



export interface SampleEntry extends AssetIR {}

export class SampleRegistry {
  readonly projectRoot: string;
  readonly manifestPath: string;
  readonly artifactRoot: string;
  constructor(projectRoot: string) {
    this.projectRoot = resolve(projectRoot);
    this.artifactRoot = resolve(this.projectRoot, ".audio");
    this.manifestPath = resolve(this.artifactRoot, "manifest.lock");
  }
  async import(path: string, options: {
    as: string;
    /** @deprecated Ignored. Use render(...).measurements with analysis or export intent. */
    characterize?: boolean;
  }): Promise<SampleEntry> {
    try {
      const result = await execFileAsync(resolveNativeEngine(), ["import", "--source", resolve(path), "--as", options.as, "--project-root", this.projectRoot, "--artifact-root", this.artifactRoot], { encoding: "utf8" });
      return JSON.parse(result.stdout) as SampleEntry;
    } catch (error) {
      const failure = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
      if (failure.code === "ENOENT") throw new AudioCodeError("ENGINE_NOT_BUILT", "native engine is missing; run npm run build:engine");
      throw new AudioCodeError("ASSET_IMPORT_FAILED", failure.stderr?.trim() || failure.message);
    }
  }
  async entries(): Promise<LockfileData> {
    try { return JSON.parse(await readFile(this.manifestPath, "utf8")) as LockfileData; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { schemaVersion: "1", samples: {} };
      throw error;
    }
  }
  async exists(logicalName: string): Promise<boolean> { return (await this.entries()).samples[logicalName] !== undefined; }
  async list(prefix = ""): Promise<SampleEntry[]> { return Object.values((await this.entries()).samples).filter((entry) => entry.logicalName.startsWith(prefix)); }
}

export function registry(projectRoot: string): SampleRegistry { return new SampleRegistry(projectRoot); }
