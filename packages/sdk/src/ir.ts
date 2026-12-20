import { hasInvariantCycle } from "./section-cycles.js";
import { validateVoiceCapabilities } from "./voice-capabilities.js";
import { IdentityRecorder } from "./compiler-provenance.js";
import { Control, lowerControl, lowerModulated, type ModulatedParameter } from "./controls.js";
import { binaryHash, canonicalStringify, canonicalWithRecords, semanticHash, stableStringify } from "./canonical.js";
import type { LoweredGraph } from "./graph.js";
import {
  graphAssetNames, graphMaterializations, lowerGraph, Materialization, materializationConsumesRootSeed,
  materializationKind, materializationNoteHz, materializationParameters, materializationSeed, materializationSource,
  materializationVelocity, Signal,
} from "./graph.js";
import { Buffer, assetObjectHash } from "./assets.js";
import { instrumentVariant, type Instrument } from "./instruments.js";
import { beatRationalFrom } from "./notes.js";
import { PlayablePattern, SourceBank, TriggerPattern, type LayerEvent } from "./playable.js";
import { ratAdd, ratSub, ratMul, ratDiv, ratCmp, rational } from "./rational.js";
import { Arrangement, Clip, Section } from "./arrangement.js";
import { sectionLayout, type Transition } from "./transitions.js";
import { Bus, Effect, masterHasAuthoredId, duckSpec, effectSpec, effectSemantic, sendSpec, widthSpec } from "./mix.js";
import type { Bpm, Ms, Seconds } from "./units.js";
import { AudioCodeError, beats, bpm } from "./units.js";
import type { AudioProject } from "./project.js";
import { clockRational, type TempoPointIR, type MeterPointIR, type PatternPlacementClock } from "./musical-time.js";

export const SCHEMA_VERSION = "2.28";
export const COMPILER_VERSION = "0.1.6";
export const CANONICALIZER_VERSION = "1";
export const DEFAULT_REGISTRY_VERSION = "3";

export interface AssetIR {
  readonly logicalName: string;
  readonly sourceHash: string;
  readonly pcmHash: string;
  readonly channels: number;
  readonly sampleRate: number;
  readonly frames: number;
}

export { assetObjectHash } from "./assets.js";

export interface MaterializationIR {
  readonly id: string;
  readonly kind: "signal" | "instrument";
  readonly graph: string;
  readonly root: string;
  readonly instrument: string | null;
  readonly noteHz: number | null;
  readonly velocity: number | null;
  readonly parameters: EventParameterBindingIR | null;
  readonly durationMs: number;
  readonly tailMs: number;
  readonly seed: number | "inherit";
  readonly structuralHash: string;
}

export interface ProjectIR {
  readonly schemaVersion: "2.28";
  readonly engineProfile: {
    readonly resamplerVersion?: string;
    readonly engineVersion: "0.1.0";
    readonly compilerVersion: "0.1.6";
    readonly canonicalizerVersion: "1";
    readonly defaultRegistryVersion: "3";
    readonly sampleFormat: "f32";
    readonly defaultBlockSize: 512;
    readonly nativeChannelLayout: "stereo";
    readonly dspPrimitiveVersions: Readonly<Record<string, string>>;
    readonly controlVersions: Readonly<Record<string, string>>;
  };
  readonly assets: Readonly<Record<string, AssetIR>>;
  readonly materializations: Readonly<Record<string, MaterializationIR>>;
  readonly dspGraphs: Readonly<Record<string, LoweredGraph>>;
  readonly instruments: Readonly<Record<string, InstrumentIR>>;
  readonly patterns: Readonly<Record<string, NotePatternIR>>;
  readonly clips: Readonly<Record<string, ClipIR>>;
  readonly sections: Readonly<Record<string, SectionIR>>;
  readonly arrangements: Readonly<Record<string, ArrangementIR>>;
  readonly effects: Readonly<Record<string, EffectIR>>;
  readonly buses: Readonly<Record<string, BusIR>>;
  readonly masters: Readonly<Record<string, MasterIR>>;
  readonly tempoMap: { readonly points: readonly TempoPointIR[] };
  readonly meterMap: { readonly points: readonly MeterPointIR[] };
  readonly roots: { readonly arrangement: string; readonly master: string };
  readonly aliases: Readonly<Record<string, string>>;
  readonly standalone: {
    readonly sourceKind: "signal" | "buffer" | "materialization" | "playable" | "arrangement";
    readonly durationSeconds: number | null;
    readonly materialization?: string;
    readonly playable?: {
      readonly sources: readonly { readonly pattern: string; readonly instrument: string; readonly gainDb: number; readonly durationBeats: BeatRationalIR }[];
      readonly durationBeats: BeatRationalIR;
      /** Amplitude tail after the last NoteOff: the longest layer release. */
      readonly tailSeconds: number;
    };
    readonly arrangement?: {
      readonly durationBeats: BeatRationalIR;
      readonly tailSeconds: number;
    };
  };
}

export type BusInputIR =
  | { readonly kind: "arrangement"; readonly arrangement: string }
  | { readonly kind: "bus"; readonly bus: string }
  | { readonly kind: "send"; readonly source: string; readonly levelDb: number | ModulatedParameter; readonly preFader: boolean }
  | { readonly kind: "clip"; readonly clip: string }
  | { readonly kind: "graph"; readonly graph: string; readonly root: string }
  | { readonly kind: "playable"; readonly patterns: readonly string[] };
export interface BusIR {
  readonly id: string;
  readonly inputs: readonly BusInputIR[];
  readonly chain: readonly string[];
  readonly gainDb: number | ModulatedParameter;
  readonly pan: number | ModulatedParameter;
  readonly duck: DuckIR | null;
  readonly width: WidthIR | null;
}
export interface WidthIR {
  readonly amount: number | ModulatedParameter;
  readonly monoBelowHz: number | null;
}
export interface DuckIR {
  readonly source: DuckSourceIR;
  readonly amountDb: number;
  readonly attackMs: number;
  readonly releaseMs: number;
  readonly holdMs: number;
  readonly detector: "peak" | "rms";
  readonly band: { readonly lowHz: number; readonly highHz: number } | null;
}
export type DuckSourceIR =
  | { readonly kind: "bus"; readonly bus: string }
  | { readonly kind: "placed-pattern"; readonly patterns: readonly string[] }
  | { readonly kind: "ghost-pattern"; readonly sources: readonly (CompiledPlayableSourceIR & { readonly cycleBeats: BeatRationalIR })[] };
export interface MasterIR {
  readonly id: string;
  readonly input: string;
  readonly chain: readonly string[];
  readonly ceilingDbtp: number | null;
}
type EffectWire<T> = T extends Control<unknown> ? ModulatedParameter
  : T extends readonly (infer U)[] ? readonly EffectWire<U>[]
  : T extends object ? {readonly [K in keyof T]: EffectWire<T[K]>} : T;

export type EffectIR = EffectWire<
  | ({ readonly id: string; readonly type: "wasm-v1"; readonly structuralHash: string } & import("./mix.js").WasmDefinition)
  | {
      readonly id: string;
      readonly type: "eq";
      readonly bands: readonly import("./mix.js").EqBand[];
      readonly structuralHash: string;
    }
  | ({
      readonly id: string;
      readonly type: "compressor";
      readonly structuralHash: string;
    } & import("./mix.js").NormalizedCompressorOptions)
  | ({
      readonly id: string;
      readonly type: "limiter";
      readonly structuralHash: string;
    } & import("./mix.js").NormalizedLimiterOptions)
  | ({
      readonly id: string;
      readonly type: "delay";
      readonly structuralHash: string;
    } & import("./mix.js").NormalizedDelayEffectOptions)
  | ({
      readonly id: string;
      readonly type: "reverb";
      readonly structuralHash: string;
    } & import("./mix.js").NormalizedReverbOptions)
  | ({
      readonly id: string;
      readonly type: "distortion";
      readonly structuralHash: string;
    } & import("./mix.js").NormalizedDistortionOptions)>;

export interface BeatRationalIR { readonly numerator: string; readonly denominator: string }
export interface InstrumentIR {
  readonly id: string; readonly graph: string; readonly root: string; readonly maxVoices: number;
  readonly steal: "oldest" | "quietest" | "none"; readonly chokeGroup?: string; readonly randomStreamId?: string;
  readonly articulations: readonly string[];
  readonly parameters: readonly { readonly name: string; readonly path: string; readonly unit?: string; readonly default: unknown; readonly min?: unknown; readonly max?: unknown }[];
  readonly variants: readonly { readonly name: string; readonly parameters: EventParameterBindingIR }[];
}
export interface EventParameterBindingIR {
  readonly kind: "parameter-binding-v1";
  /** Named preset applied before `values`, when notation selected one. */
  readonly variant?: string;
  /** Declared parameter name to the value this event binds it to. */
  readonly values: Readonly<Record<string, unknown>>;
}
export interface NoteEventIR {
  readonly sampleIndex?: number;
  readonly id: string; readonly onset: BeatRationalIR;
  readonly pitch: { readonly midi: number; readonly frequencyHz: number };
  readonly occurrenceIndex: number; readonly duration: BeatRationalIR; readonly velocity: number; readonly gate: number; readonly articulation?: string;
  readonly parameters?: EventParameterBindingIR;
}
export interface NotePatternIR { readonly id: string; readonly kind: "note-pattern" | "trigger-pattern"; readonly instrument: string; readonly events: readonly NoteEventIR[] }

export interface SectionIR {
  readonly id: string;
  readonly lengthBeats: BeatRationalIR;
  readonly sources: readonly (CompiledPlayableSourceIR & { readonly cycleBeats: BeatRationalIR })[];
  readonly clips: readonly string[];
  readonly transitionIn?: TransitionIR;
  readonly transitionOut?: TransitionIR;
}

export interface TransitionIR {
  readonly kind: "cut" | "fade" | "overlap";
  readonly duration?: { readonly unit: "beats" | "bars"; readonly value: number };
}
function transitionIr(value: Transition | undefined): TransitionIR | undefined {
  return value ? Object.freeze({kind: value.kind, ...(value.duration ? {duration: Object.freeze({unit: value.duration.unit, value: value.duration.value})} : {})}) : undefined;
}

export interface ClipIR {
  readonly id: string;
  readonly sourceKind: "buffer" | "materialization" | "signal";
  readonly asset: string | null;
  readonly materialization: string | null;
  readonly graph: string;
  readonly root: string;
  readonly timelineStart: BeatRationalIR;
  readonly timelineDuration: BeatRationalIR;
  readonly coordinateScope: "section" | "arrangement";
  readonly gainDb: number;
  readonly adaptation?: import("./arrangement.js").ClipAdaptation;
}

export interface CompiledPlayableSourceIR {
  readonly pattern: string;
  readonly instrument: string;
  readonly gainDb: number;
  readonly durationBeats: BeatRationalIR;
}

export interface ArrangementIR {
  readonly id: string;
  readonly items: readonly ArrangementItemIR[];
}
export type ArrangementItemIR = SectionInstanceIR | DirectClipInstanceIR;
export interface SectionInstanceIR {
  readonly kind: "section";
  readonly instanceId: string;
  readonly section: string;
  readonly repeatIndex: number;
  readonly localOverrides: readonly { readonly replacementSection: string }[];
  readonly transitionIn?: TransitionIR;
  readonly transitionOut?: TransitionIR;
}
export interface DirectClipInstanceIR { readonly kind: "clip"; readonly instanceId: string; readonly clip: string }

export interface SourceMapIR {
  readonly nodes: Readonly<Record<string, { readonly file: string; readonly line: number }>>;
}

export interface CompiledArtifact {
  readonly ir: ProjectIR;
  readonly projectHash: string;
  readonly canonicalJson: string;
  readonly sourceMap?: SourceMapIR;
}

export { canonicalStringify, semanticHash, stableStringify } from "./canonical.js";

export interface LockfileData {
  readonly schemaVersion: string;
  readonly samples: Readonly<Record<string, AssetIR>>;
}

function seconds(value: Ms | Seconds | undefined): number | null {
  if (value === undefined) return null;
  return value.unit === "ms" ? value.value / 1000 : value.value;
}

function bufferGraph(source: Buffer, asset: AssetIR, graphId = "main"): LoweredGraph {
  const parameters = { logicalName: source.logicalName, transforms: source.transforms };
  const structuralHash = semanticHash({ type: "sample-player", parameters: { contentHash: assetObjectHash(asset), transforms: source.transforms }, inputHashes: [] });
  const id = `node-${semanticHash({ structuralHash, canonicalPosition: source.explicitId ?? "root" }).slice(7, 31)}`;
  const node = Object.freeze({ id, type: "sample-player", parameters, inputs: Object.freeze([]), structuralHash, ...(source.explicitId ? { explicitId: source.explicitId } : {}), purity: "pure" as const });
  return Object.freeze({ id: graphId, root: id, nodes: Object.freeze({ [id]: node }), aliases: Object.freeze(source.explicitId ? { [source.explicitId]: id } : {}) });
}

