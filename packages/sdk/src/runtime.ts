import { binaryHash, semanticHash } from "./canonical.js";
import type { Values } from "./canvas.js";
import { resolveNativeEngine } from "./native-engine.js";
import { compilerProvenance, type CompilerProvenance } from "./compiler-provenance.js";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import type { AudioProject, ProjectExecutionContext } from "./project.js";
import { standalone } from "./project.js";
import type { BarRange, BeatRange, DbFS, FrequencyBand, Hz, Ms, Norm, TimeRange } from "./units.js";
import { Buffer } from "./assets.js";
import { Arrangement, Clip } from "./arrangement.js";
import { graphAssetNames, graphMaterializations, Materialization, materializationSource, Signal } from "./graph.js";
import { Instrument } from "./instruments.js";
import { PlayablePattern } from "./playable.js";
import { Bus, duckSpec, sendSpec } from "./mix.js";
import type { LockfileData, ProjectIR } from "./ir.js";
import { canonicalStringify, compileProjectIr, stableStringify } from "./ir.js";
import { AudioCodeError, sec } from "./units.js";

const execFileAsync = promisify(execFile);

export interface Diagnostic {
  readonly severity: "error" | "warning" | "info";
  readonly code: string;
  readonly message: string;
  readonly node?: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface BuildResult {
  readonly ok: boolean;
  readonly projectHash?: string;
  readonly diagnostics: readonly Diagnostic[];
  readonly graphSummary?: { readonly nodes: number; readonly instruments: number; readonly patterns: number; readonly sections: number; readonly buses: number };
}

export type MeasurementUnavailableReason = "silence" | "insufficient-duration" | "zero-variance" | "not-requested" | "unsupported-channel-layout";
export interface Metric<U> { readonly value: U | null; readonly status: "ok" | "unavailable"; readonly reason?: MeasurementUnavailableReason }
export interface MetricSeries<U> {
  readonly values: readonly (U | null)[];
  readonly start: { readonly unit: "ms"; readonly value: number };
  readonly window: { readonly unit: "ms"; readonly value: number };
  readonly hop: { readonly unit: "ms"; readonly value: number };
}
interface BasicMeasurements {
  readonly detail: "basic";
  readonly profile: { readonly truePeakOversample: number; readonly algorithmVersions: Readonly<Record<string, string>> };
  readonly peak: { readonly sample: Metric<{ readonly unit: "dbfs"; readonly value: number }>; readonly truePeak: Metric<{ readonly unit: "dbtp"; readonly value: number }> };
  readonly crestFactor: Metric<number>;
  readonly clipping: { readonly samples: number; readonly firstAt?: { readonly unit: "ms"; readonly value: number } };
}
interface FullMeasurements {
  readonly detail: "full";
  readonly profile: {
    readonly loudnessStandard: "ITU-R-BS.1770-4";
    readonly loudnessRangeStandard: "EBU-Tech-3342";
    readonly truePeakOversample: number;
    readonly algorithmVersions: Readonly<Record<string, string>>;
  };
  readonly loudness: {
    readonly integrated: Metric<{ readonly unit: "lufs"; readonly value: number }>;
    readonly shortTerm: MetricSeries<{ readonly unit: "lufs"; readonly value: number }>;
    readonly momentary: MetricSeries<{ readonly unit: "lufs"; readonly value: number }>;
    readonly range: Metric<{ readonly unit: "lu"; readonly value: number }>;
  };
  readonly spectrum: {
    readonly centroid: Metric<{ readonly unit: "hz"; readonly value: number }>;
    readonly bands: readonly {
      readonly band: {
        readonly kind: "frequency-band";
        readonly low: { readonly unit: "hz"; readonly value: number };
        readonly high: { readonly unit: "hz"; readonly value: number };
      };
      readonly energy: Metric<{ readonly unit: "dbfs"; readonly value: number }>;
    }[];
    readonly tiltPerOctave: Metric<{ readonly unit: "db-gain"; readonly value: number }>;
    readonly flatness: Metric<{ readonly unit: "norm"; readonly value: number }>;
  };
  readonly stereo: {
    readonly correlation: Metric<number>;
    readonly width: Metric<{ readonly unit: "norm"; readonly value: number }>;
    readonly midSideBalance: Metric<{ readonly unit: "db-gain"; readonly value: number }>;
  };
  readonly envelope: {
    readonly rms: MetricSeries<number>;
    readonly attack?: { readonly unit: "ms"; readonly value: number };
    readonly decay?: { readonly unit: "ms"; readonly value: number };
  };
  readonly transients: {
    readonly count: number;
    readonly densityPerSecond: number;
    readonly positions: readonly { readonly unit: "ms"; readonly value: number }[];
  };
  readonly peak: BasicMeasurements["peak"];
  readonly crestFactor: BasicMeasurements["crestFactor"];
  readonly clipping: BasicMeasurements["clipping"];
}
export type Measurements = BasicMeasurements | FullMeasurements;

export type AnalysisUnavailableReason =
  | "tap-not-recorded"
  | "node-not-reachable"
  | "insufficient-data"
  | "unsupported-analysis";

export type AnalysisResult<T> =
  | { readonly status: "ok"; readonly value: T; readonly analysisManifestPath: string }
  | {
      readonly status: "unavailable";
      readonly value: null;
      readonly reason: AnalysisUnavailableReason;
      readonly diagnostics: readonly Diagnostic[];
    };

export interface Contributor {
  readonly node: string;
  readonly energyShare: { readonly unit: "norm"; readonly value: number };
  readonly peakFrequency: { readonly unit: "hz"; readonly value: number };
  readonly method: "pre-sum-tap-energy";
}

export interface ContributorsOptions {
  readonly renderHash: string;
  readonly summingPoint: string;
  readonly band: FrequencyBand;
  readonly range?: TimeRange | BeatRange | BarRange;
  readonly method?: "pre-sum-tap-energy";
}

export interface SpectralOverlapBand {
  readonly band: FrequencyBand;
  readonly overlap: { readonly unit: "norm"; readonly value: number };
  readonly dominant?: string;
}

export interface SpectralOverlapOptions {
  readonly range?: TimeRange | BeatRange | BarRange;
}

export interface OccupancyValue {
  readonly bands: readonly FrequencyBand[];
  readonly nodeOrder: readonly string[];
  readonly nodes: Readonly<Record<string, readonly Metric<DbFS>[]>>;
}

export interface OccupancyOptions {
  readonly range?: TimeRange | BeatRange | BarRange;
}

export interface TransientsValue {
  readonly positions: readonly Ms[];
}

export interface TransientsOptions {
  readonly range?: TimeRange | BeatRange | BarRange;
}

export interface DynamicsMovement {
  readonly at: Ms;
  readonly delta: { readonly unit: "db-gain"; readonly value: number };
}

export interface DynamicsValue {
  readonly rms: MetricSeries<number>;
  readonly movements: readonly DynamicsMovement[];
}

export interface DynamicsOptions {
  readonly range?: TimeRange | BeatRange | BarRange;
}

export interface PhaseCorrelationBand {
  readonly pair: readonly [string, string];
  readonly band: FrequencyBand;
  readonly correlation: Metric<number>;
}

export interface PhaseCorrelationOptions {
  readonly range?: TimeRange | BeatRange | BarRange;
}

export interface AnalysisTap {
  readonly key: string;
  readonly tapHash: string;
  readonly reportHash: string;
  readonly measurementsHash: string;
  readonly address: {
    readonly kind:
      | "master" | "bus" | "signal"
      | "arrangement-input" | "playable-input" | "clip-input" | "bus-input" | "send-input";
    readonly id: string;
    readonly summingPoint?: string;
    readonly inputIndex?: number;
    readonly tap?: "pre-fader" | "post-fader";
  };
  readonly measurements: FullMeasurements;
}

interface NativeAnalysisTap extends Omit<AnalysisTap, "measurements"> {
  readonly measurementsJson: string;
}

export interface RenderResult {
  readonly renderHash: string;
  readonly nativePcmHash: string;
  readonly encodedFileHash: string;
  readonly target: string;
  readonly latency: { readonly frames: number; readonly seconds: { readonly unit: "seconds"; readonly value: number } };
  readonly path: string;
  readonly manifestPath: string;
  readonly measurements: Measurements;
  readonly analysisTaps: readonly AnalysisTap[];
  readonly cached: boolean;
  readonly cache: { readonly hits: readonly string[]; readonly misses: readonly string[] };
  readonly diagnostics: readonly Diagnostic[];
  readonly reproducibility: "exact";
  readonly temporalAccuracy: { readonly kind: "exact"; readonly processedFrom: { readonly unit: "ms"; readonly value: number }; readonly requestedPreroll: { readonly unit: "ms"; readonly value: number }; readonly effectivePreroll: { readonly unit: "ms"; readonly value: number } };
  readonly wallClockMs: number;
}

export interface RenderOptions {
  readonly range?: TimeRange | BeatRange | BarRange | "all";
  readonly quality?: "preview" | "final";
  readonly intent?: "preview" | "analysis" | "inspection" | "export";
  readonly seed?: number;
  readonly sampleRate?: 44100 | 48000 | 96000;
  readonly encoding?: "wav-f32" | "wav-pcm24";
  readonly tail?: "truncate" | "auto" | Ms;
}

export interface RenderEstimate {
  readonly cacheHits: number;
  readonly cacheMisses: number;
  readonly audioSecondsToProcess: number;
  readonly estimatedWallClockMs: number;
  readonly preroll?: Ms;
  readonly inspectionFiles?: number;
}

interface NativeRenderEstimate extends RenderEstimate {
  readonly sourceDurationFrames: number;
  readonly sourceDurationSeconds: number;
  readonly targetLatencyFrames: number;
}

/** Internal dev-coordinator metadata sourced from the native render planner. */
export interface DevRenderPlan {
  readonly projectHash: string;
  readonly target: string;
  readonly sampleRate: 44100 | 48000 | 96000;
  readonly channels: 2;
  readonly sourceDurationFrames: number;
  readonly sourceDurationSeconds: number;
  readonly targetLatencyFrames: number;
}

export interface PreparedProject {
  readonly projectHash: string;
  readonly irPath: string;
  readonly projectRoot: string;
  readonly artifactRoot: string;
}

export interface PreparedProjectResult {
  readonly provenancePath: string;
  readonly prepared: PreparedProject;
  readonly build: BuildResult;
  readonly plan: DevRenderPlan;
}

function normalizeRenderOptions(options: RenderOptions): Required<RenderOptions> {
  const range = options.range ?? "all";
  const normalized = {
    range,
    quality: options.quality ?? (options.intent === "export" ? "final" : "preview"),
    intent: options.intent ?? "preview",
    seed: options.seed ?? 0,
    sampleRate: options.sampleRate ?? 48000,
    encoding: options.encoding ?? "wav-f32",
    tail: options.tail ?? (range === "all" ? "auto" : "truncate"),
  } as Required<RenderOptions>;
  if (normalized.intent === "export" && normalized.quality === "preview") {
    throw new AudioCodeError("INVALID_RENDER_OPTIONS", "export intent requires final quality");
  }
  return normalized;
}

function renderTargetName(target: string | { readonly explicitId?: string }): string {
  const targetName = typeof target === "string" ? target : target.explicitId;
  if (!targetName) throw new AudioCodeError("INVALID_RENDER_TARGET", "anonymous target values cannot cross the native boundary; assign an ID or use master");
  return targetName;
}

// Hash-addressed native inputs can have concurrent SDK publishers. Replacing
// a complete sibling file keeps readers on either complete version; writing in
// place would expose truncation even when both publishers have identical JSON.
async function publishNativeInput(path: string, contents: string): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  const handle = await open(temporary, "wx");
  try {
    try {
      await handle.writeFile(contents);
    } finally {
      await handle.close();
    }
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function writePreparedRenderOptions(
  prepared: PreparedProject,
  options: RenderOptions,
): Promise<string> {
  const optionsJson = stableStringify(normalizeRenderOptions(options));
  const optionsHash = createHash("sha256").update(optionsJson).digest("hex");
  const optionsPath = resolve(
    prepared.artifactRoot,
    "build",
    `${prepared.projectHash.slice(7)}.${optionsHash}.render.json`,
  );
  await publishNativeInput(optionsPath, `${optionsJson}\n`);
  return optionsPath;
}

async function writeRenderOptions(
  artifact: Awaited<ReturnType<typeof materializeIr>>,
  options: RenderOptions,
): Promise<string> {
  return writePreparedRenderOptions({
    projectHash: artifact.projectHash,
    irPath: artifact.irPath,
    projectRoot: artifact.ctx.projectRoot,
    artifactRoot: artifact.ctx.artifactRoot,
  }, options);
}

function context(project: AudioProject): Required<ProjectExecutionContext> {
  if (!project.executionContext) throw new AudioCodeError("MISSING_EXECUTION_CONTEXT", "programmatic operations require an explicit execution context");
  return { projectRoot: resolve(project.executionContext.projectRoot), artifactRoot: resolve(project.executionContext.artifactRoot ?? resolve(project.executionContext.projectRoot, ".audio")) };
}

async function lockfile(project: AudioProject, ctx: Required<ProjectExecutionContext>): Promise<LockfileData | undefined> {
  const visited = new Set<object>();
  const usesAssets = (source: unknown): boolean => {
    if (source === null || typeof source !== "object" || visited.has(source)) return false;
    visited.add(source);
    if (source instanceof Buffer) return true;
    if (source instanceof Materialization) return usesAssets(materializationSource(source));
    if (source instanceof Instrument) return usesAssets(source._spec.voice);
    if (source instanceof Signal) return graphAssetNames(source).length > 0 || graphMaterializations(source).some(usesAssets);
    if (source instanceof PlayablePattern) return source.sourceInstruments().some(usesAssets);
    if (source instanceof Clip) return usesAssets(source.audioSource);
    if (source instanceof Arrangement) return source.directClips.some(({ clip }) => usesAssets(clip))
      || source.instances.some(({ base, effective }) => base.layers.some(usesAssets) || effective.layers.some(usesAssets));
    if (source instanceof Bus) return source.inputs.some(usesAssets) || usesAssets(duckSpec(source)?.source) || usesAssets(sendSpec(source)?.source);
    return Array.isArray(source) && source.some(usesAssets);
  };
  if (!usesAssets(project.source) && !usesAssets(project.master?.input)) return undefined;
  try {
    return JSON.parse(await readFile(resolve(ctx.artifactRoot, "manifest.lock"), "utf8")) as LockfileData;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new AudioCodeError("MISSING_SAMPLE", "sample project has no .audio/manifest.lock");
    throw error;
  }
}

export const nativeEnginePath = resolveNativeEngine;

async function materializeIr(project: AudioProject, forPlayback = false): Promise<{ ir: ProjectIR; projectHash: string; irPath: string; provenance: CompilerProvenance; ctx: Required<ProjectExecutionContext> }> {
  const ctx = context(project);
  const locked = await lockfile(project, ctx);
  const clipMetadata = new Map<Buffer, {frames: number; sampleRate: number}>();
  const verifiedSourceMetadata = new Map<string, {frames: number; sampleRate: number}>();
  const clips = [...(project.arrangement?.clips() ?? []), ...(project.arrangement?.instances.flatMap(instance => instance.base.layers.filter((layer): layer is Clip => layer instanceof Clip)) ?? [])];
  for (const clip of clips) {
    if (clip.adaptation?.stretch && clip.timelineDuration === undefined && clip.sourceTempo === undefined)
      throw new AudioCodeError("MISSING_STRETCH_TARGET", "clip stretch requires duration or sourceTempo");
    const source = clip.audioSource;
    if (!(source instanceof Buffer) || clipMetadata.has(source)
      || (clip.timelineDuration !== undefined && !clip.adaptation?.sourceRangeMs)) continue;
    // For a plain slice with an authored duration the canonical compiler
    // can check the range against the locked frame count. dev-prepare
    // verifies that exact PCM and shape even on a cached master. Inferred
    // durations and transformed buffers still need native source-info.
    if (forPlayback && clip.timelineDuration !== undefined && source.transforms.length === 0) continue;
    // A standalone Buffer query verifies decoded post-transform geometry. It
    // never executes a materialization or renders the arrangement during build.
    const sourceProject = standalone(source, {tempoMap: project.tempoMap, meterMap: project.meterMap, executionContext: ctx});
    // Distinct Buffer objects can describe the same locked source. Validate
    // and key through the ordinary canonical compiler, then share only this
    // compilation's native-verified geometry; no cross-build cache is trusted.
    const sourceHash = compileProjectIr(sourceProject, locked).projectHash;
    let metadata = verifiedSourceMetadata.get(sourceHash);
    if (!metadata) {
      const info = await readSourceInfo(sourceProject, source, true);
      metadata = {frames: Math.round(info.duration.value / 1000 * info.sampleRate.value), sampleRate: info.sampleRate.value};
      verifiedSourceMetadata.set(sourceHash, metadata);
    }
    clipMetadata.set(source, metadata);
  }
  const artifact = compileProjectIr(project, locked, undefined, clipMetadata);
  const buildDirectory = resolve(ctx.artifactRoot, "build");
  await mkdir(buildDirectory, { recursive: true });
  const irPath = resolve(buildDirectory, `${artifact.projectHash.slice(7)}.ir.json`);
  await publishNativeInput(irPath, `${artifact.canonicalJson}\n`);
  const provenance = compilerProvenance(artifact);
  if (!provenance) throw new AudioCodeError("INVALID_IR", "compiler identity provenance is missing");
  return { ir: artifact.ir, projectHash: artifact.projectHash, irPath, provenance, ctx };
}

async function invoke(args: string[], signal?: AbortSignal): Promise<unknown> {
  try {
    const result = await execFileAsync(nativeEnginePath(), args, {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      ...(signal ? { signal } : {}),
    });
    return JSON.parse(result.stdout);
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
    if (failure.name === "AbortError" || failure.code === "ABORT_ERR") {
      throw new AudioCodeError("CANCELLED", "native render was superseded");
    }
    if (failure.code === "ENOENT") throw new AudioCodeError("ENGINE_NOT_BUILT", "native engine is missing; run npm run build:engine");
    if (failure.stdout) {
      try {
        const parsed = JSON.parse(failure.stdout) as { error?: { code?: string; message?: string; details?: Record<string, unknown> } };
        if (parsed.error) throw new AudioCodeError(parsed.error.code ?? "ENGINE_ERROR", parsed.error.message ?? "native engine failed", parsed.error.details);
      } catch (parseError) {
        if (parseError instanceof AudioCodeError) throw parseError;
      }
    }
    throw new AudioCodeError("ENGINE_ERROR", failure.stderr?.trim() || failure.message);
  }
}

interface CacheReport {
  directory: string;
  bytesBefore: number;
  renderBytes: number;
  renderLimitBytes: number;
  selectedBytes: number;
  skippedBusy: number;
  removedBytes: number;
  bytesAfter: number;
}

/** CLI only. Cache maintenance must never load or evaluate the score. */
export function manageCache(root: string, action: "inspect" | "dry-run" | "clean"): Promise<CacheReport> {
  return invoke(["cache", "--artifact-root", resolve(root, ".audio"), "--action", action]) as Promise<CacheReport>;
}

export async function build(project: AudioProject): Promise<BuildResult> {
  const artifact = await materializeIr(project);
  const result = await invoke(["build", "--ir", artifact.irPath]) as BuildResult;
  if (result.projectHash !== artifact.projectHash) throw new AudioCodeError("CANONICALIZATION_MISMATCH", "TypeScript and Rust canonical project hashes differ", { typescript: artifact.projectHash, rust: result.projectHash });
  return result;
}

export class CompiledProject {
  readonly project: AudioProject;
  readonly projectHash: string;
  readonly diagnostics: readonly Diagnostic[];
  constructor(project: AudioProject, projectHash: string, diagnostics: readonly Diagnostic[]) { this.project = project; this.projectHash = projectHash; this.diagnostics = diagnostics; Object.freeze(this); }
  render(target: string | { readonly explicitId?: string }, options?: RenderOptions): Promise<RenderResult> { return render(this, target, options); }
  estimate(target: string | { readonly explicitId?: string }, options?: RenderOptions): Promise<RenderEstimate> { return estimate(this, target, options); }
}

export async function compile(project: AudioProject): Promise<CompiledProject> {
  const result = await build(project);
  if (!result.ok || !result.projectHash) throw new AudioCodeError("BUILD_FAILED", "project build failed", { diagnostics: result.diagnostics });
  return new CompiledProject(project, result.projectHash, result.diagnostics);
}

export interface BufferInfo {
  readonly duration: Ms;
  readonly channels: number;
  readonly contentHash: string;
  readonly sampleRate: Hz;
}

/** Verified source metadata, independent of the project's mix and output rate. */
export async function bufferInfo(projectOrCompiled: AudioProject | CompiledProject, source: Buffer | Materialization): Promise<BufferInfo> {
  return readSourceInfo(projectOrCompiled, source, false);
}

async function readSourceInfo(projectOrCompiled: AudioProject | CompiledProject, source: Buffer | Materialization, readOnly: boolean): Promise<BufferInfo> {
  if (!(source instanceof Buffer) && !(source instanceof Materialization)) {
    throw new AudioCodeError("UNSUPPORTED_SOURCE", "bufferInfo requires a Buffer or Materialization");
  }
  const project = projectOrCompiled instanceof CompiledProject ? projectOrCompiled.project : projectOrCompiled;
  if (project === null || typeof project !== "object" || project.kind !== "audio-project-v0.1") {
    throw new AudioCodeError("INVALID_PROJECT", "bufferInfo requires an AudioProject or CompiledProject");
  }
  const parent = await materializeIr(project);
  if (projectOrCompiled instanceof CompiledProject && parent.projectHash !== projectOrCompiled.projectHash) {
    throw new AudioCodeError("PROJECT_MISMATCH", "compiled project no longer matches its locked source identities");
  }
  const sourceProject = await materializeIr(standalone(source, {tempoMap: project.tempoMap, meterMap: project.meterMap, executionContext: parent.ctx}));
  const result = await invoke(["source-info", "--ir", parent.irPath, "--source-ir", sourceProject.irPath,
    "--project-root", parent.ctx.projectRoot, "--artifact-root", parent.ctx.artifactRoot, "--read-only", String(readOnly)]) as {
      readonly version?: string; readonly projectHash?: string; readonly sourceProjectHash?: string;
      readonly frames?: number; readonly value?: Partial<BufferInfo>;
    } | null;
  const info = result?.value;
  if (result?.version !== "source-info-v1" || result.projectHash !== parent.projectHash
    || result.sourceProjectHash !== sourceProject.projectHash || !info
    || info.duration?.unit !== "ms" || !Number.isFinite(info.duration.value) || info.duration.value < 0
    || typeof result.frames !== "number" || !Number.isSafeInteger(result.frames) || result.frames < 0
    || info.sampleRate?.unit !== "hz" || !Number.isSafeInteger(info.sampleRate.value) || info.sampleRate.value <= 0
    || info.sampleRate.value > 0xffffffff
    || info.duration.value !== result.frames / info.sampleRate.value * 1000
    || (info.channels !== 1 && info.channels !== 2) || typeof info.contentHash !== "string"
    || !/^sha256:[a-f0-9]{64}$/.test(info.contentHash)) {
    throw new AudioCodeError("INVALID_ENGINE_RESPONSE", "native source metadata is malformed or belongs to a different project/source");
  }
  return Object.freeze({duration: Object.freeze({...info.duration}), channels: info.channels,
    contentHash: info.contentHash, sampleRate: Object.freeze({...info.sampleRate})});
}

/** Source-frame transient slices backed by native verified post-transform PCM. */
export async function sliceToTransients(projectOrCompiled: AudioProject | CompiledProject, source: Buffer,
  options: {readonly sensitivity?: Norm; readonly minGap?: Ms} = {}): Promise<Buffer[]> {
  if (!(source instanceof Buffer)) throw new AudioCodeError("UNSUPPORTED_SOURCE", "sliceToTransients requires a Buffer");
  if (options === null || typeof options !== "object" || Array.isArray(options)
    || Reflect.ownKeys(options).some(key => typeof key !== "string" || (key !== "sensitivity" && key !== "minGap"))
    || (options.sensitivity !== undefined && (options.sensitivity?.unit !== "norm"
      || !Number.isFinite(options.sensitivity.value) || options.sensitivity.value < 0 || options.sensitivity.value > 1))
    || (options.minGap !== undefined && (options.minGap?.unit !== "ms"
      || !Number.isFinite(options.minGap.value) || options.minGap.value < 0))) {
    throw new AudioCodeError("INVALID_ANALYSIS_OPTIONS", "slicing requires sensitivity in 0..1 and a finite nonnegative millisecond gap");
  }
  const project = projectOrCompiled instanceof CompiledProject ? projectOrCompiled.project : projectOrCompiled;
  if (project === null || typeof project !== "object" || project.kind !== "audio-project-v0.1")
    throw new AudioCodeError("INVALID_PROJECT", "sliceToTransients requires an AudioProject or CompiledProject");
  const parent = await materializeIr(project);
  if (projectOrCompiled instanceof CompiledProject && parent.projectHash !== projectOrCompiled.projectHash)
    throw new AudioCodeError("PROJECT_MISMATCH", "compiled project no longer matches its locked source identities");
  const sourceProject = await materializeIr(standalone(source, {tempoMap: project.tempoMap, meterMap: project.meterMap, executionContext: parent.ctx}));
  const normalized = {sensitivity: options.sensitivity?.value ?? 0.5, minGapMs: options.minGap?.value ?? 50};
  const optionsJson = canonicalStringify(normalized);
  const optionsHash = createHash("sha256").update(optionsJson).digest("hex");
  const optionsPath = resolve(parent.ctx.artifactRoot, "build", `${sourceProject.projectHash.slice(7)}.${optionsHash}.source-slices.json`);
  await publishNativeInput(optionsPath, `${optionsJson}\n`);
  const result = await invoke(["source-slices", "--ir", parent.irPath, "--source-ir", sourceProject.irPath,
    "--project-root", parent.ctx.projectRoot, "--artifact-root", parent.ctx.artifactRoot, "--options", optionsPath]) as {
      version?: string; projectHash?: string; sourceProjectHash?: string; contentHash?: string;
      frames?: number; sampleRate?: number; positions?: number[];
    } | null;
  const frames = result?.frames, rate = result?.sampleRate, positions = result?.positions;
  if (result?.version !== "source-slices-v1" || result.projectHash !== parent.projectHash
    || result.sourceProjectHash !== sourceProject.projectHash || typeof result.contentHash !== "string"
    || !/^sha256:[a-f0-9]{64}$/.test(result.contentHash)
    || typeof frames !== "number" || !Number.isSafeInteger(frames) || frames < 0
    || typeof rate !== "number" || !Number.isSafeInteger(rate) || rate <= 0 || rate > 0xffffffff
    || !Array.isArray(positions) || positions.length > 4096
    || positions.some((frame, index) => !Number.isSafeInteger(frame) || frame < 0 || frame >= frames
      || (index > 0 && (frame <= positions[index - 1]! || frame - positions[index - 1]! < Math.ceil(normalized.minGapMs / 1000 * rate))))) {
    throw new AudioCodeError("INVALID_ENGINE_RESPONSE", "native source slice boundaries are malformed or belong to a different project/source");
  }
  return positions.map((frame, index) => {
    const slice = source.slice(sec(frame / rate, (positions[index + 1] ?? frames) / rate));
    Object.freeze(slice.transforms[slice.transforms.length - 1]);
    return slice;
  });
}

export async function render(projectOrCompiled: AudioProject | CompiledProject, target: string | { readonly explicitId?: string }, options: RenderOptions = {}): Promise<RenderResult> {
  const project = projectOrCompiled instanceof CompiledProject ? projectOrCompiled.project : projectOrCompiled;
  const artifact = await materializeIr(project);
  const targetName = renderTargetName(target);
  const optionsPath = await writeRenderOptions(artifact, options);
  const native = await invoke(["render", "--ir", artifact.irPath, "--target", targetName, "--project-root", artifact.ctx.projectRoot, "--artifact-root", artifact.ctx.artifactRoot, "--options", optionsPath]) as Omit<RenderResult, "analysisTaps"> & { readonly analysisTaps: readonly NativeAnalysisTap[] };
  return {
    ...native,
    analysisTaps: native.analysisTaps.map(({ measurementsJson, ...tap }) => ({
      ...tap,
      measurements: JSON.parse(measurementsJson) as FullMeasurements,
    })),
  };
}

export async function estimate(
  projectOrCompiled: AudioProject | CompiledProject,
  target: string | { readonly explicitId?: string },
  options: RenderOptions = {},
): Promise<RenderEstimate> {
  const project = projectOrCompiled instanceof CompiledProject ? projectOrCompiled.project : projectOrCompiled;
  const artifact = await materializeIr(project);
  const targetName = renderTargetName(target);
  const optionsPath = await writeRenderOptions(artifact, options);
  const native = await invoke([
    "estimate",
    "--ir", artifact.irPath,
    "--target", targetName,
    "--project-root", artifact.ctx.projectRoot,
    "--artifact-root", artifact.ctx.artifactRoot,
    "--options", optionsPath,
  ]) as NativeRenderEstimate;
  const { cacheHits, cacheMisses, audioSecondsToProcess, estimatedWallClockMs, preroll, inspectionFiles } = native;
  return {
    cacheHits,
    cacheMisses,
    audioSecondsToProcess,
    estimatedWallClockMs,
    ...(preroll ? { preroll } : {}),
    ...(inspectionFiles !== undefined ? { inspectionFiles } : {}),
  };
}

export async function devRenderPlan(
  projectOrCompiled: AudioProject | CompiledProject,
  target: string | { readonly explicitId?: string } = "master",
  sampleRate: 44100 | 48000 | 96000 = 48000,
): Promise<DevRenderPlan> {
  const project = projectOrCompiled instanceof CompiledProject ? projectOrCompiled.project : projectOrCompiled;
  const artifact = await materializeIr(project);
  const targetName = renderTargetName(target);
  const optionsPath = await writeRenderOptions(artifact, { sampleRate, range: "all", tail: "truncate" });
  const native = await invoke([
    "estimate",
    "--ir", artifact.irPath,
    "--target", targetName,
    "--project-root", artifact.ctx.projectRoot,
    "--artifact-root", artifact.ctx.artifactRoot,
    "--options", optionsPath,
  ]) as NativeRenderEstimate;
  return {
    projectHash: artifact.projectHash,
    target: targetName,
    sampleRate,
    channels: 2,
    sourceDurationFrames: native.sourceDurationFrames,
    sourceDurationSeconds: native.sourceDurationSeconds,
    targetLatencyFrames: native.targetLatencyFrames,
  };
}

async function preparedNativeBuild(
  prepared: PreparedProject,
  target = "master",
  sampleRate: 44100 | 48000 | 96000 = 48000,
): Promise<{build:BuildResult;plan:DevRenderPlan}> {
  const optionsPath = await writePreparedRenderOptions(prepared, { sampleRate, range: "all", tail: "truncate" });
  const result = await invoke([
    "dev-prepare",
    "--ir", prepared.irPath,
    "--target", target,
    "--project-root", prepared.projectRoot,
    "--artifact-root", prepared.artifactRoot,
    "--options", optionsPath,
  ]) as {build:BuildResult;estimate:NativeRenderEstimate};
  const native=result.estimate;
  return {build:result.build,plan:{
    projectHash: prepared.projectHash,
    target,
    sampleRate,
    channels: 2,
    sourceDurationFrames: native.sourceDurationFrames,
    sourceDurationSeconds: native.sourceDurationSeconds,
    targetLatencyFrames: native.targetLatencyFrames,
  }};
}

type Materialized = Awaited<ReturnType<typeof materializeIr>>;
type Published = (prepared: PreparedProject) => void;
export type EffectPreview = (values: Values, onPublished?: Published) => Promise<PreparedProjectResult>;

// Only a generated Canvas with a single explicitly bound, literal effect
// can reuse the immutable compiled score. A new source evaluation discards it.
// Keep the native validation, project hash and revision handshake identical.
function bindPreview(base: Materialized, id: string, hash: string): EffectPreview | undefined {
  const effect = base.ir.effects[id];
  if (effect?.type !== "wasm-v1" || effect.structuralHash !== hash ||
      Object.keys(base.ir.assets).length || effect.parameters.some(p => "kind" in p.value)) return;
  return async (values, onPublished) => {
    const parameters = effect.parameters.map(p => {
      const n = values[p.key];
      if (typeof n !== "number" || !Number.isFinite(n) || n < p.min || n > p.max) {
        throw new AudioCodeError("INVALID_CANVAS","DSP parameter outside bounds");
      }
      return {...p,value:{unit:p.unit,value:n}};
    });
    const semantic = {type:effect.type,wasm:effect.wasm,parameters,maxTail:effect.maxTail};
    const updated = {...semantic,id,structuralHash:semanticHash(semantic)};
    const canonical = canonicalStringify({...base.ir,effects:{...base.ir.effects,[id]:updated}});
    const projectHash = binaryHash(canonical);
    const irPath = resolve(base.ctx.artifactRoot, "build", `${projectHash.slice(7)}.ir.json`);
    await publishNativeInput(irPath, `${canonical}\n`);
    return prepareMaterialized({ctx:base.ctx,projectHash,irPath,provenance:{...base.provenance,projectHash}},onPublished);
  };
}

export async function prepareProject(project: AudioProject, onPublished?: Published,
  binding?: {id:string; hash:string; save:(preview:EffectPreview)=>void}): Promise<PreparedProjectResult> {
  const artifact = await materializeIr(project, true);
  const result = await prepareMaterialized(artifact, onPublished);
  if (binding) {
    const preview = bindPreview(artifact,binding.id,binding.hash);
    if (preview) binding.save(preview);
  }
  return result;
}

async function prepareMaterialized(artifact: Omit<Materialized,"ir">, onPublished?: Published): Promise<PreparedProjectResult> {
  const prepared: PreparedProject = {
    projectHash: artifact.projectHash,
    irPath: artifact.irPath,
    projectRoot: artifact.ctx.projectRoot,
    artifactRoot: artifact.ctx.artifactRoot,
  };
  // Native candidate preparation can run concurrently with validation.
  // The coordinator cannot publish or commit an unvalidated project.
  onPublished?.(prepared);
  // One native load validates the canonical artifact and supplies the ordinary
  // build summary plus full read-only estimate, without duplicate IR validation.
  const {build:buildResult,plan}=await preparedNativeBuild(prepared);
  if (buildResult.projectHash !== artifact.projectHash) {
    throw new AudioCodeError("CANONICALIZATION_MISMATCH", "TypeScript and Rust canonical project hashes differ", {
      typescript: artifact.projectHash,
      rust: buildResult.projectHash,
    });
  }
  if (!buildResult.ok) throw new AudioCodeError("BUILD_FAILED", "project build failed", { diagnostics: buildResult.diagnostics });
  // Two authored programs can share audio identity but differ in whether an ID
  // was explicit. Include the sidecar identity, never alter the canonical hash.
  const provenanceJson = canonicalStringify(artifact.provenance);
  const provenanceHash = createHash("sha256").update(provenanceJson).digest("hex");
  const provenancePath = resolve(prepared.artifactRoot, "build", `${prepared.projectHash.slice(7)}.${provenanceHash}.provenance.json`);
  await publishNativeInput(provenancePath, `${provenanceJson}\n`);
  return { prepared, provenancePath, build: buildResult, plan };
}

export async function renderPrepared(
  prepared: PreparedProject,
  target: string,
  options: RenderOptions = {},
  signal?: AbortSignal,
): Promise<RenderResult> {
  const targetName = renderTargetName(target);
  const optionsPath = await writePreparedRenderOptions(prepared, options);
  const native = await invoke([
    "render",
    "--ir", prepared.irPath,
    "--target", targetName,
    "--project-root", prepared.projectRoot,
    "--artifact-root", prepared.artifactRoot,
    "--options", optionsPath,
  ], signal) as Omit<RenderResult, "analysisTaps"> & { readonly analysisTaps: readonly NativeAnalysisTap[] };
  return {
    ...native,
    analysisTaps: native.analysisTaps.map(({ measurementsJson, ...tap }) => ({
      ...tap,
      measurements: JSON.parse(measurementsJson) as FullMeasurements,
    })),
  };
}

function normalizedAnalysisRange(
  range: TimeRange | BeatRange | BarRange | undefined,
): TimeRange | BeatRange | BarRange | undefined {
  if (range === undefined) return range;
  if (range === null || typeof range !== "object" || Array.isArray(range)) {
    throw new AudioCodeError("INVALID_TIME_RANGE", "analysis requires a finite ordered time, beat, or bar range");
  }
  const expectedUnit = range.kind === "time-range" ? "seconds"
    : range.kind === "beat-range" ? "beats"
      : range.kind === "bar-range" ? "bars"
        : undefined;
  if (expectedUnit === undefined
    || range.start?.unit !== expectedUnit || range.end?.unit !== expectedUnit
    || !Number.isFinite(range.start.value) || !Number.isFinite(range.end.value)
    || range.end.value <= range.start.value) {
    throw new AudioCodeError("INVALID_TIME_RANGE", "analysis requires a finite ordered time, beat, or bar range");
  }
  return range;
}

export async function contributors(
  projectOrCompiled: AudioProject | CompiledProject,
  options: ContributorsOptions,
): Promise<AnalysisResult<readonly Contributor[]>> {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new AudioCodeError("INVALID_ANALYSIS_OPTIONS", "contributors requires an options object");
  }
  const unknown = Object.keys(options).find((key) => !["renderHash", "summingPoint", "band", "range", "method"].includes(key));
  if (unknown !== undefined) {
    throw new AudioCodeError("INVALID_ANALYSIS_OPTIONS", `contributors has an unknown option: ${unknown}`);
  }
  const project = projectOrCompiled instanceof CompiledProject ? projectOrCompiled.project : projectOrCompiled;
  const artifact = await materializeIr(project);
  if (projectOrCompiled instanceof CompiledProject && projectOrCompiled.projectHash !== artifact.projectHash) {
    throw new AudioCodeError("CANONICALIZATION_MISMATCH", "compiled project no longer matches its canonical artifact");
  }
  if (!/^sha256:[0-9a-f]{64}$/.test(options.renderHash)) {
    throw new AudioCodeError("INVALID_ANALYSIS_OPTIONS", "contributors requires an immutable render hash");
  }
  if (typeof options.summingPoint !== "string" || options.summingPoint.length === 0) {
    throw new AudioCodeError("INVALID_ANALYSIS_OPTIONS", "contributors requires a named summing point");
  }
  if (options.band?.kind !== "frequency-band"
    || options.band.low?.unit !== "hz" || options.band.high?.unit !== "hz"
    || !Number.isFinite(options.band.low.value) || !Number.isFinite(options.band.high.value)
    || options.band.low.value <= 0 || options.band.high.value <= options.band.low.value) {
    throw new AudioCodeError("INVALID_UNIT_VALUE", "contributors requires a finite positive ordered FrequencyBand");
  }
  if (options.method !== undefined && options.method !== "pre-sum-tap-energy") {
    throw new AudioCodeError("INVALID_ANALYSIS_OPTIONS", "contributors supports only pre-sum-tap-energy");
  }
  const normalized = {
    summingPoint: options.summingPoint,
    band: options.band,
    ...(options.range !== undefined ? { range: normalizedAnalysisRange(options.range) } : {}),
    ...(options.method ? { method: options.method } : {}),
  };
  const optionsJson = stableStringify(normalized);
  const optionsHash = createHash("sha256").update(optionsJson).digest("hex");
  const optionsPath = resolve(
    artifact.ctx.artifactRoot,
    "build",
    `${artifact.projectHash.slice(7)}.${optionsHash}.contributors.json`,
  );
  await publishNativeInput(optionsPath, `${optionsJson}\n`);
  return await invoke([
    "contributors",
    "--ir", artifact.irPath,
    "--render-hash", options.renderHash,
    "--project-root", artifact.ctx.projectRoot,
    "--artifact-root", artifact.ctx.artifactRoot,
    "--options", optionsPath,
  ]) as AnalysisResult<readonly Contributor[]>;
}

export async function spectralOverlap(
  projectOrCompiled: AudioProject | CompiledProject,
  renderHash: string,
  a: string,
  b: string,
  options: SpectralOverlapOptions = {},
): Promise<AnalysisResult<readonly SpectralOverlapBand[]>> {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new AudioCodeError("INVALID_ANALYSIS_OPTIONS", "spectralOverlap options must be an object");
  }
  const unknown = Object.keys(options).find((key) => key !== "range");
  if (unknown !== undefined) {
    throw new AudioCodeError("INVALID_ANALYSIS_OPTIONS", `spectralOverlap has an unknown option: ${unknown}`);
  }
  if (!/^sha256:[0-9a-f]{64}$/.test(renderHash)) {
    throw new AudioCodeError("INVALID_ANALYSIS_OPTIONS", "spectralOverlap requires an immutable render hash");
  }
  if (typeof a !== "string" || a.length === 0 || typeof b !== "string" || b.length === 0) {
    throw new AudioCodeError("INVALID_ANALYSIS_OPTIONS", "spectralOverlap requires two named nodes");
  }
  const project = projectOrCompiled instanceof CompiledProject ? projectOrCompiled.project : projectOrCompiled;
  const artifact = await materializeIr(project);
  if (projectOrCompiled instanceof CompiledProject && projectOrCompiled.projectHash !== artifact.projectHash) {
    throw new AudioCodeError("CANONICALIZATION_MISMATCH", "compiled project no longer matches its canonical artifact");
  }
  const normalized = {
    a,
    b,
    ...(options.range !== undefined ? { range: normalizedAnalysisRange(options.range) } : {}),
  };
  const optionsJson = stableStringify(normalized);
  const optionsHash = createHash("sha256").update(optionsJson).digest("hex");
  const optionsPath = resolve(
    artifact.ctx.artifactRoot,
    "build",
    `${artifact.projectHash.slice(7)}.${optionsHash}.spectral-overlap.json`,
  );
  await publishNativeInput(optionsPath, `${optionsJson}\n`);
  return await invoke([
    "spectral-overlap",
    "--ir", artifact.irPath,
    "--render-hash", renderHash,
    "--project-root", artifact.ctx.projectRoot,
    "--artifact-root", artifact.ctx.artifactRoot,
    "--options", optionsPath,
  ]) as AnalysisResult<readonly SpectralOverlapBand[]>;
}

