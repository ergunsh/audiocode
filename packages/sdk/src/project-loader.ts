import { access } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { AudioProject } from "./project.js";
import { AudioCodeError } from "./units.js";

export interface ResolvedProject {
  readonly project: AudioProject;
  readonly songTitle?: string;
  readonly takeNote?: string;
  readonly auditionCanvas?: unknown;
  readonly path: string;
}

export async function resolveProjectPath(explicit?: string): Promise<string> {
  const path = resolve(explicit ?? resolve(process.cwd(), "audiocode.project.ts"));
  try {
    await access(path);
  } catch {
    throw new AudioCodeError("PROJECT_NOT_FOUND", `project module not found: ${path}`);
  }
  return path;
}

/** Shared one-use project discovery/evaluation for CLI commands and dev startup. */
export async function resolveProject(explicit?: string): Promise<ResolvedProject> {
  const path = await resolveProjectPath(explicit);
  const module = await import(`${pathToFileURL(path).href}?build=${Date.now()}`) as { default?: AudioProject; auditionCanvas?: unknown; songTitle?: unknown; takeNote?: unknown };
  if (!module.default || module.default.kind !== "audio-project-v0.1") {
    throw new AudioCodeError("INVALID_PROJECT_EXPORT", "project module must default-export an AudioProject");
  }
  const projectRoot = dirname(path);
  const project = module.default.executionContext
    ? module.default
    : Object.freeze({
      ...module.default,
      executionContext: Object.freeze({ projectRoot, artifactRoot: resolve(projectRoot, ".audio") }),
    });
  // Presentation metadata never enters the authored project or its hash.
  const text = (value: unknown) => typeof value === "string" && value.trim() && value.length <= 128 &&
    !/[\x00-\x1f]/.test(value) ? value.trim() : undefined;
  const songTitle = text(module.songTitle), takeNote = text(module.takeNote);
  return { project, path, auditionCanvas: module.auditionCanvas, ...(songTitle && {songTitle}), ...(takeNote && {takeNote}) };
}
