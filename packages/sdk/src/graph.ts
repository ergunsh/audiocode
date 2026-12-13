import type { AssetIR } from "./ir.js";
import type { PatternControlContext } from "./pattern-control.js";
import { semanticHash } from "./canonical.js";
import { Buffer, assetObjectHash } from "./assets.js";
import type { Instrument } from "./instruments.js";
import type { Pitch } from "./notes.js";
import type { Bipolar, Cents, DbFS, DbGain, Hz, Ms, Norm, Octaves, QFactor, Semitones } from "./units.js";
import { AudioCodeError, bipolar, dbfs, hz, ms, norm, q } from "./units.js";
import { Control, PitchControl, assertVoiceConstant, env, control, rel, lfo, consumesControlSeed, lowerModulated, type ControlScope, type Mod } from "./controls.js";

export { Control, SeededControl, PitchControl, env, control, rel, lfo, rand } from "./controls.js";
export type { CanonicalControl, ControlScope, Mod, ModulatedParameter } from "./controls.js";

export type Waveform = "sine" | "saw" | "square" | "triangle";
export type NoiseKind = "white" | "pink" | "brown" | "blue";
export type FrequencyValue = Mod<Hz>;
export interface ConvolveOptions { readonly mix?: Norm }

type GraphSpec = Readonly<{
  type: string;
  parameters: Readonly<Record<string, unknown>>;
  inputs: readonly Signal[];
  explicitId?: string;
  seeded?: boolean;
  randomStreamId?: string;
}>;

const ID_PATTERN = /^[A-Za-z][A-Za-z0-9._-]{0,127}$/;

function validateId(name: string): void {
  if (!ID_PATTERN.test(name)) throw new AudioCodeError("INVALID_ID", `invalid public ID: ${name}`);
}

export class Signal {
  readonly _spec: GraphSpec;
  constructor(spec: GraphSpec) { this._spec = Object.freeze({ ...spec, parameters: Object.freeze({ ...spec.parameters }), inputs: Object.freeze([...spec.inputs]) }); Object.freeze(this); }
  get explicitId(): string | undefined { return this._spec.explicitId; }
  id(name: string): Signal { validateId(name); return new Signal({ ...this._spec, explicitId: name }); }
  add(other: Signal): Signal { return mix(this, other); }
  mul(other: Signal | Control<Norm> | number): Signal {
    if (other instanceof Signal) return node("multiply", {}, [this, other]);
    if (other instanceof Control) return node("multiply-control", { control: other }, [this]);
    if (!Number.isFinite(other)) throw new AudioCodeError("INVALID_UNIT_VALUE", "multiplier must be finite");
    return node("multiply-scalar", { value: Object.is(other, -0) ? 0 : other }, [this]);
  }
  pipe(fn: (signal: Signal) => Signal): Signal { return fn(this); }
  freeze(options: SignalFreezeOptions): Materialization { return freeze(this, options); }
  gain(amount: Mod<DbGain>): Signal { return gain(this, amount); }
  pan(position: Mod<Bipolar>): StereoSignal { return pan(this, position); }
  hp(frequency: Mod<Hz>): Signal { return svf12(this, { mode: "highpass", cutoff: frequency, q: q(Math.SQRT1_2) }); }
  lp(frequency: Mod<Hz>): Signal { return svf12(this, { mode: "lowpass", cutoff: frequency, q: q(Math.SQRT1_2) }); }
}

export class StereoSignal extends Signal { get channels(): 2 { return 2; } }
export class SeededSignal extends Signal {
  override id(name: string): SeededSignal { validateId(name); return new SeededSignal({ ...this._spec, explicitId: name }); }
  randomStream(name: string): SeededSignal { validateId(name); return new SeededSignal({ ...this._spec, randomStreamId: name }); }
}

export interface FreezeOptions {
  readonly note?: Pitch | Hz;
  readonly duration: Ms;
  readonly velocity?: Norm;
  readonly tail?: Ms;
  readonly seed?: number | "inherit";
}

export interface SignalFreezeOptions extends Omit<FreezeOptions, "note" | "velocity"> {
  readonly note?: never;
  readonly velocity?: never;
}

type MaterializationSpec = Readonly<{
  readonly kind: "signal";
  readonly source: Signal;
  readonly consumesRootSeed: boolean;
  readonly seed: number | "inherit";
}> | Readonly<{
  readonly kind: "instrument";
  readonly source: Instrument;
  readonly consumesRootSeed: boolean;
  readonly seed: number | "inherit";
  readonly noteHz: number | null;
  readonly velocity: Norm;
  readonly parameters: Readonly<Record<string, unknown>>;
}>;

