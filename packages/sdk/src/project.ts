import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Buffer } from "./assets.js";
import { Materialization, Signal } from "./graph.js";
import { PlayablePattern } from "./playable.js";
import { Pattern } from "./pattern.js";
import { Arrangement } from "./arrangement.js";
import { Clip } from "./arrangement.js";
import { Bus, Master, duckSpec, sendSpec } from "./mix.js";
import type { Bpm, DbTP, Ms, Seconds } from "./units.js";
import { AudioCodeError, beats, bpm } from "./units.js";
import { TempoMap, MeterMap, tempoMap, meterMap } from "./musical-time.js";

export interface ProjectClockOptions {
  readonly tempo?: Bpm;
  readonly meter?: readonly [number, 2 | 4 | 8 | 16];
  readonly tempoMap?: TempoMap;
  readonly meterMap?: MeterMap;
}

function projectClocks(options: ProjectClockOptions): Pick<AudioProject, "tempo" | "tempoMap" | "meterMap"> {
  if (options.tempo !== undefined && options.tempoMap !== undefined) throw new AudioCodeError("INVALID_TEMPO_MAP", "specify tempo or tempoMap, not both");
  if (options.meter !== undefined && options.meterMap !== undefined) throw new AudioCodeError("INVALID_METER_MAP", "specify meter or meterMap, not both");
  if (options.tempoMap !== undefined && !(options.tempoMap instanceof TempoMap)) throw new AudioCodeError("INVALID_TEMPO_MAP", "tempoMap must be an authored TempoMap");
  if (options.meterMap !== undefined && !(options.meterMap instanceof MeterMap)) throw new AudioCodeError("INVALID_METER_MAP", "meterMap must be an authored MeterMap");
  if (options.meter !== undefined && (!Array.isArray(options.meter) || options.meter.length !== 2)) throw new AudioCodeError("INVALID_METER_MAP", "meter must be a numerator/denominator pair");
  const tempo = options.tempoMap ?? tempoMap([{ at: beats(0), bpm: options.tempo ?? bpm(120) }]);
  const meter = options.meterMap ?? meterMap([{ at: beats(0), numerator: options.meter?.[0] ?? 4, denominator: options.meter?.[1] ?? 4 }]);
  return { tempo: tempo.points[0]!.bpm, tempoMap: tempo, meterMap: meter };
}

export interface ProjectExecutionContext {
  readonly projectRoot: string;
  readonly artifactRoot?: string;
}

export function projectContext(moduleUrl: string | URL, options: { artifactDirectory?: string } = {}): ProjectExecutionContext {
  const url = moduleUrl instanceof URL ? moduleUrl : new URL(moduleUrl);
  if (url.protocol !== "file:") throw new AudioCodeError("MISSING_EXECUTION_CONTEXT", "projectContext requires a file: module URL");
  const projectRoot = dirname(fileURLToPath(url));
  return Object.freeze({ projectRoot, artifactRoot: resolve(projectRoot, options.artifactDirectory ?? ".audio") });
}

/** One or more playable layers rendered together into the master bus. */
export type PlayableLayers = PlayablePattern | readonly PlayablePattern[];

export interface AudioProject {
  readonly kind: "audio-project-v0.1";
  readonly source: Signal | Buffer | Materialization | readonly PlayablePattern[] | Arrangement | Bus;
  readonly duration?: Ms | Seconds;
  readonly tempo: Bpm;
  readonly tempoMap: TempoMap;
  readonly meterMap: MeterMap;
  /**
   * A true-peak verification constraint, per the API reference: it never
   * inserts a limiter, changes gain, or normalizes anything. An export render
   * that exceeds it fails with MASTER_CONSTRAINT_VIOLATION; a preview reports
   * a warning diagnostic instead.
   */
  readonly ceiling?: DbTP;
  readonly arrangement?: Arrangement;
  readonly master?: Master;
  readonly executionContext?: ProjectExecutionContext;
}