function materializationGraph(
  source: Materialization,
  materialization: string,
  graphId = "main",
  exposeAlias = true,
): LoweredGraph {
  const parameters = Object.freeze({ materialization });
  const inheritsSeed = materializationSeed(source) === "inherit"
    && materializationConsumesRootSeed(source);
  const structuralHash = semanticHash({
    type: "materialization-player",
    parameters: { structuralHash: source.structuralHash },
    inputHashes: [],
    ...(inheritsSeed ? { randomStreamId: materialization } : {}),
  });
  const id = `node-${semanticHash({ structuralHash, canonicalPosition: exposeAlias ? source.explicitId : "root" }).slice(7, 31)}`;
  const node = Object.freeze({
    id,
    type: "materialization-player",
    parameters,
    inputs: Object.freeze([]),
    structuralHash,
    ...(exposeAlias ? { explicitId: source.explicitId } : {}),
    purity: inheritsSeed ? "seeded" as const : "pure" as const,
    ...(inheritsSeed ? { randomStreamId: materialization } : {}),
  });
  return Object.freeze({
    id: graphId,
    root: id,
    nodes: Object.freeze({ [id]: node }),
    aliases: Object.freeze(exposeAlias ? { [source.explicitId]: id } : {}),
  });
}

export interface ClipSourceMetadata { readonly frames: number; readonly sampleRate: number }

class SourceCompilation {
  readonly banks = new Map<SourceBank, string>();
  bankHash(bank: SourceBank): string {
    let hash = this.banks.get(bank);
    if (!hash) this.banks.set(bank, hash = bank.structuralHash());
    return hash;
  }
  readonly identities = new IdentityRecorder();
  readonly voices = new Map<Instrument, ReturnType<typeof compiledInstrument>>();
  readonly assets = new Map<string, AssetIR>();
  readonly graphs: (readonly [string, LoweredGraph])[] = [];
  readonly instruments: (readonly [string, InstrumentIR])[] = [];
  readonly materializations: (readonly [string, MaterializationIR])[] = [];
  private readonly visiting = new Set<Materialization>();
  private readonly completed = new Set<Materialization>();
  constructor(readonly lockfile: LockfileData | undefined, readonly project: AudioProject, readonly clipMetadata: ReadonlyMap<Buffer, ClipSourceMetadata> = new Map(), readonly cache?: PatternCache) {}
  asset(name: string): AssetIR {
    const asset = this.lockfile?.samples[name];
    if (!asset) throw new AudioCodeError("MISSING_SAMPLE", `sample is not present in manifest.lock: ${name}`, { logicalName: name });
    this.assets.set(name, asset);
    return asset;
  }
  graphSources(signal: Signal): Readonly<Record<string, AssetIR>> {
    const assets = Object.fromEntries(graphAssetNames(signal).map((name) => [name, this.asset(name)]));
    for (const source of graphMaterializations(signal)) this.includeMaterialization(source);
    return Object.freeze(assets);
  }
  private includeMaterialization(source: Materialization): void {
    if (this.completed.has(source)) return;
    if (this.visiting.has(source)) throw new AudioCodeError("INVALID_ROUTE_CYCLE", "materialization source dependencies contain a cycle");
    if (this.visiting.size >= 64) throw new AudioCodeError("RESOURCE_LIMIT", "materialization source dependency depth exceeds 64");
    this.visiting.add(source);
    try {
      const compiled = compiledMaterialization(source, this, "main", true);
      this.graphs.push([compiled.childGraph.id, compiled.childGraph]);
      this.materializations.push([compiled.id, compiled.ir]);
      if (compiled.instrument) this.instruments.push([compiled.instrument.id, compiled.instrument.ir]);
      this.completed.add(source);
    } finally { this.visiting.delete(source); }
  }
}

function compiledInstrument(instrument: Instrument, context: SourceCompilation): { readonly id: string; readonly ir: InstrumentIR; readonly graph: LoweredGraph } {
  // Many sections use exactly the same instrument. Its graph and provenance
  // have already been validated for this project and lockfile.
  const prior = context.voices.get(instrument);
  if (prior) return prior;
  const glide = instrument._spec.voice._spec.parameters.glide as { value?: number } | undefined;
  if (glide && (glide.value ?? 0) > 0 && instrument._spec.maxVoices !== 1) {
    throw new AudioCodeError("INVALID_VOICE_COUNT", "subtractive glide requires .voices(1)");
  }
  const structuralHash = instrument.structuralHash();
  const id = instrument.explicitId ?? `instrument-${structuralHash.slice(7, 31)}`;
  context.identities.record("instrument", id, instrument.explicitId);
  const graph = lowerGraph(instrument._spec.voice, "voice", context.graphSources(instrument._spec.voice), context.project); const graphId = `instrument-${id}`;
  validateVoiceCapabilities(graph);
  const remapped = Object.freeze({ ...graph, id: graphId }); const spec = instrument._spec;
  const variants = Object.freeze(spec.variants.map((variant) => Object.freeze({
    name: variant.name,
    parameters: Object.freeze({ kind: "parameter-binding-v1" as const, values: Object.freeze({ ...variant.values }) }),
  })));
  const ir: InstrumentIR = Object.freeze({ id, graph: graphId, root: graph.root, maxVoices: spec.maxVoices, steal: spec.steal, ...(spec.chokeGroup ? { chokeGroup: spec.chokeGroup } : {}), ...(spec.randomStreamId ? { randomStreamId: spec.randomStreamId } : {}), articulations: spec.articulations, parameters: spec.parameters, variants });
  const result = Object.freeze({ id, ir, graph: remapped });
  context.voices.set(instrument, result);
  return result;
}

function compiledMaterialization(
  source: Materialization,
  context: SourceCompilation,
  playerGraphId: string,
  exposeAlias: boolean,
): CompiledMaterialization {
  const id = `materialization-${source.structuralHash.slice(7, 31)}`;
  const kind = materializationKind(source);
  const instrument = kind === "instrument"
    ? compiledInstrument(materializationSource(source) as Instrument, context)
    : undefined;
  const sourceSignal = kind === "signal" ? materializationSource(source) as Signal
    : (materializationSource(source) as Instrument)._spec.voice;
  const assetMap = context.graphSources(sourceSignal);
  const assets = Object.freeze(Object.entries(assetMap));
  const childGraph = kind === "signal"
    ? Object.freeze({ ...lowerGraph(materializationSource(source) as Signal, "project", assetMap, context.project), id: `${id}-graph` })
    : instrument!.graph;
  const playerGraph = materializationGraph(source, id, playerGraphId, exposeAlias);
  return Object.freeze({
    id,
    childGraph,
    playerGraph,
    ...(instrument ? { instrument } : {}),
    assets,
    ir: Object.freeze({
      id,
      kind,
      instrument: instrument?.id ?? null,
      graph: childGraph.id,
      root: childGraph.root,
      noteHz: materializationNoteHz(source),
      velocity: materializationVelocity(source)?.value ?? null,
      parameters: kind === "instrument"
        ? Object.freeze({
          kind: "parameter-binding-v1" as const,
          values: Object.freeze({ ...materializationParameters(source) }),
        })
        : null,
      durationMs: source.duration.value,
      tailMs: source.tail?.value ?? 0,
      seed: materializationSeed(source),
      structuralHash: source.structuralHash,
    }),
  });
}

interface CompiledLayer {
  readonly instrument: InstrumentIR;
  readonly graph: LoweredGraph;
  readonly pattern: NotePatternIR;
  readonly duration: BeatRationalIR;
  readonly gainDb: number;
  readonly tailSeconds: number;
}

/**
 * Lowers the layers of a standalone project, in canonical order. Layers are
 * summed, so authoring order carries no meaning; ordering by pattern ID makes
 * two projects that differ only in the order the layers were written produce
 * the same hash. Two layers cannot share a pattern ID: their note IDs would
 * collide and break NoteOn/NoteOff pairing.
 */
function compiledPlayables(layers: readonly PlayablePattern[], rootSeed: number, bpmValue: number, context: SourceCompilation, placement?: PatternPlacementClock): readonly CompiledLayer[] {
  const compiled = layers
    .flatMap((layer) => compiledLayersForPattern(layer, rootSeed, bpmValue, context, placement))
    .sort((left, right) => (left.pattern.id < right.pattern.id ? -1 : left.pattern.id > right.pattern.id ? 1 : 0));
  for (let index = 1; index < compiled.length; index += 1) {
    if (compiled[index]!.pattern.id === compiled[index - 1]!.pattern.id) {
      throw new AudioCodeError("DUPLICATE_PATTERN", `two standalone layers compile to the same pattern: ${compiled[index]!.pattern.id}`, { pattern: compiled[index]!.pattern.id });
    }
  }
  return Object.freeze(compiled);
}

function mergedAliases(layers: readonly {readonly graph: LoweredGraph}[]): Readonly<Record<string, string>> {
  const merged: Record<string, string> = {};
  for (const layer of layers) {
    for (const [alias, target] of Object.entries(layer.graph.aliases)) {
      if (merged[alias] !== undefined && merged[alias] !== target) {
        throw new AudioCodeError("DUPLICATE_ID", `standalone layers declare conflicting alias: ${alias}`, { alias });
      }
      merged[alias] = target;
    }
  }
  return Object.freeze(merged);
}

function recordsById<T>(entries: readonly (readonly [string, T])[], kind: string): Readonly<Record<string, T>> {
  const records: Record<string, T> = {};
  for (const [id, value] of entries) {
    const previous = records[id];
    if (previous !== undefined && previous !== value && canonicalStringify(previous) !== canonicalStringify(value)) {
      throw new AudioCodeError("DUPLICATE_ID", `two ${kind} records use the same ID with different definitions: ${id}`, { id });
    }
    records[id] = value;
  }
  return Object.freeze(records);
}

/**
 * Lowers one layer into a canonical `note-pattern`. Onsets and durations arrive
 * as exact rationals from the algebra and stay exact through the IR, so a
 * triplet or a swung 8th never lands a sample early.
 */
function resolvedEventParameters(event: LayerEvent, instrument: Instrument): Readonly<Record<string, unknown>> | undefined {
  const variant = event.variant === undefined ? undefined : instrumentVariant(instrument, { kind: "name", name: event.variant });
  if (!variant && !event.parameters) return undefined;
  return Object.freeze({ ...(variant?.values ?? {}), ...(event.parameters ?? {}) });
}

function bankPatternId(base: string, sourceKey: string): string {
  const direct = `${base}.${sourceKey}`;
  if (direct.length <= 128) return direct;
  return `${base.slice(0, 95)}.${semanticHash({ base, sourceKey }).slice(7, 31)}`;
}

type CachedLayer = Pick<CompiledLayer, "pattern" | "duration"> & { readonly index: number };

/** Owned by one source generation in the isolated Canvas evaluator. Never
 * retain a graph, instrument, project or a user's preview callback here. */
export class PatternCache {
  private readonly records = new Map<string, { bytes: number; layers: readonly CachedLayer[] }>();
  private readonly serialized = new WeakMap<object, string>();
  private readonly capacity = 16 * 1024 * 1024;
  private used = 0;

  get(key: string) {
    const record = this.records.get(key);
    if (!record) return;
    this.records.delete(key);
    this.records.set(key, record);
    return record.layers;
  }

  remember(key: string, layers: readonly CachedLayer[]) {
    // Budget the retained IR as well as its serialized text. Evict cold
    // patterns so a succession of rhythm edits cannot fill the cache forever.
    let bytes = 2 * key.length + layers.reduce((n, l) => n + 512 + 1024 * l.pattern.events.length, 0);
    if (bytes > this.capacity) return;
    const records = layers.map(({ pattern }) => canonicalStringify(pattern));
    bytes += records.reduce((n, text) => n + 2 * text.length, 0);
    if (bytes > this.capacity) return;
    while (this.used + bytes > this.capacity || this.records.size >= 4096) {
      const oldest = this.records.keys().next().value!;
      this.used -= this.records.get(oldest)!.bytes;
      this.records.delete(oldest);
    }
    this.used += bytes;
    layers.forEach(({ pattern }, i) => this.serialized.set(pattern, records[i]!));
    this.records.set(key, { bytes, layers });
  }

  serialize(ir: ProjectIR) { return canonicalWithRecords(ir, this.serialized); }
}