const materializationSpecs = new WeakMap<Materialization, MaterializationSpec>();
const instrumentMaterializationSources = new WeakSet<object>();

/** @internal Registers the runtime class without creating a graph/instrument module cycle. */
export function registerInstrumentMaterializationSource(source: object): void {
  instrumentMaterializationSources.add(source);
}

/** @internal Uses the registered runtime class without an import cycle. */
export function isRegisteredInstrument(value: unknown): value is Instrument {
  return value !== null && typeof value === "object" && instrumentMaterializationSources.has(value);
}

export class Materialization {
  readonly duration: Ms;
  readonly tail?: Ms;
  readonly structuralHash: string;
  readonly explicitId: string;

  constructor(
    source: Signal | Instrument,
    options: FreezeOptions | SignalFreezeOptions,
    explicitId?: string,
    instrumentParameters: Readonly<Record<string, unknown>> = Object.freeze({}),
  ) {
    if (options === null || typeof options !== "object") {
      throw new AudioCodeError("INVALID_UNIT_VALUE", "freeze options must be an object");
    }
    const isSignal = source instanceof Signal;
    const isInstrument = !isSignal && instrumentMaterializationSources.has(source as object);
    if (!isSignal && !isInstrument) {
      throw new AudioCodeError("UNSUPPORTED_SOURCE", "freeze requires a Signal or Instrument");
    }
    const allowed = isSignal
      ? ["duration", "tail", "seed"]
      : ["note", "duration", "velocity", "tail", "seed"];
    const unknown = Object.keys(options).filter((key) => !allowed.includes(key));
    if (unknown.length > 0) {
      throw new AudioCodeError(
        "UNSUPPORTED_ARCHITECTURE_OPTION",
        `${isSignal ? "signal" : "instrument"} materialization does not support option: ${unknown.sort()[0]}`,
      );
    }
    const duration = materializationMs(options.duration, "freeze duration", false);
    const tail = options.tail === undefined
      ? undefined
      : materializationMs(options.tail, "freeze tail", true);
    if (duration.value + (tail?.value ?? 0) > 3_600_000) {
      throw new AudioCodeError("RESOURCE_LIMIT", "materialization duration plus tail is limited to one hour");
    }
    const seed = options.seed ?? "inherit";
    if (seed !== "inherit" && !Number.isSafeInteger(seed)) {
      throw new AudioCodeError("INVALID_UNIT_VALUE", "materialization seed must be a safe integer or inherit");
    }
    let spec: MaterializationSpec;
    let structuralHash: string;
    if (isSignal) {
      let templateGraph: LoweredGraph;
      try {
        templateGraph = signalTemplateGraph(source as Signal);
      } catch (error) {
        if (error instanceof AudioCodeError && error.code === "UNBOUND_VOICE_CONTROL") {
          throw new AudioCodeError(
            "UNBOUND_RELATIVE_CONTROL",
            "signal materialization cannot bind voice-relative controls; freeze the Instrument that owns them",
          );
        }
        throw error;
      }
      structuralHash = semanticHash({
        kind: "signal-materialization-v1",
        childGraphHash: templateGraph.nodes[templateGraph.root]!.structuralHash,
        duration,
        tail: tail ?? ms(0),
        seed,
      });
      spec = Object.freeze({
        kind: "signal",
        source: source as Signal,
        consumesRootSeed: Object.values(templateGraph.nodes).some((node) => node.purity === "seeded"),
        seed,
      });
    } else {
      const instrument = source as Instrument;
      const templateGraph = instrument.expand();
      const noteHz = normalizeMaterializationNote(options.note);
      if (instrument._spec.samplePlayer?.rootNote === null && noteHz !== null) {
        throw new AudioCodeError("INVALID_PITCH", "pitched sample materialization requires player rootNote");
      }
      if (graphContainsControl(templateGraph, "rel-note") && noteHz === null) {
        throw new AudioCodeError(
          "UNBOUND_RELATIVE_CONTROL",
          "instrument materialization requires note when its voice reads rel.note",
        );
      }
      const velocity = options.velocity ?? norm(0.8);
      if (velocity?.unit !== "norm" || !Number.isFinite(velocity.value)
        || velocity.value < 0 || velocity.value > 1) {
        throw new AudioCodeError("INVALID_UNIT_VALUE", "instrument materialization velocity must be a finite Norm in [0, 1]");
      }
      structuralHash = semanticHash({
        kind: "instrument-materialization-v1",
        childGraphHash: templateGraph.nodes[templateGraph.root]!.structuralHash,
        randomStreamId: instrument._spec.randomStreamId ?? null,
        noteHz,
        velocity,
        ...(Object.keys(instrumentParameters).length === 0 ? {} : {
          parameters: Object.freeze({
            kind: "parameter-binding-v1" as const,
            values: instrumentParameters,
          }),
        }),
        duration,
        tail: tail ?? ms(0),
        seed,
      });
      spec = Object.freeze({
        kind: "instrument",
        source: instrument,
        consumesRootSeed: Object.values(templateGraph.nodes).some((node) => node.purity === "seeded"),
        seed,
        noteHz,
        velocity: norm(velocity.value),
        parameters: instrumentParameters,
      });
    }
    this.duration = duration;
    if (tail !== undefined) this.tail = tail;
    this.structuralHash = structuralHash;
    this.explicitId = explicitId ?? `materialization-${structuralHash.slice(7, 31)}`;
    materializationSpecs.set(this, spec);
    Object.freeze(this);
  }

