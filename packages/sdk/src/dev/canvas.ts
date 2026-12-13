import { randomUUID } from "node:crypto";
import { lstat, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { keysFor, validPassage, validSpec, validValues, type CanvasSnapshot, type CanvasSpec, type Values } from "../canvas.js";
import type { AudioProject } from "../project.js";
import type { ResolvedProject } from "../project-loader.js";
import { AudioCodeError } from "../units.js";

export function resolveCanvas(source: ResolvedProject, preview?: Values): {project: AudioProject; canvas?: CanvasSpec} {
  const definition = source.auditionCanvas;
  if (definition === undefined && !preview) return {project: source.project};
  if (!validSpec(definition) || !("preview" in definition) || typeof definition.preview !== "function") {
    throw new AudioCodeError("INVALID_CANVAS", "auditionCanvas needs valid controls, matching initial values and a preview function");
  }
  const canvas = canvasSpec(definition);
  if (!preview) return {project: source.project, canvas};
  if (!validValues(canvas.controls, preview)) throw new AudioCodeError("INVALID_CANVAS", "Unsupported preview values");
  // The actual default export is always authoritative for A/B and reverting.
  if (Object.keys(preview).every(k => preview[k] === canvas.initial[k])) return {project: source.project, canvas};
  const candidate = definition.preview(Object.freeze({...preview})) as AudioProject;
  if (candidate?.kind !== "audio-project-v0.1") {
    throw new AudioCodeError("INVALID_CANVAS", "preview must return an AudioProject");
  }
  return {project: {...candidate, executionContext: source.project.executionContext!}, canvas};
}

export function canvasSpec({controls, initial, layout, loopBars, panel}: CanvasSpec): CanvasSpec {
  return {controls, initial, ...(panel && {panel}), ...(layout && {layout}), ...(loopBars && {loopBars})};
}

export function openCanvas(canvas: CanvasSpec, sourceHash: string): CanvasSnapshot {
  return {...canvas, sourceHash, session: randomUUID(), values: canvas.initial, kept: {}, phase: "draft", passages: {}};
}

// One local receipt per listener and source generation. Never write into the
// project's score or take a path, value, or partial patch from the client.
export async function keepChoice(path: string, snapshot: CanvasSnapshot, body: Record<string, unknown>,
    audio: {durationFrames: number; sampleRate: number}, current: () => boolean): Promise<CanvasSnapshot> {
  const {id, action = "keep", passage} = body;
  const invalid = () => new AudioCodeError("INVALID_CANVAS", "Choose a valid part or passage in the current round");
  if (snapshot.phase === "finished") throw invalid();
  // A panel can expose part of a group. Keep and passage receipts are keyed by
  // the native owners so partial saves always contain complete control groups.
  const owners = snapshot.controls.filter(c => c.type !== "Panel");
  if (action === "capture") {
    // Every save has its own immutable identity and acknowledgement. Continue
    // previewing in the same live session with no source edit or remount.
    const history = snapshot.variations ?? [];
    const previous = history.at(-1);
    const number = (previous?.number ?? 0) + 1;
    const receipt = randomUUID();
    const kept = snapshot.values;
    if (passage !== undefined && (!validPassage(passage) || passage.endFrame > audio.durationFrames ||
        passage.sampleRate !== audio.sampleRate)) throw invalid();
    const passages = passage === undefined ? {} : Object.fromEntries(owners.map(c => [c.id, passage]));
    await writeReceipt(path, receipt, {version: 3, project: basename(path), sourceHash: snapshot.sourceHash,
      initial: snapshot.initial, kept, phase: "finished", passages, updatedAt: new Date().toISOString(),
      variation: {number, canvas: snapshot.session, previous: previous?.receipt}}, current);
    return {...snapshot, kept, passages, variations: [...history.slice(-11), {receipt, number, values: kept}]};
  }
  const kept = {...snapshot.kept}, passages = {...snapshot.passages};
  if (action === "finish") {
    if (!Object.keys(kept).length) throw invalid();
  } else {
    const control = owners.find(c => c.id === id);
    if (!control || (action !== "remove" && action !== "keep")) throw invalid();
    delete passages[control.id];
    for (const key of keysFor(control)) {
      if (action === "remove") delete kept[key];
      else kept[key] = snapshot.values[key]!;
    }
    if (action === "keep" && passage !== undefined) {
      if (!validPassage(passage) || passage.endFrame > audio.durationFrames || passage.sampleRate !== audio.sampleRate) throw invalid();
      passages[control.id] = passage;
    }
  }
  const phase = action === "finish" || action === "keep" && owners.length === 1 ? "finished" : "draft";
  const receipt = {version: 2, project: basename(path), sourceHash: snapshot.sourceHash,
    initial: snapshot.initial, kept, phase, passages, updatedAt: new Date().toISOString()};
  await writeReceipt(path, snapshot.session, receipt, current);
  return {...snapshot, kept, phase, passages};
}

async function writeReceipt(path: string, session: string, receipt: object, current: () => boolean) {
  let directory = dirname(path);
  for (const segment of [".audio", "canvas", basename(path)]) {
    directory = join(directory, segment);
    await mkdir(directory, {mode: 0o700}).catch(error => { if (error.code !== "EEXIST") throw error; });
    if (!(await lstat(directory)).isDirectory()) throw new AudioCodeError("INVALID_CANVAS", "Invalid Canvas feedback directory");
  }
  const file = join(directory, session + ".json");
  const temp = join(directory, randomUUID() + ".tmp");
  await writeFile(temp, JSON.stringify(receipt, null, 2) + "\n", {flag: "wx", mode: 0o600});
  try {
    if (!current()) throw new AudioCodeError("UNKNOWN_REVISION", "The project changed before Keep");
    await rename(temp, file);
  } finally { await unlink(temp).catch(() => {}); }
}