export function standalone(source: Signal | Buffer | Materialization | PlayableLayers, options: ProjectClockOptions & { duration?: Ms | Seconds; ceiling?: DbTP; executionContext?: ProjectExecutionContext } = {}): AudioProject {
  const clocks = projectClocks(options);
  if (source instanceof Signal && options.duration === undefined) {
    throw new AudioCodeError("INVALID_UNIT_VALUE", "standalone Signal requires a finite duration");
  }
  if (source instanceof Materialization && options.duration !== undefined) {
    throw new AudioCodeError("INVALID_UNIT_VALUE", "standalone Materialization already declares its finite duration");
  }
  if (options.duration && options.duration.value <= 0) throw new AudioCodeError("INVALID_UNIT_VALUE", "standalone duration must be positive");
  if (options.ceiling !== undefined && (options.ceiling.unit !== "dbtp" || !Number.isFinite(options.ceiling.value))) {
    throw new AudioCodeError("INVALID_UNIT_VALUE", "ceiling must be a finite DbTP");
  }
  // The pattern algebra is exported and queryable, but is not yet lowered into
  // the project IR. Reject it here so it fails as a structured diagnostic
  // rather than as a TypeError deep inside the IR compiler.
  if (source instanceof Pattern && !(source instanceof PlayablePattern)) throw new AudioCodeError("UNSUPPORTED_SOURCE", "a Pattern cannot be rendered yet: build a playable with notes(...).sound(instrument)");
  const layers = normalizeLayers(source);
  if (layers) {
    if (options.duration !== undefined) throw new AudioCodeError("INVALID_UNIT_VALUE", "playable standalone derives duration from note events; wall-clock duration is not supported");
    return Object.freeze({ kind: "audio-project-v0.1", source: layers, ...clocks, ...(options.ceiling ? { ceiling: options.ceiling } : {}), ...(options.executionContext ? { executionContext: options.executionContext } : {}) });
  }
  if (!(source instanceof Signal) && !(source instanceof Buffer) && !(source instanceof Materialization)) {
    throw new AudioCodeError("UNSUPPORTED_SOURCE", "standalone requires a Signal, Buffer, Materialization, or one or more playable note sources");
  }
  return Object.freeze({ kind: "audio-project-v0.1", source, ...(options.duration ? { duration: options.duration } : {}), ...clocks, ...(options.ceiling ? { ceiling: options.ceiling } : {}), ...(options.executionContext ? { executionContext: options.executionContext } : {}) });
}

export function project(options: ProjectClockOptions & ({ arrangement: Arrangement; duration?: never } | { arrangement?: never; duration: Ms | Seconds }) & { master: Master; executionContext?: ProjectExecutionContext }): AudioProject {
  if (options.arrangement !== undefined && !(options.arrangement instanceof Arrangement)) throw new AudioCodeError("UNSUPPORTED_SOURCE", "project arrangement must be an Arrangement");
  if (!(options.master instanceof Master)) throw new AudioCodeError("UNROUTED_ARRANGEMENT_LAYER", "project master must be a Master");
  if (options.arrangement && options.duration !== undefined) throw new AudioCodeError("INVALID_UNIT_VALUE", "an arrangement supplies the routed signal duration");
  if (!options.arrangement && (!options.duration || !["ms", "seconds"].includes(options.duration.unit) || !Number.isFinite(options.duration.value) || options.duration.value <= 0)) throw new AudioCodeError("INVALID_UNIT_VALUE", "a signal-only project requires a finite positive duration");
  validateAuthoredRouting(options.arrangement, options.master.input);
  return Object.freeze({
    kind: "audio-project-v0.1",
    source: options.arrangement ?? options.master.input,
    ...(options.arrangement ? {arrangement: options.arrangement} : {duration: options.duration}),
    master: options.master,
    ...projectClocks(options),
    ...(options.executionContext ? { executionContext: options.executionContext } : {}),
  });
}