  id(name: string): Materialization {
    validateId(name);
    const spec = materializationSpec(this);
    if (spec.kind === "signal") {
      return new Materialization(spec.source, {
        duration: this.duration,
        ...(this.tail ? { tail: this.tail } : {}),
        seed: spec.seed,
      }, name);
    }
    return new Materialization(spec.source, {
      ...(spec.noteHz !== null ? { note: hz(spec.noteHz) } : {}),
      duration: this.duration,
      velocity: spec.velocity,
      ...(this.tail ? { tail: this.tail } : {}),
      seed: spec.seed,
    }, name, spec.parameters);
  }
}

function materializationSpec(value: Materialization): MaterializationSpec {
  const spec = materializationSpecs.get(value);
  if (!spec) throw new AudioCodeError("INVALID_IR", "materialization template metadata is missing");
  return spec;
}

/** @internal Compiler-only access; not re-exported from the package boundary. */
export function materializationSource(value: Materialization): Signal | Instrument {
  return materializationSpec(value).source;
}

/** @internal Compiler-only access; not re-exported from the package boundary. */
export function materializationKind(value: Materialization): "signal" | "instrument" {
  return materializationSpec(value).kind;
}

/** @internal Compiler-only access; not re-exported from the package boundary. */
export function materializationConsumesRootSeed(value: Materialization): boolean {
  return materializationSpec(value).consumesRootSeed;
}

/** @internal Compiler-only access; not re-exported from the package boundary. */
export function materializationSeed(value: Materialization): number | "inherit" {
  return materializationSpec(value).seed;
}

/** @internal Compiler-only access; not re-exported from the package boundary. */
export function materializationNoteHz(value: Materialization): number | null {
  const spec = materializationSpec(value);
  return spec.kind === "instrument" ? spec.noteHz : null;
}

/** @internal Compiler-only access; not re-exported from the package boundary. */
export function materializationVelocity(value: Materialization): Norm | undefined {
  const spec = materializationSpec(value);
  return spec.kind === "instrument" ? spec.velocity : undefined;
}

/** @internal Compiler-only access; not re-exported from the package boundary. */
export function materializationParameters(value: Materialization): Readonly<Record<string, unknown>> | undefined {
  const spec = materializationSpec(value);
  return spec.kind === "instrument" ? spec.parameters : undefined;
}

function normalizeMaterializationNote(value: Pitch | Hz | undefined): number | null {
  if (value === undefined) return null;
  if ((value as Hz).unit === "hz") {
    const frequency = (value as Hz).value;
    if (!Number.isFinite(frequency) || frequency <= 0 || !Number.isFinite(Math.fround(frequency))) {
      throw new AudioCodeError("INVALID_PITCH", "materialization note frequency must be finite, positive, and representable by the engine");
    }
    return frequency;
  }
  const authored = value as Pitch;
  if (!Number.isSafeInteger(authored?.midi) || authored.midi < 0 || authored.midi > 127
    || authored.frequency?.unit !== "hz" || !Number.isFinite(authored.frequency.value)
    || authored.frequency.value <= 0 || !Number.isFinite(Math.fround(authored.frequency.value))) {
    throw new AudioCodeError("INVALID_PITCH", "materialization note must be a valid Pitch or positive Hz");
  }
  const expected = 440 * (2 ** ((authored.midi - 69) / 12));
  if (Math.abs(authored.frequency.value - expected) > expected * 1e-12) {
    throw new AudioCodeError("INVALID_PITCH", "materialization pitch MIDI and frequency must agree");
  }
  return authored.frequency.value;
}