export async function occupancy(
  projectOrCompiled: AudioProject | CompiledProject,
  renderHash: string,
  options: OccupancyOptions = {},
): Promise<AnalysisResult<OccupancyValue>> {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new AudioCodeError("INVALID_ANALYSIS_OPTIONS", "occupancy options must be an object");
  }
  const unknown = Object.keys(options).find((key) => key !== "range");
  if (unknown !== undefined) {
    throw new AudioCodeError("INVALID_ANALYSIS_OPTIONS", `occupancy has an unknown option: ${unknown}`);
  }
  if (!/^sha256:[0-9a-f]{64}$/.test(renderHash)) {
    throw new AudioCodeError("INVALID_ANALYSIS_OPTIONS", "occupancy requires an immutable render hash");
  }
  const project = projectOrCompiled instanceof CompiledProject ? projectOrCompiled.project : projectOrCompiled;
  const artifact = await materializeIr(project);
  if (projectOrCompiled instanceof CompiledProject && projectOrCompiled.projectHash !== artifact.projectHash) {
    throw new AudioCodeError("CANONICALIZATION_MISMATCH", "compiled project no longer matches its canonical artifact");
  }
  const normalized = {
    ...(options.range !== undefined ? { range: normalizedAnalysisRange(options.range) } : {}),
  };
  const optionsJson = stableStringify(normalized);
  const optionsHash = createHash("sha256").update(optionsJson).digest("hex");
  const optionsPath = resolve(
    artifact.ctx.artifactRoot,
    "build",
    `${artifact.projectHash.slice(7)}.${optionsHash}.occupancy.json`,
  );
  await publishNativeInput(optionsPath, `${optionsJson}\n`);
  return await invoke([
    "occupancy",
    "--ir", artifact.irPath,
    "--render-hash", renderHash,
    "--project-root", artifact.ctx.projectRoot,
    "--artifact-root", artifact.ctx.artifactRoot,
    "--options", optionsPath,
  ]) as AnalysisResult<OccupancyValue>;
}