function validateAuthoredRouting(arrangement: Arrangement | undefined, root: Bus): void {
  const placed = new Set<PlayablePattern | Clip>();
  for (const instance of arrangement?.instances ?? []) {
    for (const layer of instance.effective.layers) placed.add(layer);
  }
  for (const direct of arrangement?.directClips ?? []) placed.add(direct.clip);
  const coverage = new Map<PlayablePattern | Clip | Signal, number>([...placed].map((layer) => [layer, 0]));
  const visiting = new Set<string>();
  const visitedIds = new Map<string, Bus>();
  const walk = (current: Bus, countCoverage = true): void => {
    if (visiting.has(current.explicitId)) {
      throw new AudioCodeError("INVALID_ROUTE_CYCLE", `bus routing cycle at ${current.explicitId}`);
    }
    const previous = visitedIds.get(current.explicitId);
    if (previous && previous !== current) {
      throw new AudioCodeError("DUPLICATE_ID", `two buses use the same ID: ${current.explicitId}`);
    }
    visitedIds.set(current.explicitId, current);
    visiting.add(current.explicitId);
    const authoredSend = sendSpec(current);
    if (authoredSend) {
      walk(authoredSend.source, false);
    } else for (const input of current.inputs) {
      if (input instanceof Bus) {
        walk(input, countCoverage);
      } else if (input instanceof Arrangement) {
        if (input !== arrangement) throw new AudioCodeError("UNPLACED_BUS_INPUT", "a bus consumes a different arrangement than the project");
        if (countCoverage) {
          for (const layer of placed) coverage.set(layer, (coverage.get(layer) ?? 0) + 1);
        }
      } else if (input instanceof Signal) {
        coverage.set(input, (coverage.get(input) ?? 0) + (countCoverage ? 1 : 0));
      } else {
        if (!placed.has(input)) {
          throw new AudioCodeError("UNPLACED_BUS_INPUT", "a bus layer tap is not placed in the project arrangement");
        }
        if (countCoverage) coverage.set(input, (coverage.get(input) ?? 0) + 1);
      }
    }
    const duck = duckSpec(current);
    if (duck?.source instanceof Bus) walk(duck.source, false);
    visiting.delete(current.explicitId);
  };
  walk(root);
  if (coverage.size === 0) throw new AudioCodeError("UNSUPPORTED_SOURCE", "a routed project requires an audible source");
  if ([...coverage.values()].some((count) => count === 0)) {
    throw new AudioCodeError("UNROUTED_ARRANGEMENT_LAYER", "every arranged layer must reach the project master");
  }
  if ([...coverage.values()].some((count) => count > 1)) {
    throw new AudioCodeError("DOUBLE_ROUTED_ARRANGEMENT_LAYER", "an authored source reaches the project master more than once");
  }
}

/**
 * Playable layers are always carried as a frozen array, so the single-source
 * and layered cases share one code path from here down.
 */
function normalizeLayers(source: Signal | Buffer | Materialization | PlayableLayers): readonly PlayablePattern[] | undefined {
  if (source instanceof PlayablePattern) return Object.freeze([source]);
  if (!Array.isArray(source)) return undefined;
  const layers = source as readonly unknown[];
  if (layers.length === 0) throw new AudioCodeError("UNSUPPORTED_SOURCE", "standalone requires at least one playable layer");
  if (!layers.every((layer) => layer instanceof PlayablePattern)) {
    throw new AudioCodeError("UNSUPPORTED_SOURCE", "every standalone layer must be a playable note source");
  }
  return Object.freeze([...(layers as readonly PlayablePattern[])]);
}

/** Optional named auditionCanvas export in a dev project. Only preview runs in the project process. */
export interface AuditionCanvas<T extends import("./canvas.js").Values> {
  readonly loopBars?: readonly [number, number];
  /** @experimental A custom view of every control. Use a bound Panel for a reusable view. */
  readonly panel?: import("./canvas.js").CanvasPanel;
  readonly controls: readonly import("./canvas.js").Control<Extract<keyof T, string>>[];
  readonly layout?: import("./canvas.js").CanvasLayout;
  readonly initial: T;
  readonly preview: (values: T) => AudioProject;
}