function graphContainsControl(graph: LoweredGraph, type: string): boolean {
  const visit = (value: unknown): boolean => {
    if (Array.isArray(value)) return value.some(visit);
    if (value === null || typeof value !== "object") return false;
    const object = value as Record<string, unknown>;
    return object.type === type || Object.values(object).some(visit);
  };
  return Object.values(graph.nodes).some((node) => visit(node.parameters));
}

function materializationMs(value: Ms, label: string, allowZero: boolean): Ms {
  if (value?.unit !== "ms" || !Number.isFinite(value.value) || (allowZero ? value.value < 0 : value.value <= 0)) {
    throw new AudioCodeError(
      "INVALID_UNIT_VALUE",
      `${label} must be finite ${allowZero ? "non-negative" : "positive"} Ms`,
    );
  }
  return ms(value.value);
}

export function freeze(source: Signal, options: SignalFreezeOptions): Materialization;
export function freeze(source: Instrument, options: FreezeOptions): Materialization;
export function freeze(source: Signal | Instrument, options: FreezeOptions | SignalFreezeOptions): Materialization {
  return new Materialization(source, options);
}

/** @internal Instrument method path; the public free function remains two-argument. */
export function freezeInstrumentWithParameters(
  source: Instrument,
  parameters: Readonly<Record<string, unknown>>,
  options: FreezeOptions,
): Materialization {
  return new Materialization(source, options, undefined, parameters);
}

function node(type: string, parameters: Record<string, unknown>, inputs: readonly Signal[], options: { seeded?: boolean } = {}): Signal {
  return new Signal({ type, parameters, inputs, ...options });
}

function stereoNode(type: string, parameters: Record<string, unknown>, inputs: readonly Signal[]): StereoSignal {
  return new StereoSignal({ type, parameters, inputs });
}
function seededNode(type: string, parameters: Record<string, unknown>): SeededSignal { return new SeededSignal({ type, parameters, inputs: [], seeded: true }); }

/**
 * A per-voice slot resolved exactly once at NoteOn. It accepts a plain typed
 * value or a voice-constant control, which is what lets an instrument expose
 * one of these as a declared parameter without pretending it can be modulated
 * while the voice sounds.
 */
function voiceConstant<U extends { readonly unit: string; readonly value: number }>(value: Mod<U>, unit: string, what: string): Mod<U> {
  if (value instanceof Control) {
    if (value.unit !== unit) throw new AudioCodeError("UNIT_MISMATCH", `${what} must yield ${unit}`);
    assertVoiceConstant(value, what);
    return value;
  }
  if (value?.unit !== unit || !Number.isFinite(value.value)) throw new AudioCodeError("UNIT_MISMATCH", `${what} must be a finite ${unit} value`);
  return value;
}

/** A one-shot pitch drop applied from NoteOn, in octaves over a time. */
export type VoicePitchEnvelope =
  | { readonly from: Mod<Octaves>; readonly time: Mod<Ms>; readonly components?: never }
  | { readonly from: Mod<Octaves>; readonly components: readonly { readonly weight: Mod<Norm>; readonly time: Mod<Ms> }[]; readonly time?: never };