function compiledLayersForPattern(layer: PlayablePattern, rootSeed: number, bpmValue: number, context: SourceCompilation, placement?: PatternPlacementClock, namespace?: string, allowEmpty = false): readonly CompiledLayer[] {
  if (placement?.durationBeats) {
    const cycles = layer.clock(placement).cycleAtBeat(ratAdd(placement.origin, placement.durationBeats));
    if (ratCmp(cycles, rational(100_000)) > 0) throw new AudioCodeError("PATTERN_RESOURCE_LIMIT", "finite pattern placement exceeds 100000 authored cycles");
  }
  const instruments = layer.sourceInstruments();
  // The pattern AST is data. Key all query and identity inputs at full
  // precision. Mapped clocks and instrument-dependent event bindings use
  // normal lowering. Even a cache hit must compile the current voice graph.
  let key: string | undefined;
  if (context.cache && allowEmpty && !clockIsMapped(context.project) &&
      (layer.constructor === PlayablePattern || layer.constructor === TriggerPattern) &&
      instruments.every(v => !v._spec.samplePlayer)) {
    const source = layer.source instanceof SourceBank
      ? [context.bankHash(layer.source), instruments.map(v=>v.explicitId)]
      : compiledInstrument(layer.instrument,context).id;
    const beat = (r:{n:bigint;d:bigint}) => String(r.n)+"/"+r.d;
    key = binaryHash(stableStringify({source, rootSeed, bpmValue, namespace, node:layer._node, length:layer._cycleLength,
      count:layer.cycleCount, extent:layer.extentMode, trigger:layer instanceof TriggerPattern,
      id:layer._explicitId, random:layer._randomStreamId, seed:layer._seed,
      origin:placement && beat(placement.origin), duration:placement?.durationBeats && beat(placement.durationBeats)}));
    const cached = context.cache.get(key);
    if (cached) return cached.map(({index,pattern,duration}) => {
      const voice = instruments[index]!;
      const compiled = compiledInstrument(voice,context);
      context.identities.record("pattern",pattern.id,layer._explicitId);
      return {pattern,duration,instrument:compiled.ir,graph:compiled.graph,gainDb:layer.gainDb,tailSeconds:voice.releaseSeconds()};
    });
  }
  const events = layer.layerEvents(rootSeed, bpmValue, placement);
  const extent = placement ? placement.durationBeats ?? layer.clock(placement).localBeat(rational(layer.cycleCount)) : undefined;
  if (events.length === 0 && !allowEmpty) throw new AudioCodeError("INVALID_PATTERN", "a playable layer must emit at least one event");
  const selected = events.length === 0 ? [0] : [...new Set(events.map((event) => event.sourceIndex))].sort((left, right) => left - right);
  const layers = selected.map((sourceIndex) => {
    const instrument = instruments[sourceIndex];
    if (!instrument) throw new AudioCodeError("INVALID_VARIANT_INDEX", `source index ${sourceIndex} is outside this bank`, { index: sourceIndex });
    const sourceKey = layer.source instanceof SourceBank
      ? layer.source.addressing === "named" ? layer.source.entryNames[sourceIndex]! : String(sourceIndex)
      : "0";
    return compiledLayer(layer, instrument, events.filter((event) => event.sourceIndex === sourceIndex), events, sourceKey, context, extent, namespace);
  });
  if (key && events.every(event => !event.parameters && !event.variant)) {
    context.cache!.remember(key, layers.map(({ pattern, duration }, i) => ({ pattern, duration, index: selected[i]! })));
  }
  return layers;
}

function clockIsMapped(project: AudioProject): boolean {
  const meter = project.meterMap.points;
  return project.tempoMap.points.length > 1 || meter.length > 1 || meter[0]!.numerator !== 4 || meter[0]!.denominator !== 4;
}

function musicalLength(value: { readonly unit: "beats" | "bars"; readonly value: number }, project?: AudioProject, origin = rational(0)): { n: bigint; d: bigint } {
  if (project) return project.meterMap.spanAt(origin, value);
  const text = String(value.value);
  const [whole, fraction = ""] = text.split(".");
  return rational(BigInt(`${whole}${fraction}`) * (value.unit === "bars" ? 4n : 1n), 10n ** BigInt(fraction.length));
}

interface CompiledSection {
  readonly id: string;
  readonly ir: SectionIR;
  readonly layers: readonly CompiledLayer[];
  readonly playableTaps: readonly { readonly value: PlayablePattern; readonly layers: readonly CompiledLayer[] }[];
  readonly clips: readonly { readonly value: Clip; readonly compiled: CompiledClip }[];
  readonly tailSeconds: number;
}

interface CompiledClip {
  readonly id: string;
  readonly ir: ClipIR;
  readonly graph: LoweredGraph;
  readonly asset?: AssetIR;
  readonly materialization?: CompiledMaterialization;
}

interface CompiledMaterialization {
  readonly id: string;
  readonly ir: MaterializationIR;
  readonly childGraph: LoweredGraph;
  readonly playerGraph: LoweredGraph;
  readonly instrument?: ReturnType<typeof compiledInstrument>;
  readonly assets: readonly (readonly [string, AssetIR])[];
}

function clipId(clip: Clip, scope: "section" | "arrangement", namespace?: string): string {
  if (namespace) return `clip-${semanticHash({ clip: clipId(clip, scope), placement: namespace }).slice(7, 31)}`;
  const source = clip.audioSource instanceof Buffer
    ? { kind: "buffer", logicalName: clip.audioSource.logicalName, transforms: clip.audioSource.transforms }
    : { kind: "materialization", structuralHash: clip.audioSource.structuralHash };
  return clip.explicitId ?? `clip-${semanticHash({
    source,
    start: clip.timelineStart,
    duration: clip.timelineDuration ?? null,
    sourceTempo: clip.sourceTempo ?? null,
    gain: clip.gainDb,
    scope,
    ...(clip.adaptation ? {adaptation:clip.adaptation} : {}),
  }).slice(7, 31)}`;
}

function clipGraphId(id: string): string {
  const direct = `clip-${id}`;
  if (direct.length <= 128) return direct;
  return `clip-${id.slice(0, 95)}-${semanticHash({ clip: id }).slice(7, 31)}`;
}

// Source metadata is provided by the async native build path. Pure compilation
// can resolve an untransformed locked Buffer or an authored finite materialization.
function clipDuration(clip: Clip, context: SourceCompilation, project: AudioProject, at: {n: bigint; d: bigint}) {
  if (clip.adaptation?.stretch && clip.timelineDuration === undefined && clip.sourceTempo === undefined) {
    throw new AudioCodeError("MISSING_STRETCH_TARGET", "clip stretch requires duration or sourceTempo");
  }
  let sourceSeconds;
  if (clip.audioSource instanceof Materialization) {
    sourceSeconds = ratDiv(clockRational(clip.audioSource.duration.value + (clip.audioSource.tail?.value ?? 0)), rational(1000));
  } else {
    const source = clip.audioSource;
    const metadata = context.clipMetadata.get(source) ?? (source.transforms.length === 0 ? context.asset(source.logicalName) : undefined);
    if (metadata) {
      if (!Number.isSafeInteger(metadata.frames) || metadata.frames <= 0 || !Number.isSafeInteger(metadata.sampleRate) || metadata.sampleRate <= 0)
        throw new AudioCodeError("INVALID_CLIP_DURATION", "clip source must contain finite nonempty decoded audio");
      sourceSeconds = rational(metadata.frames, metadata.sampleRate);
    }
  }
  let selectedSeconds = sourceSeconds;
  if (clip.adaptation?.sourceRangeMs) {
    const [start, end] = clip.adaptation.sourceRangeMs;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start)
      throw new AudioCodeError("INVALID_TIME_RANGE", "clip source range must be finite and increasing");
    if (!sourceSeconds) throw new AudioCodeError("UNRESOLVED_SOURCE_METADATA", "use build() to resolve the transformed clip source");
    if (ratCmp(ratDiv(clockRational(end), rational(1000)), sourceSeconds) > 0)
      throw new AudioCodeError("INVALID_TIME_RANGE", "clip source range lies outside decoded content");
    selectedSeconds = ratDiv(ratSub(clockRational(end), clockRational(start)), rational(1000));
  }
  const duration = clip.timelineDuration !== undefined ? musicalLength(clip.timelineDuration, project, at) : (() => {
    if (!sourceSeconds || !selectedSeconds) throw new AudioCodeError("UNRESOLVED_SOURCE_METADATA", "use build() to resolve the transformed clip source");
    if (clip.adaptation?.stretch && clip.sourceTempo) return ratDiv(ratMul(sourceSeconds, clockRational(clip.sourceTempo.value)), rational(60));
    const seconds = ratDiv(selectedSeconds, clockRational(clip.adaptation?.rate ?? 1));
    return ratSub(project.tempoMap.beatAtSeconds(ratAdd(project.tempoMap.secondsAtBeat(at), seconds)), at);
  })();
  if (duration.n <= 0n) throw new AudioCodeError("INVALID_CLIP_DURATION", "clip duration must be positive");
  const windowMs = ratMul(ratSub(project.tempoMap.secondsAtBeat(ratAdd(at, duration)), project.tempoMap.secondsAtBeat(at)), rational(1000));
  if ([clip.adaptation?.fadeInMs ?? 0, clip.adaptation?.fadeOutMs ?? 0].some(value => !Number.isFinite(value) || value < 0 || ratCmp(clockRational(value), windowMs) > 0))
    throw new AudioCodeError("INVALID_CLIP", "clip fades may not exceed the timeline duration");
  return duration;
}

function compiledClip(clip: Clip, scope: "section" | "arrangement", context: SourceCompilation, project: AudioProject, origin = rational(0), namespace?: string): CompiledClip {
  const lockfile = context.lockfile;
  const id = clipId(clip, scope, namespace);
  context.identities.record("clip", id, clip.explicitId);
  const graphId = clipGraphId(id);
  const start = musicalLength(clip.timelineStart, project, origin);
  const duration = clipDuration(clip, context, project, ratAdd(origin, start));
  if (clip.audioSource instanceof Buffer) {
    const asset = lockfile?.samples[clip.audioSource.logicalName];
    if (!asset) throw new AudioCodeError("MISSING_SAMPLE", `sample is not present in manifest.lock: ${clip.audioSource.logicalName}`, { logicalName: clip.audioSource.logicalName });
    // A clip is the public timeline target. The underlying Buffer's optional
    // ID must not become a second alias each time that source is placed.
    const source = new Buffer(clip.audioSource.logicalName, clip.audioSource.transforms);
    const graph = bufferGraph(source, asset, graphId);
    return Object.freeze({
      id,
      graph,
      asset,
      ir: Object.freeze({
        id,
        sourceKind: "buffer" as const,
        asset: clip.audioSource.logicalName,
        materialization: null,
        graph: graph.id,
        root: graph.root,
        timelineStart: beatRationalFrom(start.n, start.d),
        timelineDuration: beatRationalFrom(duration.n, duration.d),
        coordinateScope: scope,
        gainDb: clip.gainDb.value,
        ...(clip.adaptation ? {adaptation:clip.adaptation} : {}),
      }),
    });
  }
  const materialization = compiledMaterialization(clip.audioSource, context, graphId, false);
  return Object.freeze({
    id,
    graph: materialization.playerGraph,
    materialization,
    ir: Object.freeze({
      id,
      sourceKind: "materialization" as const,
      asset: null,
      materialization: materialization.id,
      graph: materialization.playerGraph.id,
      root: materialization.playerGraph.root,
      timelineStart: beatRationalFrom(start.n, start.d),
      timelineDuration: beatRationalFrom(duration.n, duration.d),
      coordinateScope: scope,
      gainDb: clip.gainDb.value,
        ...(clip.adaptation ? {adaptation:clip.adaptation} : {}),
    }),
  });
}

function compiledSection(section: Section, rootSeed: number, derived: boolean, project: AudioProject, origin: {n: bigint; d: bigint}, context: SourceCompilation): CompiledSection {
  const length = musicalLength(section.length, project, origin);
  const placement = clockIsMapped(project) ? {...project, origin, durationBeats: length} : undefined;
  const namespace = placement ? semanticHash({ origin: beatRationalFrom(origin.n, origin.d), length: beatRationalFrom(length.n, length.d), tempoMap: project.tempoMap, meterMap: project.meterMap }) : undefined;
  const playableLayers = section.layers.filter((layer): layer is PlayablePattern => layer instanceof PlayablePattern);
  const clips = section.layers.filter((layer): layer is Clip => layer instanceof Clip);
  for (const clip of clips) {
    const start = musicalLength(clip.timelineStart, project, origin);
    if (start.n * length.d >= length.n * start.d) {
      const source = clip.audioSource instanceof Buffer ? clip.audioSource.logicalName : clip.audioSource.explicitId;
      throw new AudioCodeError("INVALID_CLIP_DURATION", `clip ${clip.explicitId ?? source} starts outside section ${section.explicitId}`);
    }
  }
  const playableTaps = playableLayers.map((value) => {
    const full = placement !== undefined || !hasInvariantCycle(value._node, value.cycleBeats());
    const finite = full ? placement ?? {...project, origin, durationBeats:length} : undefined;
    // Constant clocks share one finite definition across section repeats. Native
    // instance identity still distinguishes notes; different extents must not
    // collide under one authored pattern ID. Mapped placement identity is retained.
    const sourceNamespace = namespace ?? (full ? semanticHash({sectionCycles:"1", length:beatRationalFrom(length.n,length.d)}) : undefined);
    return Object.freeze({value, full, layers:compiledLayersForPattern(value.cycles(1), rootSeed,
      project.tempo.value, context, finite, sourceNamespace, true)});
  });
  const placed = playableTaps.flatMap(({ value, layers, full }) =>
    layers.map((layer) => ({ layer, cycle: full ? length : value.cycleBeats() })));
  const layers = placed.map(({ layer }) => layer);
  const sourceRecords = placed.map(({ layer, cycle }) => {
    return Object.freeze({
      pattern: layer.pattern.id,
      instrument: layer.instrument.id,
      gainDb: layer.gainDb,
      durationBeats: layer.duration,
      cycleBeats: beatRationalFrom(cycle.n, cycle.d),
    });
  }).sort((left, right) => left.pattern.localeCompare(right.pattern));
  const compiledClips = clips.map((value) => Object.freeze({ value, compiled: compiledClip(value, "section", context, project, origin, namespace) }));
  const clipIds = compiledClips.map(({compiled}) => compiled.id).sort();
  const semantic = { lengthBeats: beatRationalFrom(length.n, length.d), sources: sourceRecords, clips: clipIds,
    ...(section.transitionIn ? {transitionIn: transitionIr(section.transitionIn)!} : {}),
    ...(section.transitionOut ? {transitionOut: transitionIr(section.transitionOut)!} : {}),
  };
  const id = derived ? `section-${semanticHash(semantic).slice(7, 31)}` : section.explicitId;
  context.identities.record("section", id, section.explicitId);
  return Object.freeze({
    id,
    ir: Object.freeze({ id, ...semantic, sources: Object.freeze(sourceRecords), clips: Object.freeze(clipIds) }),
    layers: Object.freeze(layers),
    playableTaps: Object.freeze(playableTaps),
    clips: Object.freeze(compiledClips),
    tailSeconds: Math.max(0, ...layers.map((layer) => layer.tailSeconds)),
  });
}