export async function transients(
  projectOrCompiled: AudioProject | CompiledProject,
  renderHash: string,
  nodeId: string,
  options: TransientsOptions = {},
): Promise<AnalysisResult<TransientsValue>> {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new AudioCodeError("INVALID_ANALYSIS_OPTIONS", "transients options must be an object");
  }
  const unknown = Object.keys(options).find((key) => key !== "range");
  if (unknown !== undefined) {
    throw new AudioCodeError("INVALID_ANALYSIS_OPTIONS", `transients has an unknown option: ${unknown}`);
  }
  if (!/^sha256:[0-9a-f]{64}$/.test(renderHash)) {
    throw new AudioCodeError("INVALID_ANALYSIS_OPTIONS", "transients requires an immutable render hash");
  }
  if (typeof nodeId !== "string" || nodeId.length === 0) {
    throw new AudioCodeError("INVALID_ANALYSIS_OPTIONS", "transients requires a named node");
  }
  const project = projectOrCompiled instanceof CompiledProject ? projectOrCompiled.project : projectOrCompiled;
  const artifact = await materializeIr(project);
  if (projectOrCompiled instanceof CompiledProject && projectOrCompiled.projectHash !== artifact.projectHash) {
    throw new AudioCodeError("CANONICALIZATION_MISMATCH", "compiled project no longer matches its canonical artifact");
  }
  const normalized = {
    node: nodeId,
    ...(options.range !== undefined ? { range: normalizedAnalysisRange(options.range) } : {}),
  };
  const optionsJson = stableStringify(normalized);
  const optionsHash = createHash("sha256").update(optionsJson).digest("hex");
  const optionsPath = resolve(
    artifact.ctx.artifactRoot,
    "build",
    `${artifact.projectHash.slice(7)}.${optionsHash}.transients.json`,
  );
  await publishNativeInput(optionsPath, `${optionsJson}\n`);
  return await invoke([
    "transients",
    "--ir", artifact.irPath,
    "--render-hash", renderHash,
    "--project-root", artifact.ctx.projectRoot,
    "--artifact-root", artifact.ctx.artifactRoot,
    "--options", optionsPath,
  ]) as AnalysisResult<TransientsValue>;
}