function pitchEnvelopeParameter(envelope: VoicePitchEnvelope): Readonly<Record<string, unknown>> {
  if (envelope.components !== undefined) {
    if (envelope.time !== undefined || !Array.isArray(envelope.components) || envelope.components.length < 1 || envelope.components.length > 3)
      throw new AudioCodeError("INVALID_INSTRUMENT", "a compound pitch envelope requires one to three components and no single time");
    const from = voiceConstant(envelope.from, "octaves", "a compound pitch depth");
    if (!(from instanceof Control) && (from.value < -8 || from.value > 8)) throw new AudioCodeError("INVALID_INSTRUMENT", "compound pitch depth must be within -8..8 octaves");
    const components = envelope.components.map(component => {
      const weight = voiceConstant(component?.weight, "norm", "a compound pitch weight");
      const time = voiceConstant(component?.time, "ms", "a compound pitch time");
      if (!(weight instanceof Control) && (weight.value < 0 || weight.value > 1)) throw new AudioCodeError("INVALID_INSTRUMENT", "compound pitch weights must be within 0..1");
      if (!(time instanceof Control) && time.value <= 0) throw new AudioCodeError("INVALID_INSTRUMENT", "compound pitch times must be positive");
      return Object.freeze({ weight, time });
    });
    if (components.every(component => !(component.weight instanceof Control) && component.weight.value === 0)) throw new AudioCodeError("INVALID_INSTRUMENT", "compound pitch weights must have a positive sum");
    if (components.reduce((sum, component) => sum + (component.weight instanceof Control ? 0 : component.weight.value), 0) > 1 + 1e-12) throw new AudioCodeError("INVALID_INSTRUMENT", "compound pitch weights must sum to at most one");
    return Object.freeze({ kind: "voice-pitch-components-v1", from, components: Object.freeze(components) });
  }
  const time = voiceConstant(envelope.time, "ms", "a voice pitch envelope time");
  if (!(time instanceof Control) && time.value <= 0) throw new AudioCodeError("INVALID_INSTRUMENT", "voice pitch envelope time must be positive");
  return Object.freeze({
    kind: "voice-pitch-envelope-v1",
    from: voiceConstant(envelope.from, "octaves", "a voice pitch envelope depth"),
    time,
  });
}
export const sine = (frequency: FrequencyValue, options: { voicePitchEnvelope?: VoicePitchEnvelope } = {}): Signal => node("oscillator", {
  wave: "sine", frequency, antialias: true,
  ...(options.voicePitchEnvelope ? { voicePitchEnvelope: pitchEnvelopeParameter(options.voicePitchEnvelope) } : {}),
}, []);
function oscillatorOptions(options: unknown, squareWave: boolean): asserts options is { antialias?: boolean; width?: Mod<Norm> } {
  if (options === null || typeof options !== "object" || Array.isArray(options)) throw new AudioCodeError("INVALID_UNIT_VALUE", "oscillator options must be an object");
  const value = options as Record<string, unknown>;
  if (Object.keys(value).some(key => key !== "antialias" && !(squareWave && key === "width"))) throw new AudioCodeError("UNSUPPORTED_ARCHITECTURE_OPTION", "unknown oscillator option");
  if (value.antialias !== undefined && typeof value.antialias !== "boolean") throw new AudioCodeError("INVALID_UNIT_VALUE", "antialias must be boolean");
  if (value.width !== undefined) {
    const width = value.width;
    if (width instanceof Control) {
      if (width.unit !== "norm") throw new AudioCodeError("UNIT_MISMATCH", "square width requires Norm");
    } else if (width === null || typeof width !== "object" || !("unit" in width) || width.unit !== "norm") {
      throw new AudioCodeError("UNIT_MISMATCH", "square width requires Norm");
    } else if (!("value" in width) || typeof width.value !== "number" || !Number.isFinite(width.value) || width.value < 0 || width.value > 1) {
      throw new AudioCodeError("INVALID_UNIT_VALUE", "square width must be within 0..=1");
    }
  }
}
export const saw = (frequency: FrequencyValue, options: { antialias?: boolean } = {}): Signal => {
  oscillatorOptions(options, false);
  return node("oscillator", { wave: "saw", frequency, antialias: options.antialias ?? true }, []);
};
export const square = (frequency: FrequencyValue, options: { width?: Mod<Norm>; antialias?: boolean } = {}): Signal => {
  oscillatorOptions(options, true);
  return node("oscillator", { wave: "square", frequency, width: options.width ?? norm(0.5), antialias: options.antialias ?? true }, []);
};
export const tri = (frequency: FrequencyValue, options: { voicePitchEnvelope?: VoicePitchEnvelope } = {}): Signal => node("oscillator", {
  wave: "triangle", frequency, antialias: true,
  ...(options.voicePitchEnvelope ? { voicePitchEnvelope: pitchEnvelopeParameter(options.voicePitchEnvelope) } : {}),
}, []);
export const noise = (kind: NoiseKind = "white"): SeededSignal => seededNode("noise", { kind });
/** Internal instrument-template source. Native IR validation rejects it in standalone graphs. */
export const voiceMetallicNoise = (): SeededSignal => seededNode("noise", { kind: "metallic" });
export const impulse = (): Signal => node("impulse", {}, []);
export const dc = (value: number): Signal => {
  if (!Number.isFinite(value)) throw new AudioCodeError("INVALID_UNIT_VALUE", "dc value must be finite");
  return node("dc", { value: Object.is(value, -0) ? 0 : value }, []);
};
export const mix = (...signals: Signal[]): Signal => {
  if (signals.length === 0) throw new AudioCodeError("INVALID_GRAPH", "mix requires at least one signal");
  return node("mix", {}, signals);
};
export const gain = (input: Signal, amount: Mod<DbGain>): Signal => node("gain", { amount }, [input]);
export const pan = (input: Signal, position: Mod<Bipolar>, options: { law?: "equal-power" | "linear" } = {}): StereoSignal => stereoNode("pan", { position, law: options.law ?? "equal-power" }, [input]);