function compileArrangementProject(project: AudioProject, authoredArrangement: Arrangement | undefined, context: SourceCompilation): ProjectIR {
  const authoredMaster = project.master;
  if (!authoredMaster || project.arrangement !== authoredArrangement) {
    throw new AudioCodeError("UNROUTED_ARRANGEMENT_LAYER", "an Arrangement must be rendered through project({ arrangement, master })");
  }
  const authoredBus = authoredMaster.input;
  const arrangement = authoredArrangement ?? {instances: [], directClips: [], explicitId: undefined};
  const arrangementIdentity = [
    ...arrangement.instances.map((instance) => ({ kind: "section", position: instance.position, section: instance.base.explicitId, repeatIndex: instance.repeatIndex })),
    ...arrangement.directClips.map((instance) => ({ kind: "clip", position: instance.position, clip: clipId(instance.clip, "arrangement") })),
  ].sort((left, right) => left.position - right.position);
  const arrangementId = arrangement.explicitId ?? `arrangement-${semanticHash(arrangementIdentity).slice(7, 31)}`;
  context.identities.record("arrangement", arrangementId, arrangement.explicitId);
  context.identities.record("master", authoredMaster.explicitId, masterHasAuthoredId(authoredMaster) ? authoredMaster.explicitId : undefined, true);
  const compiledDefinitions = new Map<Section, Map<string, CompiledSection>>();
  const definition = (section: Section, derived: boolean, origin: {n: bigint; d: bigint}): CompiledSection => {
    const key = clockIsMapped(project) ? `${origin.n}/${origin.d}` : "constant";
    const definitions = compiledDefinitions.get(section) ?? new Map<string, CompiledSection>();
    const existing = definitions.get(key);
    if (existing) return existing;
    const compiled = compiledSection(section, 0, derived || definitions.size > 0, project, origin, context);
    definitions.set(key, compiled);
    compiledDefinitions.set(section, definitions);
    return compiled;
  };
  let cursor = project.duration ? project.tempoMap.beatAtSeconds(clockRational(seconds(project.duration)!)) : rational(0n);
  let tailSeconds = 0;
  const effectiveDefinitions: CompiledSection[] = [];
  const layout = sectionLayout(arrangement.instances, project.meterMap);
  const sectionItems = arrangement.instances.map((instance, index) => {
    const placement = layout[index]!;
    cursor = placement.start;
    const base = compiledDefinitions.get(instance.base)?.values().next().value ?? definition(instance.base, false, cursor);
    const effective = definition(instance.effective, instance.effective !== instance.base, cursor);
    const changed = effective.id !== base.id;
    const instanceId = `instance-${semanticHash({ arrangement: arrangementId, position: instance.position, section: base.id, repeatIndex: instance.repeatIndex }).slice(7, 31)}`;
    cursor = placement.end;
    tailSeconds = Math.max(tailSeconds, effective.tailSeconds);
    effectiveDefinitions.push(effective);
    return { position: instance.position, item: Object.freeze({ kind: "section" as const, instanceId, section: base.id, repeatIndex: instance.repeatIndex, localOverrides: Object.freeze(changed ? [Object.freeze({ replacementSection: effective.id })] : []),
      ...(instance.effective !== instance.base && instance.effective.transitionIn ? {transitionIn: transitionIr(instance.effective.transitionIn)!} : {}),
      ...(instance.effective !== instance.base && instance.effective.transitionOut ? {transitionOut: transitionIr(instance.effective.transitionOut)!} : {}),
    }) };
  });
  const compiled = [...compiledDefinitions.values()].flatMap(definitions => [...definitions.values()]);
  const layers = compiled.flatMap((entry) => entry.layers);
  const clipRecords = [
    ...compiled.flatMap((entry) => entry.clips.map(({compiled}) => compiled)),
    ...arrangement.directClips.map(({clip}) => compiledClip(clip, "arrangement", context, project)),
  ];
  const directItems = arrangement.directClips.map(({ clip, position }) => {
    const id = clipId(clip, "arrangement");
    const instanceId = `instance-${semanticHash({ arrangement: arrangementId, position, clip: id }).slice(7, 31)}`;
    const start = musicalLength(clip.timelineStart, project);
    const duration = clipDuration(clip, context, project, start);
    const end = ratAdd(start, duration);
    if (end.n * cursor.d > cursor.n * end.d) cursor = end;
    return { position, item: Object.freeze({ kind: "clip" as const, instanceId, clip: id }) };
  });
  // A direct signal is a finite timeline graph placement, evaluated by the
  // same retained graph owner as other timeline sources. No materialization,
  // sample player, note or hidden synthesis rewrite is involved.
  const signalClips = new Map<Signal, CompiledClip>();
  const visitedSignalBuses = new Set<Bus>();
  const collectSignals = (bus: Bus): void => {
    if (visitedSignalBuses.has(bus)) return;
    visitedSignalBuses.add(bus);
    for (const input of bus.inputs) {
      if (input instanceof Bus) collectSignals(input);
      else if (input instanceof Signal && !signalClips.has(input)) {
        const pending: [Signal,number][] = [[input,1]], depths = new Map<Signal,number>();
        while (pending.length) {
          const [node,depth] = pending.pop()!;
          if (depth > 256 || depths.size > 4096) throw new AudioCodeError("RESOURCE_LIMIT", "continuous signal graph exceeds 4096 nodes or depth 256");
          if ((depths.get(node) ?? 0) >= depth) continue;
          depths.set(node,depth);
          if (depths.size > 4096) throw new AudioCodeError("RESOURCE_LIMIT", "continuous signal graph exceeds 4096 nodes");
          for (const child of node._spec.inputs) pending.push([child,depth+1]);
        }
        const lowered = lowerGraph(input, "project", context.graphSources(input), {...project, durationBeats: cursor});
        const id = input.explicitId ?? `signal-${semanticHash({root:lowered.root}).slice(7,31)}`;
        context.identities.record("clip", id, input.explicitId);
        const graph = Object.freeze({...lowered, id: clipGraphId(id)});
        const compiled: CompiledClip = Object.freeze({id,graph,ir:Object.freeze({
          id,sourceKind:"signal",asset:null,materialization:null,graph:graph.id,root:graph.root,
          timelineStart:beatRationalFrom(0n,1n),timelineDuration:beatRationalFrom(cursor.n,cursor.d),
          coordinateScope:"arrangement",gainDb:0,
        })});
        signalClips.set(input,compiled);
      }
    }
    const sent = sendSpec(bus); if (sent) collectSignals(sent.source);
    const duck = duckSpec(bus); if (duck?.source instanceof Bus) collectSignals(duck.source);
  };
  collectSignals(authoredBus);
  const signalById = new Map<string,CompiledClip>();
  for (const clip of signalClips.values()) {
    const previous = signalById.get(clip.id);
    if (previous && canonicalStringify(previous) !== canonicalStringify(clip)) throw new AudioCodeError("DUPLICATE_ID", `conflicting continuous signal ID: ${clip.id}`);
    signalById.set(clip.id,clip);
  }
  const signalRecords = [...signalById.values()].sort((a,b)=>a.id.localeCompare(b.id));
  clipRecords.push(...signalRecords);
  const items = [...sectionItems, ...directItems].sort((left, right) => left.position - right.position).map(({ item }) => item);
  items.push(...signalRecords.map(clip => Object.freeze({kind:"clip" as const,clip:clip.id,
    instanceId:`instance-${semanticHash({arrangement:arrangementId,signal:clip.id}).slice(7,31)}`})));
  const audibleLayers = effectiveDefinitions.flatMap((entry) => entry.layers);
  const audibleClipIds = new Set([
    ...effectiveDefinitions.flatMap((entry) => entry.clips.map(({compiled}) => compiled.id)),
    ...arrangement.directClips.map((entry) => clipId(entry.clip, "arrangement")),
  ]);
  const first = audibleLayers[0]?.graph ?? clipRecords.find((clip) => audibleClipIds.has(clip.id))?.graph;
  if (!first && signalRecords.length === 0) throw new AudioCodeError("UNSUPPORTED_SOURCE", "an arrangement must contain an audible layer");
  const playableTapIds = new Map<PlayablePattern, Set<string>>();
  const clipTapIds = new Map<Clip, Set<string>>();
  for (const entry of effectiveDefinitions) {
    for (const tap of entry.playableTaps) {
      const ids = playableTapIds.get(tap.value) ?? new Set<string>();
      for (const layer of tap.layers) ids.add(layer.pattern.id);
      playableTapIds.set(tap.value, ids);
    }
    for (const {value, compiled} of entry.clips) {
      const ids = clipTapIds.get(value) ?? new Set<string>();
      ids.add(compiled.id);
      clipTapIds.set(value, ids);
    }
  }
  for (const { clip } of arrangement.directClips) {
    const ids = clipTapIds.get(clip) ?? new Set<string>();
    ids.add(clipId(clip, "arrangement"));
    clipTapIds.set(clip, ids);
  }
  // Resolve the complete detector release bound before lowering any mapped
  // ghost. Traversal order must not change an earlier detector's query extent.
  const tailBuses = [authoredBus], visitedTailBuses = new Set<Bus>();
  while (tailBuses.length) {
    const bus = tailBuses.pop()!;
    if (visitedTailBuses.has(bus)) continue;
    visitedTailBuses.add(bus);
    for (const input of bus.inputs) if (input instanceof Bus) tailBuses.push(input);
    const sent = sendSpec(bus); if (sent) tailBuses.push(sent.source);
    const duck = duckSpec(bus);
    if (duck?.source instanceof Bus) tailBuses.push(duck.source);
    else if (duck) tailSeconds = Math.max(tailSeconds,...duck.source.sourceInstruments().map(source=>source.releaseSeconds()));
  }
  const detectorLayers: CompiledLayer[] = [];
  const compiledDuckPatterns = new Map<TriggerPattern, DuckSourceIR>();
  const compileDuckSource = (source: Bus | TriggerPattern): DuckSourceIR => {
    if (source instanceof Bus) {
      compileBus(source);
      return Object.freeze({ kind: "bus" as const, bus: source.explicitId });
    }
    const cached = compiledDuckPatterns.get(source);
    if (cached) return cached;
    const placed = playableTapIds.get(source);
    const compiledSource = placed
      ? Object.freeze({ kind: "placed-pattern" as const, patterns: Object.freeze([...placed].sort()) })
      : (() => {
        // One millisecond covers final frame rounding at every supported
        // output rate. Native execution still stops at its exact source end.
        const finite = clockIsMapped(project) || !hasInvariantCycle(source._node, source.cycleBeats());
        const horizon = finite ? project.tempoMap.beatAtSeconds(ratAdd(
          project.tempoMap.secondsAtBeat(cursor),ratAdd(clockRational(tailSeconds),rational(1,1000)))) : undefined;
        const placement = horizon ? {...project,origin:rational(0),durationBeats:horizon} : undefined;
        const compiledGhost = compiledLayersForPattern(source.cycles(1), 0, project.tempo.value, context, placement, undefined, true);
        detectorLayers.push(...compiledGhost);
        tailSeconds = Math.max(tailSeconds, ...compiledGhost.map((layer) => layer.tailSeconds));
        const cycle = horizon ?? source.cycleBeats();
        return Object.freeze({
          kind: "ghost-pattern" as const,
          sources: Object.freeze(compiledGhost.map((layer) => Object.freeze({
            pattern: layer.pattern.id,
            instrument: layer.instrument.id,
            gainDb: layer.gainDb,
            durationBeats: layer.duration,
            cycleBeats: beatRationalFrom(cycle.n, cycle.d),
          })).sort((left, right) => left.pattern.localeCompare(right.pattern))),
        });
      })();
    compiledDuckPatterns.set(source, compiledSource);
    return compiledSource;
  };
  const busRecords: Record<string, BusIR> = {};
  const busObjects = new Map<string, Bus>();
  const effectRecords: Record<string, EffectIR> = {};
  const effectObjects = new Map<string, Effect>();
  const compileEffect = (effect: Effect, path: string): string => {
    let semantic = lowerModulated(effectSemantic(effectSpec(effect)), "project", {durationBeats: cursor, bpm: project.tempo.value, tempoMap: project.tempoMap, meterMap: project.meterMap}, effect.explicitId ?? path) as Record<string, unknown>;
    const delayTime = semantic.time as {unit?:string; control?:{unit:string;type:string}} | undefined;
    if (semantic.type === "delay" && (delayTime?.unit ?? delayTime?.control?.unit) === "beats"
      && (project.tempoMap.points.length > 1 || (delayTime?.control && delayTime.control.type !== "constant"))) {
      semantic = {...semantic, clock: {tempoMap:project.tempoMap,meterMap:project.meterMap}};
    }
    const structuralHash = semanticHash(semantic);
    const id = effect.explicitId ?? `effect-${structuralHash.slice(7, 31)}`;
    context.identities.record("effect", id, effect.explicitId);
    const previous = effectObjects.get(id);
    if (previous && previous !== effect && (effect.explicitId !== undefined || effectRecords[id]!.structuralHash !== structuralHash)) {
      throw new AudioCodeError("DUPLICATE_ID", `two effects use the same ID: ${id}`);
    }
    if (!previous) {
      effectObjects.set(id, effect);
      effectRecords[id] = Object.freeze({...semantic, id, structuralHash}) as EffectIR;
    }
    return id;
  };
  const routeValue = (value: { readonly value: number } | Control<unknown>, path: string): number | ModulatedParameter =>
    value instanceof Control
      ? Object.freeze({ kind: "control-v1", control: lowerControl(value, "project", {durationBeats: cursor, bpm: project.tempo.value, tempoMap: project.tempoMap, meterMap: project.meterMap}, path) })
      : value.value;
  const visiting = new Set<string>();
  const compileBus = (authored: Bus): void => {
    context.identities.record("bus", authored.explicitId, authored.explicitId);
    const previous = busObjects.get(authored.explicitId);
    if (previous && previous !== authored) throw new AudioCodeError("DUPLICATE_ID", `two buses use the same ID: ${authored.explicitId}`);
    if (previous) return;
    if (visiting.has(authored.explicitId)) throw new AudioCodeError("INVALID_ROUTE_CYCLE", `bus routing cycle at ${authored.explicitId}`);
    visiting.add(authored.explicitId);
    const authoredSend = sendSpec(authored);
    const inputs = authoredSend ? (() => {
      compileBus(authoredSend.source);
      return [Object.freeze({
        kind: "send" as const,
        source: authoredSend.source.explicitId,
        levelDb: routeValue(authoredSend.level, `${authored.explicitId}.send.level`),
        preFader: authoredSend.preFader,
      })];
    })() : authored.inputs.flatMap((input): BusInputIR[] => {
      if (input instanceof Bus) {
        compileBus(input);
        return [Object.freeze({ kind: "bus" as const, bus: input.explicitId })];
      }
      if (input instanceof Arrangement) {
        if (input !== authoredArrangement) throw new AudioCodeError("UNPLACED_BUS_INPUT", "a bus consumes a different arrangement than the project");
        if (signalRecords.length > 0) return [
          ...([...new Set(audibleLayers.map(layer => layer.pattern.id))].sort().length ?
            [Object.freeze({kind:"playable" as const, patterns:Object.freeze([...new Set(audibleLayers.map(layer => layer.pattern.id))].sort())})] : []),
          ...[...audibleClipIds].sort().map(clip => Object.freeze({kind:"clip" as const,clip})),
        ];
        return [Object.freeze({ kind: "arrangement" as const, arrangement: arrangementId })];
      }
      if (input instanceof PlayablePattern) {
        const ids = playableTapIds.get(input);
        if (!ids) throw new AudioCodeError("UNPLACED_BUS_INPUT", "a playable bus input is not placed in the project arrangement");
        return [Object.freeze({ kind: "playable" as const, patterns: Object.freeze([...ids].sort()) })];
      }
      if (input instanceof Signal) return [Object.freeze({kind:"clip" as const,clip:signalClips.get(input)!.id})];
      const ids = clipTapIds.get(input);
      if (!ids) throw new AudioCodeError("UNPLACED_BUS_INPUT", "a clip bus input is not placed in the project arrangement");
      return [...ids].sort().map((clip) => Object.freeze({ kind: "clip" as const, clip }));
    });
    const authoredDuck = duckSpec(authored);
    const compiledDuckSource = authoredDuck ? compileDuckSource(authoredDuck.source) : null;
    const authoredWidth = widthSpec(authored);
    visiting.delete(authored.explicitId);
    busObjects.set(authored.explicitId, authored);
    busRecords[authored.explicitId] = Object.freeze({
      id: authored.explicitId,
      inputs: Object.freeze(inputs),
      chain: Object.freeze(authored.chain.map((effect, index) => compileEffect(effect, `${authored.explicitId}.effect.${index}`))),
      gainDb: routeValue(authored.gainDb, `${authored.explicitId}.gain`),
      pan: routeValue(authored.panPosition, `${authored.explicitId}.pan`),
      duck: authoredDuck ? Object.freeze({
        source: compiledDuckSource!,
        amountDb: authoredDuck.amount.value,
        attackMs: authoredDuck.attack.value,
        releaseMs: authoredDuck.release.value,
        holdMs: authoredDuck.hold.value,
        detector: authoredDuck.detector,
        band: authoredDuck.band ? Object.freeze({
          lowHz: authoredDuck.band.low.value,
          highHz: authoredDuck.band.high.value,
        }) : null,
      }) : null,
      width: authoredWidth ? Object.freeze({
        amount: routeValue(authoredWidth.amount, `${authored.explicitId}.width`),
        monoBelowHz: authoredWidth.monoBelow?.value ?? null,
      }) : null,
    });
  };
  compileBus(authoredBus);
  const masterChain = Object.freeze(authoredMaster.chain.map((effect, index) => compileEffect(effect, `master.effect.${index}`)));
  const allPlayableLayers = [...layers, ...detectorLayers];
  const compiledMaterializations = clipRecords.flatMap((clip) => clip.materialization ? [clip.materialization] : []);
  const allGraphs = [
    ...allPlayableLayers.map((layer) => layer.graph),
    ...clipRecords.map((clip) => clip.graph),
    ...compiledMaterializations.map((materialization) => materialization.childGraph),
  ];
  const ir: ProjectIR = Object.freeze({
    schemaVersion: SCHEMA_VERSION,
    engineProfile: Object.freeze({ engineVersion: "0.1.0", compilerVersion: COMPILER_VERSION, canonicalizerVersion: CANONICALIZER_VERSION, defaultRegistryVersion: DEFAULT_REGISTRY_VERSION, sampleFormat: "f32", defaultBlockSize: 512, nativeChannelLayout: "stereo", resamplerVersion: "kaiser-sinc-radius64-beta12-v1", dspPrimitiveVersions: Object.freeze({ oscillator: "2", noise: "1", impulse: "1", gain: "1", mix: "1", pan: "1", svf12: "1", eq: "2", compressor: "3", limiter: "1", delay: "1", delayEffect: "3", reverb: "2", distortion: "3", convolve: "1", saturate: "4", clip: "3", samplePlayer: "3", materializationPlayer: "4", clipAdaptation: "1", sectionTransition: "2", voiceEnvelope: "2", voiceGate: "5" }), controlVersions: Object.freeze({ tree: "5", evaluator: "5" }) }),
    assets: recordsById([
      ...clipRecords.flatMap((clip) => clip.asset && clip.ir.asset ? [[clip.ir.asset, clip.asset] as const] : []),
      ...compiledMaterializations.flatMap((materialization) => materialization.assets),
    ], "asset"),
    materializations: recordsById(compiledMaterializations.map((materialization) => [materialization.id, materialization.ir] as const), "materialization"),
    dspGraphs: recordsById(allGraphs.map((graph) => [graph.id, graph] as const), "DSP graph"),
    instruments: recordsById([
      ...allPlayableLayers.map((layer) => [layer.instrument.id, layer.instrument] as const),
      ...compiledMaterializations.flatMap((materialization) => materialization.instrument
        ? [[materialization.instrument.id, materialization.instrument.ir] as const]
        : []),
    ], "instrument"),
    patterns: recordsById(allPlayableLayers.map((layer) => [layer.pattern.id, layer.pattern] as const), "pattern"),
    clips: recordsById(clipRecords.map((clip) => [clip.id, clip.ir] as const), "clip"),
    sections: recordsById(compiled.map((entry) => [entry.id, entry.ir] as const), "section"),
    arrangements: Object.freeze({ [arrangementId]: Object.freeze({ id: arrangementId, items: Object.freeze(items) }) }),
    effects: Object.freeze(effectRecords),
    buses: Object.freeze(busRecords),
    masters: Object.freeze({ [authoredMaster.explicitId]: Object.freeze({ id: authoredMaster.explicitId, input: authoredBus.explicitId, chain: masterChain, ceilingDbtp: authoredMaster.ceiling?.value ?? null }) }),
    tempoMap: Object.freeze({ points: project.tempoMap.points }),
    meterMap: Object.freeze({ points: project.meterMap.points }),
    roots: Object.freeze({ arrangement: arrangementId, master: authoredMaster.explicitId }),
    aliases: mergedAliases([...allPlayableLayers,...signalRecords]),
    standalone: Object.freeze({ sourceKind: "arrangement" as const, durationSeconds: null, arrangement: Object.freeze({ durationBeats: beatRationalFrom(cursor.n, cursor.d), tailSeconds }) }),
  });
  return ir;
}