export async function dynamics(
  projectOrCompiled: AudioProject | CompiledProject,
  renderHash: string,
  nodeId: string,
  options: DynamicsOptions = {},
): Promise<AnalysisResult<DynamicsValue>> {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new AudioCodeError("INVALID_ANALYSIS_OPTIONS", "dynamics options must be an object");
  }
  const unknown = Object.keys(options).find((key) => key !== "range");
  if (unknown !== undefined) {
    throw new AudioCodeError("INVALID_ANALYSIS_OPTIONS", `dynamics has an unknown option: ${unknown}`);
  }
  if (!/^sha256:[0-9a-f]{64}$/.test(renderHash)) {
    throw new AudioCodeError("INVALID_ANALYSIS_OPTIONS", "dynamics requires an immutable render hash");
  }
  if (typeof nodeId !== "string" || nodeId.length === 0) {
    throw new AudioCodeError("INVALID_ANALYSIS_OPTIONS", "dynamics requires a named node");
  }
  const project = projectOrCompiled instanceof CompiledProject ? projectOrCompiled.project : projectOrCompiled;
  const artifact = await materializeIr(project);
  if (projectOrCompiled instanceof CompiledProject && projectOrCompiled.projectHash !== artifact.projectHash) {
    throw new AudioCodeError("CANONICALIZATION_MISMATCH", "compiled project no longer matches its canonical artifact");
  }
  const normalized = {
    node: nodeId,
    ...(options.range !== undefined ? { range: normalizedAnalysisRange(options.range) } : {}),
  };
  const optionsJson = stableStringify(normalized);
  const optionsHash = createHash("sha256").update(optionsJson).digest("hex");
  const optionsPath = resolve(
    artifact.ctx.artifactRoot,
    "build",
    `${artifact.projectHash.slice(7)}.${optionsHash}.dynamics.json`,
  );
  await publishNativeInput(optionsPath, `${optionsJson}\n`);
  return await invoke([
    "dynamics",
    "--ir", artifact.irPath,
    "--render-hash", renderHash,
    "--project-root", artifact.ctx.projectRoot,
    "--artifact-root", artifact.ctx.artifactRoot,
    "--options", optionsPath,
  ]) as AnalysisResult<DynamicsValue>;
}