export function svf12(input: Signal, options: { mode: "lowpass" | "highpass" | "bandpass" | "notch"; cutoff: Mod<Hz>; q?: Mod<QFactor> }): Signal {
  return node("svf12", { mode: options.mode, cutoff: options.cutoff, q: options.q ?? q(Math.SQRT1_2) }, [input]);
}

export function delay(input: Signal, options: { time: Mod<Ms>; feedback?: Mod<Norm>; damping?: Norm; maxTail?: Ms }): Signal {
  return node("delay", { time: options.time, feedback: options.feedback ?? norm(0), damping: options.damping ?? norm(0), ...(options.maxTail ? { maxTail: options.maxTail } : {}) }, [input]);
}

export function convolve(
  input: Signal,
  impulseResponse: Buffer,
  options: ConvolveOptions = {},
): Signal {
  if (!(input instanceof Signal)) {
    throw new AudioCodeError("INVALID_GRAPH", "convolve input must be a Signal");
  }
  if (!(impulseResponse instanceof Buffer)) {
    throw new AudioCodeError("MISSING_SAMPLE", "convolve impulse response must be a Buffer");
  }
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new AudioCodeError("INVALID_GRAPH", "convolve options must be an object");
  }
  const unknown = Object.keys(options).find((key) => key !== "mix");
  if (unknown !== undefined) {
    throw new AudioCodeError("INVALID_GRAPH", `convolve has an unknown field: ${unknown}`);
  }
  if (options.mix instanceof Control) {
    throw new AudioCodeError(
      "UNSUPPORTED_ARCHITECTURE_OPTION",
      "dynamic convolution mix is not available; use one static value",
    );
  }
  const wetMix = options.mix ?? norm(1);
  if (
    wetMix === null
    || typeof wetMix !== "object"
    || Array.isArray(wetMix)
    || Object.keys(wetMix).length !== 2
    || !("unit" in wetMix)
    || !("value" in wetMix)
    || wetMix.unit !== "norm"
    || !Number.isFinite(wetMix.value)
    || wetMix.value < 0
    || wetMix.value > 1
  ) {
    throw new AudioCodeError("INVALID_UNIT_VALUE", "convolve mix must be finite Norm");
  }
  return node("convolve", { impulse: impulseResponse, mix: wetMix }, [input]);
}

/**
 * Soft saturation. Inside an instrument voice the amount may be a
 * voice-constant control, so an archetype can expose its drive as a bindable
 * parameter; a standalone graph takes a plain `Norm`, which is all the node
 * processor evaluates.
 */
export function saturate(input: Signal, amount: Mod<Norm>, options: { kind?: "soft" | "tape" | "tube" | "transistor" } = {}): Signal {
  return node("saturate", { amount: voiceConstant(amount, "norm", "a saturation amount"), kind: options.kind ?? "soft" }, [input]);
}

export function clip(input: Signal, options: { ceiling?: DbFS; mode?: "hard" | "soft" } = {}): Signal {
  return node("clip", { ceiling: options.ceiling ?? dbfs(0), mode: options.mode ?? "hard" }, [input]);
}

export function voiceGate(input: Signal, ampEnvelope?: Control<Norm>, glide?: Ms, mode: "gated" | "one-shot" = "gated"): Signal {
  if (mode !== "gated" && mode !== "one-shot") throw new AudioCodeError("INVALID_INSTRUMENT", "invalid synth voice mode");
  return node("voice-gate", {
    ...(mode === "one-shot" ? { mode: "one-shot" } : {}),
    velocity: rel.velocity,
    gate: rel.gate,
    ...(ampEnvelope ? { ampEnvelope } : {}),
    ...(glide && glide.value > 0 ? { glide } : {}),
  }, [input]);
}