function compiledLayer(
  layer: PlayablePattern,
  instrument: Instrument,
  events: readonly LayerEvent[],
  extentEvents: readonly LayerEvent[],
  sourceKey: string,
  context: SourceCompilation,
  mappedExtent?: { readonly n: bigint; readonly d: bigint },
  namespace?: string,
): CompiledLayer {
  const compiled = compiledInstrument(instrument, context);
  const patternKind = layer instanceof TriggerPattern ? "trigger-pattern" as const : "note-pattern" as const;
  // The pattern hash uses source order. The note hashes use playback order
  // but share the exact same reduced beats and resolved parameter bindings.
  const normalized = events.map((event) => ({
    onset: beatRationalFrom(event.onsetBeats.n, event.onsetBeats.d),
    duration: beatRationalFrom(event.durationBeats.n, event.durationBeats.d),
    pitch: event.pitch.midi, velocity: event.velocity, gate: event.gate,
    articulation: event.articulation, parameters: resolvedEventParameters(event, instrument), variant: event.variant,
    ...(event.sampleIndex === undefined ? {} : { sampleIndex: event.sampleIndex }),
  }));
  const identity = semanticHash({
    events: normalized,
    instrument: compiled.id,
    explicitId: layer._explicitId,
    ...(namespace ? { placement: namespace } : {}),
    ...(layer.source instanceof SourceBank ? { sourceKey, sourceBank: context.bankHash(layer.source) } : {}),
  });
  const authoredPatternId = layer._explicitId === undefined
    ? `pattern-${identity.slice(7, 31)}`
    : layer.source instanceof SourceBank ? bankPatternId(layer._explicitId, sourceKey) : layer._explicitId;
  const patternId = namespace ? `pattern-${semanticHash({ id: authoredPatternId, placement: namespace }).slice(7, 31)}` : authoredPatternId;
  context.identities.record("pattern", patternId, layer._explicitId);
  // Canonical event order is onset, then pitch, then within-onset occurrence.
  const ordered = events
    .map((event, index) => ({ event, index }))
    .sort((left, right) => {
      const a = left.event.onsetBeats; const b = right.event.onsetBeats;
      const cross = a.n * b.d - b.n * a.d;
      if (cross !== 0n) return cross < 0n ? -1 : 1;
      return left.event.pitch.midi - right.event.pitch.midi || left.index - right.index;
    });
  const irEvents = ordered.map(({ event, index: sourceIndex }, index) => {
    const { onset, duration, parameters } = normalized[sourceIndex]!;
    return Object.freeze({
      id: `note-${semanticHash({ patternIdentity: identity, onset, pitch: event.pitch.midi, occurrence: index, event: { duration, velocity: event.velocity, gate: event.gate, articulation: event.articulation, parameters, variant: event.variant, ...(event.sampleIndex === undefined ? {} : { sampleIndex: event.sampleIndex }) } }).slice(7, 31)}`,
      onset,
      pitch: Object.freeze({ midi: event.pitch.midi, frequencyHz: event.pitch.frequency.value }),
      occurrenceIndex: index,
      ...(event.sampleIndex === undefined ? {} : { sampleIndex: event.sampleIndex }),
      duration,
      velocity: event.velocity,
      gate: event.gate,
      ...(event.articulation ? { articulation: event.articulation } : {}),
      ...(event.variant !== undefined || event.parameters !== undefined ? { parameters: Object.freeze({
        kind: "parameter-binding-v1" as const,
        ...(event.variant === undefined ? {} : { variant: event.variant }),
        values: Object.freeze({ ...(event.parameters ?? {}) }),
      }) } : {}),
    });
  });
  const pattern: NotePatternIR = Object.freeze({ id: patternId, kind: patternKind, instrument: compiled.id, events: Object.freeze(irEvents) });
  // Notation declares slots, so a trailing rest still belongs to the loop and
  // the extent is the whole cycle span. A note list has no notation, so its
  // extent is where its content ends.
  const contentEnd = extentEvents.reduce((longest, event) => {
    const total = {
      n: event.onsetBeats.n * event.durationBeats.d + event.durationBeats.n * event.onsetBeats.d,
      d: event.onsetBeats.d * event.durationBeats.d,
    };
    return longest.n * total.d >= total.n * longest.d ? longest : total;
  }, { n: 0n, d: 1n });
  let extent: { n: bigint; d: bigint };
  if (layer.extentMode === "cycles") {
    const span = mappedExtent ?? ratMul(layer.cycleBeats(), rational(BigInt(layer.cycleCount)));
    // The cycle span is the floor, not the ceiling. A timing transform --
    // swing, humanize, a forward nudge -- can push the last event past the
    // final slot, and that event still has to sound, so the extent covers
    // whichever ends later. For a layer with no such transform the span
    // already covers the content and this changes nothing.
    extent = span.n * contentEnd.d >= contentEnd.n * span.d ? { n: span.n, d: span.d } : contentEnd;
  } else {
    extent = contentEnd;
  }
  return Object.freeze({ instrument: compiled.ir, graph: compiled.graph, pattern, duration: beatRationalFrom(extent.n, extent.d), gainDb: layer.gainDb, tailSeconds: instrument.releaseSeconds() });
}