export async function phaseCorrelation(
  projectOrCompiled: AudioProject | CompiledProject,
  renderHash: string,
  pairs: readonly (readonly [string, string])[],
  options: PhaseCorrelationOptions = {},
): Promise<AnalysisResult<readonly PhaseCorrelationBand[]>> {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new AudioCodeError("INVALID_ANALYSIS_OPTIONS", "phaseCorrelation options must be an object");
  }
  const unknown = Object.keys(options).find((key) => key !== "range");
  if (unknown !== undefined) {
    throw new AudioCodeError("INVALID_ANALYSIS_OPTIONS", `phaseCorrelation has an unknown option: ${unknown}`);
  }
  if (!/^sha256:[0-9a-f]{64}$/.test(renderHash)) {
    throw new AudioCodeError("INVALID_ANALYSIS_OPTIONS", "phaseCorrelation requires an immutable render hash");
  }
  if (!Array.isArray(pairs) || pairs.length === 0 || pairs.some((pair) =>
    !Array.isArray(pair) || pair.length !== 2
      || typeof pair[0] !== "string" || pair[0].length === 0
      || typeof pair[1] !== "string" || pair[1].length === 0)) {
    throw new AudioCodeError("INVALID_ANALYSIS_OPTIONS", "phaseCorrelation requires one or more pairs of named nodes");
  }
  const pairKeys = pairs.map((pair) => JSON.stringify(pair));
  if (new Set(pairKeys).size !== pairKeys.length) {
    throw new AudioCodeError("INVALID_ANALYSIS_OPTIONS", "phaseCorrelation pair requests must be unique");
  }
  const project = projectOrCompiled instanceof CompiledProject ? projectOrCompiled.project : projectOrCompiled;
  const artifact = await materializeIr(project);
  if (projectOrCompiled instanceof CompiledProject && projectOrCompiled.projectHash !== artifact.projectHash) {
    throw new AudioCodeError("CANONICALIZATION_MISMATCH", "compiled project no longer matches its canonical artifact");
  }
  const normalized = {
    pairs,
    ...(options.range !== undefined ? { range: normalizedAnalysisRange(options.range) } : {}),
  };
  const optionsJson = stableStringify(normalized);
  const optionsHash = createHash("sha256").update(optionsJson).digest("hex");
  const optionsPath = resolve(
    artifact.ctx.artifactRoot,
    "build",
    `${artifact.projectHash.slice(7)}.${optionsHash}.phase-correlation.json`,
  );
  await publishNativeInput(optionsPath, `${optionsJson}\n`);
  return await invoke([
    "phase-correlation",
    "--ir", artifact.irPath,
    "--render-hash", renderHash,
    "--project-root", artifact.ctx.projectRoot,
    "--artifact-root", artifact.ctx.artifactRoot,
    "--options", optionsPath,
  ]) as AnalysisResult<readonly PhaseCorrelationBand[]>;
}