/** Deterministic one-shot amplitude decay for the bounded percussion template subset. */
export function voiceEnvelope(input: Signal, decay: Mod<Ms>): Signal {
  const value = voiceConstant(decay, "ms", "a voice envelope decay");
  if (!(value instanceof Control) && value.value <= 0) throw new AudioCodeError("INVALID_INSTRUMENT", "voice envelope decay must be positive");
  return node("voice-envelope", { decay: value }, [input]);
}

export interface CanonicalGraphNode {
  readonly id: string;
  readonly type: string;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly inputs: readonly string[];
  readonly structuralHash: string;
  readonly explicitId?: string;
  readonly purity: "pure" | "seeded";
  readonly randomStreamId?: string;
}

export interface LoweredGraph {
  readonly id: string;
  readonly root: string;
  readonly nodes: Readonly<Record<string, CanonicalGraphNode>>;
  readonly aliases: Readonly<Record<string, string>>;
}

const hash = semanticHash;

export function graphAssetNames(root: Signal): readonly string[] {
  const names = new Set<string>();
  const visited = new Set<Signal>();
  const visit = (signal: Signal): void => {
    if (visited.has(signal)) return;
    visited.add(signal);
    if (signal._spec.type === "convolve") {
      const impulseResponse = signal._spec.parameters.impulse;
      if (!(impulseResponse instanceof Buffer)) {
        throw new AudioCodeError("MISSING_SAMPLE", "convolve impulse response must be a Buffer");
      }
      names.add(impulseResponse.logicalName);
    }
    if (signal._spec.type === "voice-sample-player") {
      for (const source of sampleGraphSources(signal)) {
        if (source instanceof Buffer) names.add(source.logicalName);
      }
    }
    signal._spec.inputs.forEach(visit);
  };
  visit(root);
  return Object.freeze([...names].sort());
}

function sampleGraphSources(signal: Signal): readonly (Buffer | Materialization)[] {
  const sources = signal._spec.parameters.sources;
  if (!Array.isArray(sources) || sources.length === 0
    || sources.some((source) => !(source instanceof Buffer) && !(source instanceof Materialization))) {
    throw new AudioCodeError("UNSUPPORTED_SOURCE", "sample voice sources must be Buffers or Materializations");
  }
  return sources;
}

/** @internal Direct frozen-source dependencies, resolved recursively by the IR compiler. */
export function graphMaterializations(root: Signal): readonly Materialization[] {
  const visited = new Set<Signal>();
  const sources = new Map<string, Materialization>();
  const visit = (signal: Signal): void => {
    if (visited.has(signal)) return;
    visited.add(signal);
    if (signal._spec.type === "voice-sample-player") {
      for (const source of sampleGraphSources(signal)) {
        if (source instanceof Materialization) sources.set(source.structuralHash, source);
      }
    }
    signal._spec.inputs.forEach(visit);
  };
  visit(root);
  return Object.freeze([...sources].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0).map(([,source]) => source));
}