export function compileProjectIr(project: AudioProject, lockfile?: LockfileData, sourceMap?: SourceMapIR, clipMetadata?: ReadonlyMap<Buffer, ClipSourceMetadata>, cache?: PatternCache): CompiledArtifact {
  const context = new SourceCompilation(lockfile, project, clipMetadata, cache);
  const base = compileProjectIrBase(project, context);
  const instruments = recordsById([...Object.entries(base.instruments), ...context.instruments], "instrument");
  const engineProfile = Object.keys(instruments).length === 0 ? base.engineProfile : Object.freeze({
    ...base.engineProfile,
    dspPrimitiveVersions: Object.freeze({ ...base.engineProfile.dspPrimitiveVersions, impulse: "1", voiceEnvelope: "2", voiceGate: "5" }),
  });
  const ir: ProjectIR = Object.freeze({ ...base, engineProfile,
    assets: recordsById([...Object.entries(base.assets), ...context.assets], "asset"),
    dspGraphs: recordsById([...Object.entries(base.dspGraphs), ...context.graphs], "DSP graph"),
    instruments,
    materializations: recordsById([...Object.entries(base.materializations), ...context.materializations], "materialization"),
  });
  // Only the completed IR is published. Hash the exact bytes we already serialize.
  const canonicalJson = cache ? cache.serialize(ir) : canonicalStringify(ir);
  const artifact = Object.freeze({ ir, projectHash: binaryHash(canonicalJson), canonicalJson, ...(sourceMap ? { sourceMap } : {}) });
  context.identities.attach(artifact);
  return artifact;
}

function compileProjectIrBase(project: AudioProject, context: SourceCompilation): ProjectIR {
  const lockfile = context.lockfile;
  if (project.master) return compileArrangementProject(project, project.arrangement, context);
  const playableLayers: readonly PlayablePattern[] | undefined = Array.isArray(project.source) ? project.source : undefined;
  if (playableLayers) {
    const layers = compiledPlayables(playableLayers, 0, project.tempo.value, context, clockIsMapped(project) ? {...project, origin: rational(0)} : undefined);
    const playable = layers[0]!;
    const dspGraphs = recordsById(layers.map((layer) => [layer.graph.id, layer.graph] as const), "DSP graph");
    const instruments = recordsById(layers.map((layer) => [layer.instrument.id, layer.instrument] as const), "instrument");
    const patterns = recordsById(layers.map((layer) => [layer.pattern.id, layer.pattern] as const), "pattern");
    // The musical extent is the longest layer's end, compared exactly rather
    // than through a float, since pattern onsets are rationals.
    const durationBeats = layers.map((layer) => layer.duration).reduce((longest, next) =>
      BigInt(longest.numerator) * BigInt(next.denominator) >= BigInt(next.numerator) * BigInt(longest.denominator) ? longest : next);
    // The render runs past the last NoteOff by the longest release, so a
    // sustained voice's tail is not chopped off at the musical extent.
    const tailSeconds = Math.max(...layers.map((layer) => layer.tailSeconds));
    const ir: ProjectIR = Object.freeze({
      schemaVersion: SCHEMA_VERSION,
      engineProfile: Object.freeze({ engineVersion: "0.1.0", compilerVersion: COMPILER_VERSION, canonicalizerVersion: CANONICALIZER_VERSION, defaultRegistryVersion: DEFAULT_REGISTRY_VERSION, sampleFormat: "f32", defaultBlockSize: 512, nativeChannelLayout: "stereo", resamplerVersion: "kaiser-sinc-radius64-beta12-v1", dspPrimitiveVersions: Object.freeze({ oscillator: "2", noise: "1", impulse: "1", gain: "1", mix: "1", pan: "1", svf12: "1", eq: "2", compressor: "3", limiter: "1", delay: "1", delayEffect: "3", reverb: "2", distortion: "3", convolve: "1", saturate: "4", clip: "3", samplePlayer: "3", materializationPlayer: "4", clipAdaptation: "1", sectionTransition: "2", voiceEnvelope: "2", voiceGate: "5" }), controlVersions: Object.freeze({ tree: "5", evaluator: "5" }) }),
      assets: Object.freeze({}), materializations: Object.freeze({}), dspGraphs, instruments, patterns, clips: Object.freeze({}), sections: Object.freeze({}), arrangements: Object.freeze({ "standalone-arrangement": Object.freeze({ id: "standalone-arrangement", items: Object.freeze([]) }) }), effects: Object.freeze({}), buses: Object.freeze({ main: Object.freeze({ id: "main", inputs: Object.freeze([Object.freeze({ kind: "playable" as const, patterns: Object.freeze(layers.map((layer) => layer.pattern.id)) })]), chain: Object.freeze([]), gainDb: 0, pan: 0, duck: null, width: null }) }), masters: Object.freeze({ master: Object.freeze({ id: "master", input: "main", chain: Object.freeze([]), ceilingDbtp: project.ceiling?.value ?? null }) }), tempoMap: Object.freeze({ points: project.tempoMap.points }), meterMap: Object.freeze({ points: project.meterMap.points }), roots: Object.freeze({ arrangement: "standalone-arrangement" as const, master: "master" as const }), aliases: mergedAliases(layers),
      standalone: Object.freeze({ sourceKind: "playable" as const, durationSeconds: null, playable: Object.freeze({ sources: Object.freeze(layers.map((layer) => Object.freeze({ pattern: layer.pattern.id, instrument: layer.instrument.id, gainDb: layer.gainDb, durationBeats: layer.duration }))), durationBeats, tailSeconds }) }),
    });
    return ir;
  }
  const source: Signal | Buffer | Materialization = project.source as Signal | Buffer | Materialization;
  const sourceSignal = source instanceof Materialization && materializationKind(source) === "signal"
    ? materializationSource(source) as Signal
    : source;
  const requiredAssets = new Set<string>();
  if (source instanceof Buffer) requiredAssets.add(source.logicalName);
  else if (sourceSignal instanceof Signal) graphAssetNames(sourceSignal).forEach((name) => requiredAssets.add(name));
  const assets: Record<string, AssetIR> = {};
  for (const name of [...requiredAssets].sort()) {
    const entry = lockfile?.samples[name];
    if (!entry) throw new AudioCodeError("MISSING_SAMPLE", `sample is not present in manifest.lock: ${name}`, { logicalName: name });
    assets[name] = entry;
  }
  const materializationId = source instanceof Materialization
    ? `materialization-${source.structuralHash.slice(7, 31)}`
    : undefined;
  const materializationType = source instanceof Materialization
    ? materializationKind(source)
    : undefined;
  const materializedInstrument = source instanceof Materialization && materializationType === "instrument"
    ? compiledInstrument(materializationSource(source) as Instrument, context)
    : undefined;
  const childGraph = source instanceof Materialization
    ? materializationType === "signal"
      ? Object.freeze({ ...lowerGraph(materializationSource(source) as Signal, "project", assets, project), id: `${materializationId}-graph` })
      : materializedInstrument!.graph
    : undefined;
  const graph = source instanceof Signal
    ? lowerGraph(source, "project", assets, project)
    : source instanceof Buffer
      ? bufferGraph(source, assets[source.logicalName]!)
      : materializationGraph(source, materializationId!);
  const root = graph.root;
  const ir: ProjectIR = Object.freeze({
    schemaVersion: SCHEMA_VERSION,
    engineProfile: Object.freeze({
      engineVersion: "0.1.0",
      compilerVersion: COMPILER_VERSION,
      canonicalizerVersion: CANONICALIZER_VERSION,
      defaultRegistryVersion: DEFAULT_REGISTRY_VERSION,
      sampleFormat: "f32",
      defaultBlockSize: 512,
      nativeChannelLayout: "stereo",
      resamplerVersion: "kaiser-sinc-radius64-beta12-v1",
      dspPrimitiveVersions: Object.freeze({ oscillator: "2", noise: "1", gain: "1", mix: "1", pan: "1", svf12: "1", eq: "2", compressor: "3", limiter: "1", delay: "1", delayEffect: "3", reverb: "2", distortion: "3", convolve: "1", saturate: "4", clip: "3", samplePlayer: "3", materializationPlayer: "4", clipAdaptation: "1", sectionTransition: "2" }),
      controlVersions: Object.freeze({ tree: "5", evaluator: "5" }),
    }),
    assets: Object.freeze(assets),
    materializations: source instanceof Materialization ? Object.freeze({
      [materializationId!]: Object.freeze({
        id: materializationId!,
        kind: materializationType!,
        graph: childGraph!.id,
        root: childGraph!.root,
        instrument: materializedInstrument?.id ?? null,
        noteHz: materializationNoteHz(source),
        velocity: materializationVelocity(source)?.value ?? null,
        parameters: materializationType === "instrument"
          ? Object.freeze({
            kind: "parameter-binding-v1" as const,
            values: Object.freeze({ ...materializationParameters(source) }),
          })
          : null,
        durationMs: source.duration.value,
        tailMs: source.tail?.value ?? 0,
        seed: materializationSeed(source),
        structuralHash: source.structuralHash,
      }),
    }) : Object.freeze({}),
    dspGraphs: Object.freeze({ main: graph, ...(childGraph ? { [childGraph.id]: childGraph } : {}) }),
    instruments: materializedInstrument
      ? Object.freeze({ [materializedInstrument.id]: materializedInstrument.ir })
      : Object.freeze({}),
    patterns: Object.freeze({}),
    clips: Object.freeze({}),
    sections: Object.freeze({}),
    arrangements: Object.freeze({ "standalone-arrangement": Object.freeze({ id: "standalone-arrangement", items: Object.freeze([]) }) }),
    effects: Object.freeze({}),
    buses: Object.freeze({ main: Object.freeze({ id: "main", inputs: Object.freeze([Object.freeze({ kind: "graph" as const, graph: "main", root })]), chain: Object.freeze([]), gainDb: 0, pan: 0, duck: null, width: null }) }),
    masters: Object.freeze({ master: Object.freeze({ id: "master", input: "main", chain: Object.freeze([]), ceilingDbtp: project.ceiling?.value ?? null }) }),
    tempoMap: Object.freeze({ points: project.tempoMap.points }),
    meterMap: Object.freeze({ points: project.meterMap.points }),
    roots: Object.freeze({ arrangement: "standalone-arrangement" as const, master: "master" as const }),
    aliases: graph.aliases,
    standalone: Object.freeze(source instanceof Materialization ? {
      sourceKind: "materialization" as const,
      durationSeconds: (source.duration.value + (source.tail?.value ?? 0)) / 1000,
      materialization: materializationId!,
    } : {
      sourceKind: source instanceof Signal ? "signal" as const : "buffer" as const,
      durationSeconds: seconds(project.duration),
    }),
  });
  return ir;
}

