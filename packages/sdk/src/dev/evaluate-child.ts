#!/usr/bin/env node
import { resolveCanvas } from "./canvas.js";
import type { Values } from "../canvas.js";
import { stableStringify } from "../canonical.js";
import { resolveProject } from "../project-loader.js";
import { effectBinding } from "../project-effect.js";
import { validValues } from "../canvas.js";
import { prepareProject, type EffectPreview } from "../runtime.js";
import { AudioCodeError } from "../units.js";
import { discoverWatchFiles } from "./dependencies.js";
import { PreparedProjects } from "./prepared-projects.js";
import { PatternCache } from "../ir.js";
import { stripTypeScriptTypes } from "node:module";

interface ChildRequest {
  readonly projectPath: string;
  readonly preview?: Values;
  readonly publishSource?: boolean;
  readonly watchRoots: readonly string[];
}

// This process belongs to a single selection and source generation. Rebuilds
// always start another process, including for changes in imported modules.
let loaded: Awaited<ReturnType<typeof resolveProject>> | undefined;
const variants = new PreparedProjects();
const patterns = new PatternCache();
let direct: EffectPreview | undefined;
async function evaluate({projectPath, watchRoots, preview, publishSource}: ChildRequest) {
  const startedAt = Date.now();
  const source = loaded ??= await resolveProject(projectPath);
  const {path} = source;
  const definition = resolveCanvas(source);
  const variant = stableStringify(preview ?? definition.canvas?.initial ?? {});
  const publish = (preview || publishSource) && process.send
    ? (published:import("../runtime.js").PreparedProject) => process.send?.({published}) : undefined;
  if (preview) {
    const cached = await variants.get(path, watchRoots, variant);
    if (cached) {
      publish?.(cached.prepared);
      return cached;
    }
  }
  const {canvas} = definition;
  const binding = !preview && effectBinding(source.project, source.auditionCanvas);
  const result = preview && direct && canvas && validValues(canvas.controls,preview)
    ? await direct(preview,publish)
    : await prepareProject(preview ? resolveCanvas(source,preview).project : source.project, publish,
        binding ? {...binding,save: fn => {direct=fn;}} : undefined, canvas ? patterns : undefined);
  const watchFiles = await discoverWatchFiles(path, result.prepared.projectRoot,
    result.prepared.artifactRoot, watchRoots);
  const value = {path, ...(canvas && {canvas}), ...(source.songTitle && {songTitle: source.songTitle}),
    ...(source.takeNote && {takeNote: source.takeNote}), ...result, watchFiles};
  if (canvas) await variants.remember(value, watchRoots, startedAt, variant);
  return value;
}

async function reply(request: ChildRequest) {
  try {
    const result = JSON.stringify({ok:true, ...await evaluate(request)});
    if (Buffer.byteLength(result) > 2 * 1024 * 1024)
      throw new AudioCodeError("PROJECT_EVALUATION_FAILED", "evaluation result exceeds 2 MiB");
    return result;
  } catch (error) {
    const failure = error instanceof AudioCodeError
      ? error
      : new AudioCodeError("PROJECT_EVALUATION_FAILED", error instanceof Error ? error.message : String(error));
    return JSON.stringify({ok:false, error:{code:failure.code, message:failure.message, details:failure.details}});
  }
}

if (process.send) {
  process.on("message", async (request: ChildRequest | "warm") => {
    if (request === "warm") {
      // Initialize Node's TypeScript parser without reading any user files.
      stripTypeScriptTypes("");
      return;
    }
    process.send?.(await reply(request));
  });
  process.on("disconnect", () => process.exit());
} else {
  // A prior CLI can be serving an open tab across a local SDK rebuild.
  const text = await reply(JSON.parse(Buffer.from(process.argv[2]!, "base64url").toString("utf8")));
  console.log(text);
  if (!JSON.parse(text).ok) process.exitCode = 1;
}