export function lowerGraph(
  root: Signal,
  controlContext: ControlScope = "project",
  lockedAssets: Readonly<Record<string, AssetIR | { readonly templateHash: string }>> = {},
  projectContext?: Partial<PatternControlContext>,
): LoweredGraph {
  const nodes = new Map<string, CanonicalGraphNode>();
  const aliases = new Map<string, string>();
  const explicitOwners = new Map<string, Signal>();
  const visiting = new Set<Signal>();
  const memo = new Map<Signal, string>();

  const visit = (signal: Signal, path: string): string => {
    const known = memo.get(signal);
    if (known) return known;
    if (visiting.has(signal)) throw new AudioCodeError("INVALID_ROUTE_CYCLE", "general graph cycles are illegal");
    visiting.add(signal);
    const inputIds = signal._spec.inputs.map((child, index) => visit(child, `${path}.${index}`));
    const inputHashes = inputIds.map((id) => nodes.get(id)?.structuralHash);
    const seeded = signal._spec.seeded || consumesControlSeed(signal._spec.parameters);
    const randomStreamId = seeded ? (signal._spec.randomStreamId ?? signal._spec.explicitId ?? path) : undefined;
    let parameters: Readonly<Record<string, unknown>>;
    let semanticParameters: Readonly<Record<string, unknown>>;
    if (signal._spec.type === "voice-sample-player") {
      if (controlContext !== "voice") throw new AudioCodeError("UNSUPPORTED_SOURCE", "sample voices require an Instrument");
      const sources = sampleGraphSources(signal);
      const lowerSource = (source: Buffer | Materialization, semantic: boolean): Readonly<Record<string, unknown>> => {
        if (source instanceof Materialization) return Object.freeze({ materialization: `materialization-${source.structuralHash.slice(7, 31)}` });
        const asset = lockedAssets[source.logicalName];
        if (!asset) throw new AudioCodeError("MISSING_SAMPLE", `sample is not present in manifest.lock: ${source.logicalName}`, { logicalName: source.logicalName });
        return Object.freeze({ buffer: Object.freeze({ ...(semantic ? { contentHash: "templateHash" in asset ? asset.templateHash : assetObjectHash(asset) } : { logicalName: source.logicalName }), transforms: source.transforms }) });
      };
      const { sources: _sources, ...options } = signal._spec.parameters;
      parameters = Object.freeze({ ...options, sources: Object.freeze(sources.map((source) => lowerSource(source, false))) });
      semanticParameters = Object.freeze({ ...options, sources: Object.freeze(sources.map((source) => lowerSource(source, true))) });
    } else if (signal._spec.type === "convolve") {
      if (controlContext === "voice") {
        throw new AudioCodeError(
          "UNSUPPORTED_ARCHITECTURE_OPTION",
          "convolution is not available inside instrument voice graphs",
        );
      }
      const impulseResponse = signal._spec.parameters.impulse;
      if (!(impulseResponse instanceof Buffer)) {
        throw new AudioCodeError("MISSING_SAMPLE", "convolve impulse response must be a Buffer");
      }
      const asset = lockedAssets[impulseResponse.logicalName];
      if (!asset) {
        throw new AudioCodeError("MISSING_SAMPLE", `sample is not present in manifest.lock: ${impulseResponse.logicalName}`, {
          logicalName: impulseResponse.logicalName,
        });
      }
      const impulse = Object.freeze({
        logicalName: impulseResponse.logicalName,
        transforms: impulseResponse.transforms,
      });
      const mix = signal._spec.parameters.mix;
      parameters = Object.freeze({ impulse, mix });
      semanticParameters = Object.freeze({
        impulse: Object.freeze({ contentHash: "templateHash" in asset ? asset.templateHash : assetObjectHash(asset), transforms: impulseResponse.transforms }),
        mix,
      });
    } else {
      parameters = lowerModulated(signal._spec.parameters, controlContext, projectContext, signal._spec.explicitId ?? path) as Readonly<Record<string, unknown>>;
      semanticParameters = parameters;
    }
    const semantic = { type: signal._spec.type, parameters: semanticParameters, inputHashes, ...(randomStreamId ? { randomStreamId } : {}) };
    const structuralHash = hash(semantic);
    const canonicalPosition = signal._spec.explicitId ?? path;
    const id = `node-${hash({ structuralHash, canonicalPosition }).slice(7, 31)}`;
    const canonical: CanonicalGraphNode = Object.freeze({
      id,
      type: signal._spec.type,
      parameters,
      inputs: inputIds,
      structuralHash,
      ...(signal._spec.explicitId ? { explicitId: signal._spec.explicitId } : {}),
      purity: seeded ? "seeded" : "pure",
      ...(randomStreamId ? { randomStreamId } : {}),
    });
    nodes.set(id, canonical);
    memo.set(signal, id);
    visiting.delete(signal);
    if (signal._spec.explicitId) {
      const owner = explicitOwners.get(signal._spec.explicitId);
      if (owner && owner !== signal) throw new AudioCodeError("DUPLICATE_ID", `duplicate explicit ID: ${signal._spec.explicitId}`, { node: signal._spec.explicitId });
      explicitOwners.set(signal._spec.explicitId, signal);
      aliases.set(signal._spec.explicitId, id);
    }
    return id;
  };

  const rootId = visit(root, "root");
  return Object.freeze({ id: "main", root: rootId, nodes: Object.freeze(Object.fromEntries([...nodes].sort())), aliases: Object.freeze(Object.fromEntries([...aliases].sort())) });
}

function signalTemplateGraph(root: Signal): LoweredGraph {
  const unresolvedAssets = Object.freeze(Object.fromEntries(graphAssetNames(root).map((logicalName) => [
    logicalName,
    Object.freeze({ templateHash: semanticHash({ kind: "unresolved-asset-v1", logicalName }) }),
  ])));
  return lowerGraph(root, "project", unresolvedAssets);
}