export function migrateIr(input: unknown): ProjectIR {
  if (input === null || typeof input !== "object") throw new AudioCodeError("INVALID_IR", "IR must be an object");
  const object = structuredClone(input) as Record<string, unknown>;
  const record = (value: unknown, label: string): Record<string, unknown> => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new AudioCodeError("INVALID_IR", `${label} must be a record`);
    }
    return value as Record<string, unknown>;
  };
  // Older asset identities omitted PCM geometry. Updating version tags cannot
  // rebuild all dependent graph/materialization hashes; require SDK source.
  const originalProfile = record(object.engineProfile, "engineProfile");
  if (originalProfile.compilerVersion !== COMPILER_VERSION
    && Object.keys(record(object.assets ?? {}, "assets")).length > 0) {
    throw new AudioCodeError("ENGINE_PROFILE_MISMATCH", `asset identity requires compiler ${COMPILER_VERSION}; rebuild the SDK source`);
  }
  const originalPrimitives = record(originalProfile.dspPrimitiveVersions, "dspPrimitiveVersions");
  if (object.schemaVersion !== SCHEMA_VERSION || !["3", "4", "5"].includes(String(originalPrimitives.voiceGate))) {
    for (const graph of Object.values(record(object.dspGraphs ?? {}, "dspGraphs"))) {
      for (const node of Object.values(record(record(graph, "graph").nodes, "nodes"))) {
        const item = record(node, "node"), parameters = record(item.parameters, "parameters");
        if (!["2.27", SCHEMA_VERSION].includes(String(object.schemaVersion)) && item.type === "voice-gate" && Object.hasOwn(parameters, "glide")) {
          throw new AudioCodeError("UNSUPPORTED_SCHEMA_VERSION", "voice glide requires schema 2.27");
        }
        if (!["3", "4", "5"].includes(String(originalPrimitives.voiceGate)) && item.type === "voice-gate" && Object.hasOwn(parameters, "ampEnvelope")) {
          throw new AudioCodeError("ENGINE_PROFILE_MISMATCH", "synth amplitude curves changed under voiceGate 3; rebuild the SDK source");
        }
      }
    }
  }
  if (["2", "3"].includes(String(originalPrimitives.voiceGate))) {
    // Retagging an older choke would change its audible release duration.
    if (Object.values(record(object.instruments ?? {}, "instruments")).some(value =>
      Object.hasOwn(record(value, "instrument"), "chokeGroup"))) {
      throw new AudioCodeError("ENGINE_PROFILE_MISMATCH", "synth choke precision changed under voiceGate 4; rebuild the SDK source");
    }
    originalPrimitives.voiceGate = "5";
  }
  if (object.schemaVersion !== SCHEMA_VERSION || originalPrimitives.sectionTransition === "1") {
    const sections = Object.values(record(object.sections ?? {}, "sections"));
    const items = Object.values(record(object.arrangements ?? {}, "arrangements")).flatMap(value => {
      const items = record(value, "arrangement").items;
      if (!Array.isArray(items)) throw new AudioCodeError("INVALID_IR", "arrangement items must be an array");
      return items;
    });
    if ([...sections, ...items].some(value => {
      const item = record(value, "section or item");
      return Object.hasOwn(item, "transitionIn") || Object.hasOwn(item, "transitionOut");
    })) {
      if (object.schemaVersion === SCHEMA_VERSION) throw new AudioCodeError("ENGINE_PROFILE_MISMATCH", "section cut latency changed under sectionTransition 2; rebuild the SDK source");
      throw new AudioCodeError("UNSUPPORTED_SCHEMA_VERSION", "section transitions require schema 2.28");
    }
    originalPrimitives.sectionTransition = "2";
  }
  if (originalPrimitives.voiceGate === "4") originalPrimitives.voiceGate = "5";
  // Defaults are already explicit in compiled IR; promoting this registry tag
  // preserves its authored graph. New SDK source receives the new archetype.
  if (originalProfile.defaultRegistryVersion === "1" || originalProfile.defaultRegistryVersion === "2") originalProfile.defaultRegistryVersion = DEFAULT_REGISTRY_VERSION;
  if (object.schemaVersion === SCHEMA_VERSION) return object as unknown as ProjectIR;
  if (object.schemaVersion === "2.27") {
    if (originalProfile.compilerVersion === "0.1.5") originalProfile.compilerVersion = COMPILER_VERSION;
    object.schemaVersion = SCHEMA_VERSION;
    return object as unknown as ProjectIR;
  }
  if (object.schemaVersion === "2.26") {
    if (originalProfile.compilerVersion === "0.1.4") originalProfile.compilerVersion = COMPILER_VERSION;
    object.schemaVersion = SCHEMA_VERSION;
    return object as unknown as ProjectIR;
  }
  if (object.schemaVersion === "2.25") {
    const clips = object.clips as Record<string, unknown> | undefined;
    if (clips && Object.values(clips).some(value => value !== null && typeof value === "object" && Object.hasOwn(value,"adaptation")))
      throw new AudioCodeError("UNSUPPORTED_SCHEMA_VERSION", "clip adaptation requires schema 2.26");
    const profile = record(object.engineProfile, "engineProfile");
    if (profile.compilerVersion === "0.1.2") profile.compilerVersion = COMPILER_VERSION;
    record(profile.dspPrimitiveVersions, "dspPrimitiveVersions").clipAdaptation = "1";
    object.schemaVersion = SCHEMA_VERSION;
    return object as unknown as ProjectIR;
  }

  const finishClockMigration = (): ProjectIR => {
    const profile = record(object.engineProfile, "engineProfile");
    const versions = record(profile.dspPrimitiveVersions, "dspPrimitiveVersions");
    const controls = record(profile.controlVersions, "controlVersions");
    if (controls.tree !== "4" || controls.evaluator !== "4" || versions.delayEffect !== "2" || versions.materializationPlayer !== "3")
      throw new AudioCodeError("ENGINE_PROFILE_MISMATCH", "pre-clock IR requires its declared control, delay and materialization profiles");
    const tempo = record(object.tempoMap, "tempoMap").points;
    const meter = record(object.meterMap, "meterMap").points;
    if (!Array.isArray(tempo) || tempo.length !== 1 || !Array.isArray(meter) || meter.length !== 1
      || record(meter[0], "meter point").numerator !== 4 || record(meter[0], "meter point").denominator !== 4)
      throw new AudioCodeError("UNSUPPORTED_SCHEMA_VERSION", "authored musical clocks require schema 2.25; rebuild the SDK source");
    const visit = (value: unknown): void => {
      if (value === null || typeof value !== "object") return;
      if (Array.isArray(value)) {value.forEach(visit); return;}
      const item = value as Record<string, unknown>;
      if (Object.hasOwn(item, "clock")) throw new AudioCodeError("UNSUPPORTED_SCHEMA_VERSION", "bound musical clocks require schema 2.25");
      Object.values(item).forEach(visit);
    };
    visit(object);
    if (profile.compilerVersion === "0.1.1") profile.compilerVersion = COMPILER_VERSION;
    Object.assign(versions, {delayEffect:"3",materializationPlayer:"4",clipAdaptation:"1"});
    Object.assign(controls, {tree:"5",evaluator:"5"});
    object.schemaVersion = SCHEMA_VERSION;
    return object as unknown as ProjectIR;
  };
  const finishEffectControlMigration = (): ProjectIR => {
    const profile = record(object.engineProfile, "engineProfile");
    const versions = record(profile.dspPrimitiveVersions, "dspPrimitiveVersions");
    for (const [name, version] of Object.entries({eq:"1", compressor:"2", delayEffect:"1", reverb:"1"})) {
      if (versions[name] !== version) throw new AudioCodeError("ENGINE_PROFILE_MISMATCH", `schema 2.23 requires ${name} ${version}`);
    }
    if (versions.distortion !== "1" && versions.distortion !== "2") throw new AudioCodeError("ENGINE_PROFILE_MISMATCH", "schema 2.23 has an incompatible distortion profile");
    const visit = (value: unknown): void => {
      if (value === null || typeof value !== "object") return;
      if (Array.isArray(value)) {value.forEach(visit); return;}
      const item = value as Record<string, unknown>;
      if (item.kind === "control-v1") throw new AudioCodeError("UNSUPPORTED_SCHEMA_VERSION", "effect controls require schema 2.24");
      Object.values(item).forEach(visit);
    };
    visit(record(object.effects, "effects"));
    Object.assign(versions, {eq:"2", compressor:"3", delayEffect:"2", reverb:"2", distortion:versions.distortion === "2" ? "3" : "1"});
    return finishClockMigration();
  };
  const finishRouteControlMigration = (): ProjectIR => {
    const profile = record(object.engineProfile, "engineProfile");
    const controls = record(profile.controlVersions, "controlVersions");
    if (controls.tree !== "3" || controls.evaluator !== "3")
      throw new AudioCodeError("ENGINE_PROFILE_MISMATCH", "schema 2.22 requires control tree/evaluator 3");
    const visit = (value: unknown): void => {
      if (value === null || typeof value !== "object") return;
      if (Array.isArray(value)) { value.forEach(visit); return; }
      const item = value as Record<string, unknown>;
      if (item.type === "pattern-curve" || item.type === "pattern")
        throw new AudioCodeError("UNSUPPORTED_SCHEMA_VERSION", "pattern controls require schema 2.23");
      if (item.type === "curve" && record(item.parameters, "curve parameters").interpolation === "step")
        throw new AudioCodeError("UNSUPPORTED_SCHEMA_VERSION", "legacy step curves require the pinned PR-6 renderer; control evaluator 4 changes breakpoint ownership");
      Object.values(item).forEach(visit);
    };
    visit(object.dspGraphs);
    for (const raw of Object.values(record(object.buses, "buses"))) {
      const bus = record(raw, "bus");
      if (typeof bus.gainDb !== "number" || typeof bus.pan !== "number"
        || (bus.width !== null && typeof record(bus.width, "width").amount !== "number"))
        throw new AudioCodeError("UNSUPPORTED_SCHEMA_VERSION", "bus controls require schema 2.23");
      if (!Array.isArray(bus.inputs)) throw new AudioCodeError("INVALID_IR", "bus inputs must be an array");
      for (const rawInput of bus.inputs) {
        const input = record(rawInput, "bus input");
        if (input.kind === "send" && typeof input.levelDb !== "number")
          throw new AudioCodeError("UNSUPPORTED_SCHEMA_VERSION", "send controls require schema 2.23");
      }
    }
    profile.controlVersions = {tree:"4",evaluator:"4"};
    object.schemaVersion = "2.23";
    return finishEffectControlMigration();
  };
  const finishSampleLoopMigration = (): ProjectIR => {
    const graphs = record(object.dspGraphs, "dspGraphs");
    for (const value of Object.values(graphs)) {
      const graph = record(value, "graph"), nodes = record(graph.nodes, "graph nodes");
      for (const value of Object.values(nodes)) {
        const node = record(value, "node");
        if (node.type !== "voice-sample-player") continue;
        const parameters = record(node.parameters, "sample parameters");
        if (Object.hasOwn(parameters,"region") || Object.hasOwn(parameters,"loop"))
          throw new AudioCodeError("UNSUPPORTED_SCHEMA_VERSION", "sample regions and loops require schema 2.22");
        const required = ["sources","addressing","entryNames","rootNote","mode","interpolation"];
        if (Object.keys(parameters).length !== required.length || required.some(key => !Object.hasOwn(parameters,key)))
          throw new AudioCodeError("INVALID_IR", "legacy sample parameters must preserve the complete six-field shape");
        if (typeof graph.root !== "string") throw new AudioCodeError("INVALID_IR", "sample graph root must be a string");
        const gate = record(record(nodes[graph.root],"sample gate").parameters,"sample gate parameters");
        if (Object.hasOwn(gate,"ampEnvelope"))
          throw new AudioCodeError("UNSUPPORTED_SCHEMA_VERSION", "sample amplitude envelopes require schema 2.22");
      }
    }
    const profile = record(object.engineProfile, "engineProfile");
    const primitives = record(profile.dspPrimitiveVersions, "DSP primitive versions");
    if (primitives.samplePlayer !== "2") throw new AudioCodeError("ENGINE_PROFILE_MISMATCH", "schema 2.21 sample player profile must be 2");
    profile.dspPrimitiveVersions = {...primitives,samplePlayer:"3"};
    object.schemaVersion = "2.22";
    return finishRouteControlMigration();
  };
  const finishSampleInstrumentMigration = (): ProjectIR => {
    const graphs = record(object.dspGraphs, "dspGraphs");
    for (const value of Object.values(graphs)) {
      const graph = record(value, "graph");
      for (const value of Object.values(record(graph.nodes, "graph nodes"))) {
        if (record(value, "node").type === "voice-sample-player") {
          throw new AudioCodeError("UNSUPPORTED_SCHEMA_VERSION", "sample instruments require schema 2.21");
        }
      }
    }
    for (const value of Object.values(record(object.patterns ?? {}, "patterns"))) {
      const events = record(value, "pattern").events;
      if (!Array.isArray(events)) throw new AudioCodeError("INVALID_IR", "pattern events must be an array");
      for (const value of events) {
        if (Object.hasOwn(record(value, "event"), "sampleIndex")) {
          throw new AudioCodeError("UNSUPPORTED_SCHEMA_VERSION", "sample selection requires schema 2.21");
        }
      }
    }
    const profile = record(object.engineProfile, "engineProfile");
    const primitives = record(profile.dspPrimitiveVersions, "DSP primitive versions");
    if (primitives.samplePlayer !== "1") throw new AudioCodeError("ENGINE_PROFILE_MISMATCH", "legacy sample player profile must be 1");
    profile.dspPrimitiveVersions = { ...primitives, samplePlayer: "2" };
    object.schemaVersion = "2.21";
    return finishSampleLoopMigration();
  };
  const finishMaterializationClipMigration = (): ProjectIR => {
    const profile = record(object.engineProfile, "engineProfile");
    profile.dspPrimitiveVersions = {
      ...(profile.dspPrimitiveVersions as Record<string, string>),
      clip: "2",
    };
    const clips = (object.clips ?? {}) as Record<string, Record<string, unknown>>;
    for (const clip of Object.values(clips)) {
      clip.sourceKind = "buffer";
      clip.materialization = null;
    }
    object.schemaVersion = "2.20";
    return finishSampleInstrumentMigration();
  };
  const finishParameterizedMaterializationMigration = (): ProjectIR => {
    const profile = record(object.engineProfile, "engineProfile");
    profile.dspPrimitiveVersions = {
      ...(profile.dspPrimitiveVersions as Record<string, string>),
      materializationPlayer: "3",
    };
    const records = (object.materializations ?? {}) as Record<string, Record<string, unknown>>;
    for (const record of Object.values(records)) {
      record.parameters = record.kind === "instrument"
        ? { kind: "parameter-binding-v1", values: {} }
        : null;
    }
    object.schemaVersion = "2.19";
    return finishMaterializationClipMigration();
  };
  const finishInstrumentMaterializationMigration = (): ProjectIR => {
    const profile = record(object.engineProfile, "engineProfile");
    profile.dspPrimitiveVersions = {
      ...(profile.dspPrimitiveVersions as Record<string, string>),
      materializationPlayer: "2",
    };
    const records = (object.materializations ?? {}) as Record<string, Record<string, unknown>>;
    for (const record of Object.values(records)) {
      record.kind = "signal";
      record.instrument = null;
      record.noteHz = null;
      record.velocity = null;
    }
    object.schemaVersion = "2.18";
    return finishParameterizedMaterializationMigration();
  };
  const finishMaterializationMigration = (): ProjectIR => {
    const profile = record(object.engineProfile, "engineProfile");
    profile.dspPrimitiveVersions = {
      ...(profile.dspPrimitiveVersions as Record<string, string>),
      materializationPlayer: "1",
    };
    object.materializations = {};
    object.schemaVersion = "2.17";
    return finishInstrumentMaterializationMigration();
  };
  const finishConvolutionMigration = (): ProjectIR => {
    const profile = record(object.engineProfile, "engineProfile");
    profile.dspPrimitiveVersions = {
      ...(profile.dspPrimitiveVersions as Record<string, string>),
      convolve: "1",
    };
    object.schemaVersion = "2.16";
    return finishMaterializationMigration();
  };
  const finishDistortionMigration = (): ProjectIR => {
    const graphs = Object.values((object.dspGraphs ?? {}) as Record<string, {
      nodes?: Record<string, { type?: string; parameters?: { kind?: string } }>;
    }>);
    if (graphs.some((graph) => Object.values(graph.nodes ?? {}).some((node) =>
      node.type === "saturate" && node.parameters?.kind !== "soft"))) {
      throw new AudioCodeError(
        "UNSUPPORTED_SCHEMA_VERSION",
        "a pre-2.15 document containing named non-soft saturation cannot migrate automatically: primitive version 3 makes that kind audible",
      );
    }
    const profile = record(object.engineProfile, "engineProfile");
    profile.dspPrimitiveVersions = {
      ...(profile.dspPrimitiveVersions as Record<string, string>),
      // Schema migration preserves the historical audio profile.
      // Primitive-2 fidelity requires an explicit current-SDK rebuild.
      distortion: "1",
      saturate: "3",
    };
    object.schemaVersion = "2.15";
    return finishConvolutionMigration();
  };
  const finishReverbMigration = (): ProjectIR => {
    const profile = record(object.engineProfile, "engineProfile");
    profile.dspPrimitiveVersions = {
      ...(profile.dspPrimitiveVersions as Record<string, string>),
      reverb: "1",
    };
    object.schemaVersion = "2.14";
    return finishDistortionMigration();
  };
  const finishDelayEffectMigration = (): ProjectIR => {
    const profile = record(object.engineProfile, "engineProfile");
    profile.dspPrimitiveVersions = {
      ...(profile.dspPrimitiveVersions as Record<string, string>),
      delayEffect: "1",
    };
    object.schemaVersion = "2.13";
    return finishReverbMigration();
  };
  const finishLimiterMigration = (): ProjectIR => {
    const profile = record(object.engineProfile, "engineProfile");
    profile.dspPrimitiveVersions = {
      ...(profile.dspPrimitiveVersions as Record<string, string>),
      limiter: "1",
    };
    object.schemaVersion = "2.12";
    return finishDelayEffectMigration();
  };
  const finishLatencyMigration = (): ProjectIR => {
    const profile = record(object.engineProfile, "engineProfile");
    profile.dspPrimitiveVersions = {
      ...(profile.dspPrimitiveVersions as Record<string, string>),
      compressor: "2",
    };
    object.schemaVersion = "2.11";
    return finishLimiterMigration();
  };
  const finishWidthMigration = (): ProjectIR => {
    for (const bus of Object.values((object.buses ?? {}) as Record<string, Record<string, unknown>>)) {
      bus.width = null;
    }
    object.schemaVersion = "2.10";
    return finishLatencyMigration();
  };
  const finishGhostMigration = (): ProjectIR => {
    for (const bus of Object.values((object.buses ?? {}) as Record<string, Record<string, unknown>>)) {
      const duck = bus.duck as Record<string, unknown> | null | undefined;
      if (duck && typeof duck.source === "string") {
        duck.source = { kind: "bus", bus: duck.source };
      }
    }
    object.schemaVersion = "2.9";
    return finishWidthMigration();
  };
  const finishDuckMigration = (): ProjectIR => {
    for (const bus of Object.values((object.buses ?? {}) as Record<string, Record<string, unknown>>)) {
      bus.duck = null;
    }
    object.schemaVersion = "2.8";
    return finishGhostMigration();
  };
  const finishSendMigration = (): ProjectIR => {
    object.schemaVersion = "2.7";
    return finishDuckMigration();
  };
  const finishCompressorMigration = (): ProjectIR => {
    const profile = record(object.engineProfile, "engineProfile");
    profile.dspPrimitiveVersions = {
      ...(profile.dspPrimitiveVersions as Record<string, string>),
      compressor: "1",
    };
    object.schemaVersion = "2.6";
    return finishSendMigration();
  };
  const finishEffectMigration = (): ProjectIR => {
    object.effects = {};
    for (const bus of Object.values((object.buses ?? {}) as Record<string, Record<string, unknown>>)) {
      bus.chain = [];
    }
    for (const master of Object.values((object.masters ?? {}) as Record<string, Record<string, unknown>>)) {
      master.chain = [];
    }
    const profile = record(object.engineProfile, "engineProfile");
    profile.dspPrimitiveVersions = {
      ...(profile.dspPrimitiveVersions as Record<string, string>),
      eq: "1",
    };
    object.schemaVersion = "2.5";
    return finishCompressorMigration();
  };
  const finishRoutingMigration = (): ProjectIR => {
    const standalone = (object.standalone ?? {}) as Record<string, unknown>;
    const roots = (object.roots ?? {}) as Record<string, unknown>;
    const buses = (object.buses ?? {}) as Record<string, Record<string, unknown>>;
    for (const bus of Object.values(buses)) {
      if (!Array.isArray(bus.inputs)) {
        const input = standalone.sourceKind === "arrangement"
          ? { kind: "arrangement", arrangement: roots.arrangement }
          : standalone.sourceKind === "playable"
            ? { kind: "playable", patterns: (((standalone.playable as Record<string, unknown> | undefined)?.sources ?? []) as { pattern?: string }[]).map((source) => source.pattern) }
            : { kind: "graph", graph: bus.graph, root: bus.root };
        delete bus.graph;
        delete bus.root;
        bus.inputs = [input];
        bus.gainDb = 0;
        bus.pan = 0;
      }
    }
    const masters = (object.masters ?? {}) as Record<string, Record<string, unknown>>;
    for (const master of Object.values(masters)) {
      if (!("ceilingDbtp" in master)) master.ceilingDbtp = standalone.ceilingDbtp ?? null;
    }
    delete standalone.ceilingDbtp;
    object.schemaVersion = "2.4";
    return finishEffectMigration();
  };
  // 2.21 adds instrument sample sources and optional per-event sample selection.
  if (object.schemaVersion === "2.24") return finishClockMigration();
  if (object.schemaVersion === "2.23") return finishEffectControlMigration();
  if (object.schemaVersion === "2.22") return finishRouteControlMigration();
  if (object.schemaVersion === "2.21") return finishSampleLoopMigration();
  if (object.schemaVersion === "2.20") return finishSampleInstrumentMigration();
  // 2.20 adds an exact clip source discriminator/link and advances the clip
  // profile. Existing 2.19 clips are all locked Buffers.
  if (object.schemaVersion === "2.19") return finishMaterializationClipMigration();
  // 2.19 adds exact materialized instrument parameter bindings and advances
  // the player profile. Existing 2.18 instrument records use declared defaults.
  if (object.schemaVersion === "2.18") return finishParameterizedMaterializationMigration();
  // 2.18 distinguishes signal and instrument templates and advances the
  // materialization player profile. Existing 2.17 records are all signals.
  if (object.schemaVersion === "2.17") return finishInstrumentMaterializationMigration();
  // 2.16 adds the convolution primitive profile. A 2.15 document contains no
  // convolution nodes, so existing graph data and PCM remain exact.
  if (object.schemaVersion === "2.16") return finishMaterializationMigration();
  if (object.schemaVersion === "2.15") return finishConvolutionMigration();
  // 2.15 adds the distortion effect/profile and makes all accepted graph
  // saturation kinds audible under primitive version 3. Existing soft-kind
  // PCM remains exact.
  if (object.schemaVersion === "2.14") return finishDistortionMigration();
  // 2.14 adds the reverb effect/profile. A 2.13 document has no reverb records,
  // so existing processor data and PCM remain exact.
  if (object.schemaVersion === "2.13") return finishReverbMigration();
  // 2.13 adds the delay effect/profile. A 2.12 document has no delay effect
  // records, so existing processor data and PCM remain exact.
  if (object.schemaVersion === "2.12") return finishDelayEffectMigration();
  // 2.12 adds the limiter effect/profile. A 2.11 document has no limiter
  // records, so existing processor data and PCM remain exact.
  if (object.schemaVersion === "2.11") return finishLimiterMigration();
  // 2.11 activates nonzero compressor lookahead and latency compensation by
  // moving only the compressor primitive profile. Existing zero-lookahead
  // records preserve their PCM.
  if (object.schemaVersion === "2.10") return finishLatencyMigration();
  // 2.10 adds one nullable static width transform to every bus. Explicit null
  // is the exact identity for every 2.9 document.
  if (object.schemaVersion === "2.9") return finishWidthMigration();
  // 2.9 tags the duck source so bus, placed-pattern, and ghost-pattern
  // coordinates cannot be confused. Every 2.8 duck source names a bus.
  if (object.schemaVersion === "2.8") return finishGhostMigration();
  // 2.8 adds one nullable duck processor/dependency record to each bus. A 2.7
  // document has no ducking, so explicit nulls preserve its rendered PCM.
  if (object.schemaVersion === "2.7") return finishDuckMigration();
  // 2.7 adds the send input variant. A 2.6 document contains no send inputs,
  // so its processor data and PCM remain exact while only identity moves.
  if (object.schemaVersion === "2.6") return finishSendMigration();
  // 2.6 adds compressor records to the existing effect union. A 2.5 document
  // already contains only EQ records, so its processor data and PCM are exact.
  if (object.schemaVersion === "2.5") return finishCompressorMigration();
  // 2.5 adds the first authored effect table and ordered bus/master chains.
  // Empty chains are the exact identity, so a 2.4 document migrates without
  // moving native PCM or encoded WAV bytes.
  if (object.schemaVersion === "2.4") return finishEffectMigration();
  // 2.4 adds bus-to-bus and timeline-tap input kinds. A 2.3 document already
  // uses the compatible one-bus subset, so only the schema identity moves.
  if (object.schemaVersion === "2.3") {
    object.schemaVersion = "2.4";
    return finishEffectMigration();
  }
  // 2.3 replaces the generated bus's representative graph/root pointer with
  // explicit source coverage, unity fader/pan, and a master-owned ceiling.
  // Those defaults reproduce every 2.2 render exactly.
  if (object.schemaVersion === "2.2") return finishRoutingMigration();
  // 2.2 activates the previously empty arrangement/section records and adds
  // arrangement duration metadata. A 2.1 standalone project has none of
  // those records, so relabeling it is semantics-preserving.
  if (object.schemaVersion === "2.1") {
    return finishRoutingMigration();
  }
  const addEmptyVariants = (): void => {
    for (const instrument of Object.values((object.instruments ?? {}) as Record<string, Record<string, unknown>>)) {
      instrument.variants = [];
    }
  };
  // 2.1 adds named parameter presets. A 2.0 instrument has no presets, so an
  // empty declaration is an exact migration and leaves its rendered PCM alone.
  if (object.schemaVersion === "2.0") {
    addEmptyVariants();
    return finishRoutingMigration();
  }
  // 1.4 was the unreleased spelling of this exact boundary. It had already
  // adopted the new voice templates, saturation curve, hashes, and profiles,
  // so promoting the version label is semantics-preserving.
  if (object.schemaVersion === "1.4") {
    addEmptyVariants();
    return finishRoutingMigration();
  }
  if (["1.0", "1.1", "1.2", "1.3"].includes(String(object.schemaVersion))) {
    // 2.0 reshaped the voice template itself: a percussion decay, a saturation
    // amount, and an oscillator pitch envelope are modulated parameters now,
    // and every node carrying one has a different structural hash. A generic
    // migration cannot infer and rebuild those newly dynamic voice templates
    // without changing their declared semantics, so instrument documents stop
    // at the major boundary. A document without one migrates by profile alone.
    if (Object.keys((object.instruments ?? {}) as Record<string, unknown>).length > 0) {
      throw new AudioCodeError("UNSUPPORTED_SCHEMA_VERSION", "a 1.x document declaring instruments cannot migrate to schema 2.1: the schema 2 voice template shapes and their structural hashes changed");
    }
    // The `saturate` primitive moved to version 2 in the same change: at a
    // drive of zero its curve is the identity now, where it used to boost by
    // `1/tanh(1)`. That is a fix a bindable drive requires, but it is still a
    // changed sound, so a document that actually contains one is refused
    // rather than migrated into a different render than it was written for.
    const graphs = Object.values((object.dspGraphs ?? {}) as Record<string, { nodes?: Record<string, { type?: string }> }>);
    if (graphs.some((graph) => Object.values(graph.nodes ?? {}).some((node) => node.type === "saturate"))) {
      throw new AudioCodeError("UNSUPPORTED_SCHEMA_VERSION", "a 1.x document containing a saturate node cannot migrate to schema 2.0: the soft-saturation curve changed");
    }
    const engineProfile = object.engineProfile as Record<string, unknown>;
    engineProfile.canonicalizerVersion = CANONICALIZER_VERSION;
    engineProfile.defaultRegistryVersion = DEFAULT_REGISTRY_VERSION;
    engineProfile.controlVersions = { tree: "3", evaluator: "3" };
    engineProfile.dspPrimitiveVersions = { ...(engineProfile.dspPrimitiveVersions as Record<string, string>), saturate: "2" };
    return finishRoutingMigration();
  }
  const version = String(object.schemaVersion ?? "missing");
  throw new AudioCodeError("UNSUPPORTED_SCHEMA_VERSION", `unsupported IR schema version: ${version}`);
}

export function defaultTempo(): Bpm { return bpm(120); }
