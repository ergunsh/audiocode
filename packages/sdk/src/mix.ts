import { Signal } from "./graph.js";
import { Arrangement, Clip } from "./arrangement.js";
import { semanticHash } from "./canonical.js";
import { Control, type Mod } from "./controls.js";
import { PlayablePattern, TriggerPattern } from "./playable.js";
import type { Beats, Bipolar, DbFS, DbGain, DbTP, FrequencyBand, Hz, Ms, Norm, QFactor, Ratio } from "./units.js";
import { AudioCodeError, bipolar, dB, ms, norm, q } from "./units.js";

function validateRouteValue(value: Mod<DbGain | Bipolar | Norm>, unit: string, name: string): void {
  if (value instanceof Control) {
    if (value.unit !== unit) throw new AudioCodeError("UNIT_MISMATCH", `${name} requires ${unit}`);
    const visit = (node: Control<unknown>): void => {
      if (node._spec.scope === "voice") throw new AudioCodeError("UNBOUND_VOICE_CONTROL", `${name} requires project scope`);
      node._spec.inputs.forEach(visit);
    };
    visit(value);
    return;
  }
  if (value?.unit !== unit || !Number.isFinite(value.value)
    || (unit === "db-gain" && !Number.isFinite(Math.fround(10 ** (value.value / 20))))
    || (unit === "bipolar" && (value.value < -1 || value.value > 1))
    || (unit === "norm" && (value.value < 0 || value.value > 1))) {
    throw new AudioCodeError("INVALID_UNIT_VALUE", `${name} requires a finite ${unit} in its engine domain`);
  }
}

function staticEffectValue(value: unknown): number | undefined {
  if (value instanceof Control) {
    return value._spec.type === "constant" ? staticEffectValue(value._spec.parameters.value) : undefined;
  }
  return (value as {value?: number} | null)?.value;
}

function validateEffectValue(value: unknown, unit: string, name: string): void {
  if (value instanceof Control) {
    if (value.unit !== unit) throw new AudioCodeError("UNIT_MISMATCH", `${name} requires ${unit}`);
    const pending: {node: Control<unknown>; depth: number}[] = [{node:value, depth:0}];
    let count = 0;
    while (pending.length > 0) {
      const {node, depth} = pending.pop()!;
      if (++count > 100_000 || depth > 128) throw new AudioCodeError("RESOURCE_LIMIT", `${name} control tree is too large`);
      if (!(node instanceof Control) || !Array.isArray(node._spec.inputs)) throw new AudioCodeError("INVALID_CONTROL", `${name} requires a control tree`);
      if (node._spec.scope === "voice") throw new AudioCodeError("UNBOUND_VOICE_CONTROL", `${name} requires project scope`);
      for (const input of node._spec.inputs) pending.push({node:input, depth:depth+1});
    }
    if (value._spec.type === "constant") validateEffectValue(value._spec.parameters.value, unit, name);
    return;
  }
  const literal = value as {unit?: string; value?: number} | null;
  const number = literal?.value;
  if (literal?.unit !== unit || typeof number !== "number" || !Number.isFinite(number)
    || ((unit === "hz" || unit === "q") && number <= 0)
    || (unit === "norm" && (number < 0 || number > 1))
    || (unit === "db-gain" && !Number.isFinite(Math.fround(10 ** (number / 20))))) {
    throw new AudioCodeError("INVALID_UNIT_VALUE", `${name} requires a finite ${unit} in its engine domain`);
  }
}

function validId(id: string): void {
  if (typeof id !== "string") throw new AudioCodeError("INVALID_ID", "public ID must be a string");
  if (!/^[A-Za-z][A-Za-z0-9._-]{0,127}$/.test(id)) {
    throw new AudioCodeError("INVALID_ID", `invalid public ID: ${id}`);
  }
}

export type BusInput = Arrangement | PlayablePattern | Clip | Signal | Bus;

export interface SendOptions {
  readonly id: string;
  readonly source: Bus;
  readonly level: Mod<DbGain>;
  readonly preFader?: boolean;
  readonly chain: readonly Effect[];
  readonly gain?: Mod<DbGain>;
  readonly pan?: Mod<Bipolar>;
}

export interface DuckOptions {
  readonly amount: DbGain;
  readonly attack?: Ms;
  readonly release?: Ms;
  readonly hold?: Ms;
  readonly detector?: "peak" | "rms";
  readonly band?: FrequencyBand;
}

export interface WidthOptions {
  readonly monoBelow?: Hz;
}

export type EqBand =
  | { readonly type: "peak"; readonly frequency: Mod<Hz>; readonly gain: Mod<DbGain>; readonly q: Mod<QFactor> }
  | { readonly type: "low-shelf" | "high-shelf"; readonly frequency: Mod<Hz>; readonly gain: Mod<DbGain> }
  | { readonly type: "highpass" | "lowpass"; readonly frequency: Mod<Hz>; readonly q?: Mod<QFactor> };

export interface CompressorOptions {
  readonly threshold: Mod<DbFS>;
  readonly ratio: Ratio;
  readonly attack: Ms;
  readonly release: Ms;
  readonly knee?: DbGain;
  readonly makeup?: Mod<DbGain>;
  readonly detector?: "peak" | "rms";
  readonly lookahead?: Ms;
}

export interface NormalizedCompressorOptions {
  readonly threshold: Mod<DbFS>;
  readonly ratio: Ratio;
  readonly attack: Ms;
  readonly release: Ms;
  readonly knee: DbGain;
  readonly makeup: Mod<DbGain>;
  readonly detector: "peak" | "rms";
  readonly lookahead: Ms;
}

export interface LimiterOptions {
  readonly ceiling: DbTP;
  readonly release: Ms;
  readonly lookahead?: Ms;
}

export interface NormalizedLimiterOptions {
  readonly ceiling: DbTP;
  readonly release: Ms;
  readonly lookahead: Ms;
}

export interface DelayEffectOptions {
  readonly time: Mod<Ms> | Mod<Beats>;
  readonly feedback: Mod<Norm>;
  readonly damping?: Norm;
  readonly stereo?: "mono" | "ping-pong";
  readonly mix: Mod<Norm>;
  readonly maxTail?: Ms;
}

export interface NormalizedDelayEffectOptions {
  readonly time: Mod<Ms> | Mod<Beats>;
  readonly feedback: Mod<Norm>;
  readonly damping: Norm;
  readonly stereo: "mono" | "ping-pong";
  readonly mix: Mod<Norm>;
  readonly maxTail: Ms | null;
}

export interface ReverbOptions {
  readonly size: Mod<Norm>;
  readonly decay: Mod<Ms>;
  readonly damping: Norm;
  readonly predelay?: Ms;
  readonly mix: Mod<Norm>;
  readonly maxTail?: Ms;
}

export interface NormalizedReverbOptions {
  readonly size: Mod<Norm>;
  readonly decay: Mod<Ms>;
  readonly damping: Norm;
  readonly predelay: Ms;
  readonly mix: Mod<Norm>;
  readonly maxTail: Ms | null;
}

export type DistortionKind = "soft" | "tape" | "tube" | "transistor" | "fold";

export interface DistortionOptions {
  readonly drive: Mod<Norm>;
  readonly kind: DistortionKind;
  readonly mix?: Mod<Norm>;
}

export interface NormalizedDistortionOptions {
  readonly drive: Mod<Norm>;
  readonly kind: DistortionKind;
  readonly mix: Mod<Norm>;
}

export interface DspGraphNode {
  readonly id: string;
  readonly type: string;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly explicitId?: string;
}

export interface DspGraphEdge {
  readonly from: string;
  readonly to: string;
  readonly input: string;
}

export interface DspGraph {
  readonly explicitId?: string;
  readonly rootNode: string;
  readonly nodes: Readonly<Record<string, DspGraphNode>>;
  readonly edges: readonly DspGraphEdge[];
}

export interface WasmDefinition {
  readonly wasm: string;
  readonly parameters: readonly {
    readonly key: string;
    readonly unit: string;
    readonly min: number;
    readonly max: number;
    readonly value: Mod<Norm | Hz | Ms | DbGain>;
  }[];
  readonly maxTail: Ms;
}

type EffectDefinition =
  | { readonly kind: "wasm-v1"; readonly definition: WasmDefinition }
  | { readonly kind: "eq"; readonly bands: readonly EqBand[] }
  | ({ readonly kind: "compressor" } & NormalizedCompressorOptions)
  | ({ readonly kind: "limiter" } & NormalizedLimiterOptions)
  | ({ readonly kind: "delay" } & NormalizedDelayEffectOptions)
  | ({ readonly kind: "reverb" } & NormalizedReverbOptions)
  | {
      readonly kind: "distortion";
      readonly drive: Mod<Norm>;
      readonly distortionKind: DistortionKind;
      readonly mix: Mod<Norm>;
    };

type EffectSpec = EffectDefinition & { readonly structuralHash: string };

const effectSpecs = new WeakMap<Effect, EffectSpec>();

function validateEqBand(band: EqBand, index: number): void {
  if (band === null || typeof band !== "object"
    || !["peak", "low-shelf", "high-shelf", "highpass", "lowpass"].includes(band.type)) {
    throw new AudioCodeError("INVALID_EFFECT", `EQ band ${index} has an unknown shape`);
  }
  const allowed = band.type === "peak"
    ? ["type", "frequency", "gain", "q"]
    : band.type === "low-shelf" || band.type === "high-shelf"
      ? ["type", "frequency", "gain"]
      : ["type", "frequency", "q"];
  const unknown = Object.keys(band).find((key) => !allowed.includes(key));
  if (unknown !== undefined) {
    throw new AudioCodeError("INVALID_EFFECT", `EQ band ${index} has an unknown field: ${unknown}`);
  }
  validateEffectValue(band.frequency, "hz", `EQ band ${index} frequency`);
  if (band.type === "peak" || band.type === "low-shelf" || band.type === "high-shelf")
    validateEffectValue(band.gain, "db-gain", `EQ band ${index} gain`);
  if ((band.type === "peak" || band.type === "highpass" || band.type === "lowpass") && band.q !== undefined)
    validateEffectValue(band.q, "q", `EQ band ${index} Q`);
  if (band.type === "peak" && band.q === undefined) {
    throw new AudioCodeError("INVALID_EFFECT", `peak EQ band ${index} requires Q`);
  }
}

function normalizeCompressor(options: CompressorOptions): NormalizedCompressorOptions {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new AudioCodeError("INVALID_EFFECT", "compressor() requires an options object");
  }
  const allowed = ["threshold", "ratio", "attack", "release", "knee", "makeup", "detector", "lookahead"];
  const unknown = Object.keys(options).find((key) => !allowed.includes(key));
  if (unknown !== undefined) {
    throw new AudioCodeError("INVALID_EFFECT", `compressor has an unknown field: ${unknown}`);
  }
  validateEffectValue(options.threshold, "dbfs", "compressor threshold");
  if (options.ratio?.unit !== "ratio" || !Number.isFinite(options.ratio.value) || options.ratio.value < 1) {
    throw new AudioCodeError("INVALID_UNIT_VALUE", "compressor ratio must be a finite Ratio greater than or equal to 1");
  }
  for (const [name, value] of [["attack", options.attack], ["release", options.release]] as const) {
    if (value?.unit !== "ms" || !Number.isFinite(value.value) || value.value < 0) {
      throw new AudioCodeError("INVALID_UNIT_VALUE", `compressor ${name} must be nonnegative finite Ms`);
    }
  }
  const knee = options.knee ?? dB(0);
  if (knee.unit !== "db-gain" || !Number.isFinite(knee.value) || knee.value < 0) {
    throw new AudioCodeError("INVALID_UNIT_VALUE", "compressor knee must be a nonnegative finite DbGain");
  }
  const makeup = options.makeup ?? dB(0);
  validateEffectValue(makeup, "db-gain", "compressor makeup");
  const detector = options.detector ?? "rms";
  if (detector !== "peak" && detector !== "rms") {
    throw new AudioCodeError("INVALID_EFFECT", "compressor detector must be peak or rms");
  }
  const lookahead = options.lookahead ?? ms(0);
  if (lookahead instanceof Control) {
    throw new AudioCodeError(
      "UNSUPPORTED_ARCHITECTURE_OPTION",
      "dynamic compressor lookahead is not available; use one static Ms value",
    );
  }
  if (lookahead.unit !== "ms" || !Number.isFinite(lookahead.value) || lookahead.value < 0 || lookahead.value > 60_000) {
    throw new AudioCodeError("INVALID_UNIT_VALUE", "compressor lookahead must be static nonnegative Ms no greater than 60000");
  }
  return Object.freeze({
    threshold: options.threshold,
    ratio: options.ratio,
    attack: options.attack,
    release: options.release,
    knee,
    makeup,
    detector,
    lookahead,
  });
}

function normalizeLimiter(options: LimiterOptions): NormalizedLimiterOptions {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new AudioCodeError("INVALID_EFFECT", "limiter() requires an options object");
  }
  const allowed = ["ceiling", "release", "lookahead"];
  const unknown = Object.keys(options).find((key) => !allowed.includes(key));
  if (unknown !== undefined) {
    throw new AudioCodeError("INVALID_EFFECT", `limiter has an unknown field: ${unknown}`);
  }
  if (options.ceiling instanceof Control || options.release instanceof Control) {
    throw new AudioCodeError(
      "UNSUPPORTED_ARCHITECTURE_OPTION",
      "dynamic limiter ceiling/release controls are not available; use static values",
    );
  }
  if (options.ceiling?.unit !== "dbtp" || !Number.isFinite(options.ceiling.value)
    || !Number.isFinite(Math.fround(10 ** (options.ceiling.value / 20)))) {
    throw new AudioCodeError("INVALID_UNIT_VALUE", "limiter ceiling must be finite f32-representable DbTP");
  }
  if (options.release?.unit !== "ms" || !Number.isFinite(options.release.value) || options.release.value < 0) {
    throw new AudioCodeError("INVALID_UNIT_VALUE", "limiter release must be nonnegative finite Ms");
  }
  const lookahead = options.lookahead ?? ms(0);
  if (lookahead instanceof Control) {
    throw new AudioCodeError(
      "UNSUPPORTED_ARCHITECTURE_OPTION",
      "dynamic limiter lookahead is not available; use one static Ms value",
    );
  }
  if (lookahead.unit !== "ms" || !Number.isFinite(lookahead.value) || lookahead.value < 0 || lookahead.value > 60_000) {
    throw new AudioCodeError("INVALID_UNIT_VALUE", "limiter lookahead must be static nonnegative Ms no greater than 60000");
  }
  return Object.freeze({ ceiling: options.ceiling, release: options.release, lookahead });
}

function normalizeDelayEffect(options: DelayEffectOptions): NormalizedDelayEffectOptions {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new AudioCodeError("INVALID_EFFECT", "delayFx() requires an options object");
  }
  const allowed = ["time", "feedback", "damping", "stereo", "mix", "maxTail"];
  const unknown = Object.keys(options).find((key) => !allowed.includes(key));
  if (unknown !== undefined) {
    throw new AudioCodeError("INVALID_EFFECT", `delayFx has an unknown field: ${unknown}`);
  }
  for (const [name, value] of [
    ["damping", options.damping],
    ["maxTail", options.maxTail],
  ] as const) {
    if (value instanceof Control) {
      throw new AudioCodeError(
        "UNSUPPORTED_ARCHITECTURE_OPTION",
        `dynamic delayFx ${name} is not available; use one static value`,
      );
    }
  }
  if (!["ms", "beats"].includes(options.time?.unit)) {
    throw new AudioCodeError("UNIT_MISMATCH", "delayFx time requires Ms or Beats");
  }
  validateEffectValue(options.time, options.time.unit, "delayFx time");
  const staticTime = staticEffectValue(options.time);
  if (staticTime !== undefined && staticTime <= 0) throw new AudioCodeError("INVALID_UNIT_VALUE", "delayFx time must be positive");
  const damping = options.damping ?? norm(0);
  validateEffectValue(options.feedback, "norm", "delayFx feedback");
  validateEffectValue(damping, "norm", "delayFx damping");
  validateEffectValue(options.mix, "norm", "delayFx mix");
  const stereo = options.stereo ?? "mono";
  if (stereo !== "mono" && stereo !== "ping-pong") {
    throw new AudioCodeError("INVALID_EFFECT", "delayFx stereo must be mono or ping-pong");
  }
  const maxTail = options.maxTail ?? null;
  if (maxTail !== null && (maxTail.unit !== "ms" || !Number.isFinite(maxTail.value)
    || maxTail.value <= 0 || maxTail.value > 3_600_000)) {
    throw new AudioCodeError("INVALID_UNIT_VALUE", "delayFx maxTail must be positive finite Ms no greater than 3600000");
  }
  if (staticEffectValue(options.feedback) === 1 && staticEffectValue(options.mix) !== 0 && maxTail === null) {
    throw new AudioCodeError("UNBOUNDED_EFFECT_TAIL", "delayFx feedback of 1 requires an explicit maxTail");
  }
  return Object.freeze({ time: options.time, feedback: options.feedback, damping, stereo, mix: options.mix, maxTail });
}

function normalizeReverb(options: ReverbOptions): NormalizedReverbOptions {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new AudioCodeError("INVALID_EFFECT", "reverb() requires an options object");
  }
  const allowed = ["size", "decay", "damping", "predelay", "mix", "maxTail"];
  const unknown = Object.keys(options).find((key) => !allowed.includes(key));
  if (unknown !== undefined) {
    throw new AudioCodeError("INVALID_EFFECT", `reverb has an unknown field: ${unknown}`);
  }
  for (const [name, value] of [
    ["damping", options.damping],
    ["predelay", options.predelay], ["maxTail", options.maxTail],
  ] as const) {
    if (value instanceof Control) {
      throw new AudioCodeError(
        "UNSUPPORTED_ARCHITECTURE_OPTION",
        `dynamic reverb ${name} is not available; use one static value`,
      );
    }
  }
  for (const [name, value] of [
    ["damping", options.damping],
  ] as const) {
    if (value?.unit !== "norm" || !Number.isFinite(value.value) || value.value < 0 || value.value > 1) {
      throw new AudioCodeError("INVALID_UNIT_VALUE", `reverb ${name} must be finite Norm`);
    }
  }
  validateEffectValue(options.mix, "norm", "reverb mix");
  validateEffectValue(options.size, "norm", "reverb size");
  validateEffectValue(options.decay, "ms", "reverb decay");
  const decay = staticEffectValue(options.decay);
  if (decay !== undefined && (decay <= 0 || decay > 1_800_000)) {
    throw new AudioCodeError("INVALID_UNIT_VALUE", "reverb decay must be positive finite Ms no greater than 1800000");
  }
  const predelay = options.predelay ?? ms(0);
  if (predelay.unit !== "ms" || !Number.isFinite(predelay.value)
    || predelay.value < 0 || predelay.value > 60_000) {
    throw new AudioCodeError("INVALID_UNIT_VALUE", "reverb predelay must be nonnegative finite Ms no greater than 60000");
  }
  const maxTail = options.maxTail ?? null;
  if (maxTail !== null && (maxTail.unit !== "ms" || !Number.isFinite(maxTail.value)
    || maxTail.value <= 0 || maxTail.value > 3_600_000)) {
    throw new AudioCodeError("INVALID_UNIT_VALUE", "reverb maxTail must be positive finite Ms no greater than 3600000");
  }
  return Object.freeze({
    size: options.size,
    decay: options.decay,
    damping: options.damping,
    predelay,
    mix: options.mix,
    maxTail,
  });
}

function normalizeDistortion(options: DistortionOptions): NormalizedDistortionOptions {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new AudioCodeError("INVALID_EFFECT", "distortion() requires an options object");
  }
  const allowed = ["drive", "kind", "mix"];
  const unknown = Object.keys(options).find((key) => !allowed.includes(key));
  if (unknown !== undefined) {
    throw new AudioCodeError("INVALID_EFFECT", `distortion has an unknown field: ${unknown}`);
  }
  const mix = options.mix ?? norm(1);
  validateEffectValue(options.drive, "norm", "distortion drive");
  validateEffectValue(mix, "norm", "distortion mix");
  if (!["soft", "tape", "tube", "transistor", "fold"].includes(options.kind)) {
    throw new AudioCodeError("INVALID_EFFECT", "distortion kind is not supported");
  }
  return Object.freeze({ drive: options.drive, kind: options.kind, mix });
}

export function effectSemantic(spec: EffectDefinition): Readonly<Record<string, unknown>> {
  if (spec.kind === "eq") return Object.freeze({ type: "eq", bands: spec.bands });
  if (spec.kind === "limiter") return Object.freeze({
    type: "limiter",
    ceiling: spec.ceiling,
    release: spec.release,
    lookahead: spec.lookahead,
  });
  if (spec.kind === "delay") return Object.freeze({
    type: "delay",
    time: spec.time,
    feedback: spec.feedback,
    damping: spec.damping,
    stereo: spec.stereo,
    mix: spec.mix,
    maxTail: spec.maxTail,
  });
  if (spec.kind === "reverb") return Object.freeze({
    type: "reverb",
    size: spec.size,
    decay: spec.decay,
    damping: spec.damping,
    predelay: spec.predelay,
    mix: spec.mix,
    maxTail: spec.maxTail,
  });
  if (spec.kind === "wasm-v1") return Object.freeze({ type: "wasm-v1", ...spec.definition });
  if (spec.kind === "distortion") return Object.freeze({
    type: "distortion",
    drive: spec.drive,
    kind: spec.distortionKind,
    mix: spec.mix,
  });
  return Object.freeze({
    type: "compressor",
    threshold: spec.threshold,
    ratio: spec.ratio,
    attack: spec.attack,
    release: spec.release,
    knee: spec.knee,
    makeup: spec.makeup,
    detector: spec.detector,
    lookahead: spec.lookahead,
  });
}

export const makeWasmEffect = Symbol("makeWasmEffect");

/** An immutable, addressable authored mix processor. */
export class Effect {
  readonly explicitId?: string;

  private constructor(spec: EffectDefinition, explicitId?: string) {
    if (explicitId !== undefined) validId(explicitId);
    const structuralHash = semanticHash(effectSemantic(spec));
    effectSpecs.set(this, Object.freeze({ ...spec, structuralHash }) as EffectSpec);
    if (explicitId !== undefined) this.explicitId = explicitId;
    Object.freeze(this);
  }

  static eq(bands: readonly EqBand[]): Effect {
    if (!Array.isArray(bands)) throw new AudioCodeError("INVALID_EFFECT", "eq() requires an array of bands");
    bands.forEach(validateEqBand);
    const normalizedBands = Object.freeze(bands.map((band) => Object.freeze(
      (band.type === "highpass" || band.type === "lowpass") && band.q === undefined
        ? { ...band, q: q(Math.SQRT1_2) }
        : { ...band },
    )));
    return new Effect({ kind: "eq", bands: normalizedBands });
  }

  static compressor(options: CompressorOptions): Effect {
    return new Effect({ kind: "compressor", ...normalizeCompressor(options) });
  }

  static limiter(options: LimiterOptions): Effect {
    return new Effect({ kind: "limiter", ...normalizeLimiter(options) });
  }

  static delay(options: DelayEffectOptions): Effect {
    return new Effect({ kind: "delay", ...normalizeDelayEffect(options) });
  }

  static reverb(options: ReverbOptions): Effect {
    return new Effect({ kind: "reverb", ...normalizeReverb(options) });
  }

  /** @internal Construction is private to the typed project DSP factory. */
  static [makeWasmEffect](definition: WasmDefinition): Effect {
    for (const p of definition.parameters) {
      validateEffectValue(p.value, p.unit, p.key);
      const n = staticEffectValue(p.value);
      if (n !== undefined && (n < p.min || n > p.max)) throw new AudioCodeError("INVALID_EFFECT", p.key + " outside DSP bounds");
    }
    return new Effect({kind:"wasm-v1", definition});
  }

  static distortion(options: DistortionOptions): Effect {
    const normalized = normalizeDistortion(options);
    return new Effect({
      kind: "distortion",
      drive: normalized.drive,
      distortionKind: normalized.kind,
      mix: normalized.mix,
    });
  }

  id(name: string): Effect {
    const spec = effectSpec(this);
    if (spec.kind === "wasm-v1") return new Effect({kind:spec.kind, definition:spec.definition}, name);
    if (spec.kind === "eq") return new Effect({ kind: "eq", bands: spec.bands }, name);
    if (spec.kind === "limiter") return new Effect({
      kind: "limiter",
      ceiling: spec.ceiling,
      release: spec.release,
      lookahead: spec.lookahead,
    }, name);
    if (spec.kind === "delay") return new Effect({
      kind: "delay",
      time: spec.time,
      feedback: spec.feedback,
      damping: spec.damping,
      stereo: spec.stereo,
      mix: spec.mix,
      maxTail: spec.maxTail,
    }, name);
    if (spec.kind === "reverb") return new Effect({
      kind: "reverb",
      size: spec.size,
      decay: spec.decay,
      damping: spec.damping,
      predelay: spec.predelay,
      mix: spec.mix,
      maxTail: spec.maxTail,
    }, name);
    if (spec.kind === "distortion") return new Effect({
      kind: "distortion",
      drive: spec.drive,
      distortionKind: spec.distortionKind,
      mix: spec.mix,
    }, name);
    return new Effect({
        kind: "compressor",
        threshold: spec.threshold,
        ratio: spec.ratio,
        attack: spec.attack,
        release: spec.release,
        knee: spec.knee,
        makeup: spec.makeup,
        detector: spec.detector,
        lookahead: spec.lookahead,
      }, name);
  }

  expand(): DspGraph {
    const spec = effectSpec(this);
    const {type, ...parameters} = effectSemantic(spec);
    const id = this.explicitId ?? `effect-${spec.structuralHash.slice(7, 31)}`;
    return Object.freeze({
      rootNode: id,
      nodes: Object.freeze({
        [id]: Object.freeze({
          id,
          type: type as string,
          parameters: Object.freeze(parameters),
          ...(this.explicitId === undefined ? {} : { explicitId: this.explicitId }),
        }),
      }),
      edges: Object.freeze([]),
      ...(this.explicitId === undefined ? {} : { explicitId: this.explicitId }),
    });
  }
}

/** Internal compiler view; deliberately absent from the package entry point. */
export function effectSpec(effect: Effect): EffectSpec {
  const spec = effectSpecs.get(effect);
  if (!spec) throw new AudioCodeError("INVALID_EFFECT", "unknown Effect value");
  return spec;
}

export function eq(bands: readonly EqBand[]): Effect { return Effect.eq(bands); }
export function compressor(options: CompressorOptions): Effect { return Effect.compressor(options); }
export function limiter(options: LimiterOptions): Effect { return Effect.limiter(options); }
export function delayFx(options: DelayEffectOptions): Effect { return Effect.delay(options); }
export function reverb(options: ReverbOptions): Effect { return Effect.reverb(options); }
export function distortion(options: DistortionOptions): Effect { return Effect.distortion(options); }

/** An immutable, input-owned node in the rooted authored mix graph. */
export class Bus {
  readonly explicitId: string;
  readonly inputs: readonly BusInput[];
  readonly gainDb: Mod<DbGain>;
  readonly panPosition: Mod<Bipolar>;
  readonly chain: readonly Effect[];

  constructor(id: string, inputs: readonly BusInput[], gainDb: Mod<DbGain>, panPosition: Mod<Bipolar>, chain: readonly Effect[]) {
    validId(id);
    if (inputs.length === 0 || !inputs.every((input) => input instanceof Arrangement
      || input instanceof PlayablePattern || input instanceof Clip || input instanceof Signal || input instanceof Bus)) {
      throw new AudioCodeError("UNPLACED_BUS_INPUT", "a bus requires at least one Arrangement, PlayablePattern, Clip, Signal, or Bus input");
    }
    validateRouteValue(gainDb, "db-gain", "bus gain");
    validateRouteValue(panPosition, "bipolar", "bus pan");
    if (!chain.every((effect) => effect instanceof Effect)) {
      throw new AudioCodeError("INVALID_EFFECT", "bus chain entries must be Effect values");
    }
    this.explicitId = id;
    this.inputs = Object.freeze([...inputs]);
    this.gainDb = gainDb;
    this.panPosition = panPosition;
    this.chain = Object.freeze([...chain]);
    Object.freeze(this);
  }

  id(name: string): Bus {
    const renamed = new Bus(name, this.inputs, this.gainDb, this.panPosition, this.chain);
    const spec = sendSpecs.get(this);
    if (spec) sendSpecs.set(renamed, spec);
    const duck = duckSpecs.get(this);
    if (duck) duckSpecs.set(renamed, duck);
    const width = widthSpecs.get(this);
    if (width) widthSpecs.set(renamed, width);
    return renamed;
  }

  duck(source: Bus | TriggerPattern, options: DuckOptions): Bus {
    if (!(source instanceof Bus) && !(source instanceof TriggerPattern)) {
      throw new AudioCodeError("UNSUPPORTED_SOURCE", "duck detector source must be a Bus or TriggerPattern");
    }
    if (duckSpecs.has(this)) {
      throw new AudioCodeError("INVALID_ROUTE", "the current ducking slice accepts one detector per bus");
    }
    const spec = normalizeDuck(options);
    const ducked = new Bus(this.explicitId, this.inputs, this.gainDb, this.panPosition, this.chain);
    const send = sendSpecs.get(this);
    if (send) sendSpecs.set(ducked, send);
    const width = widthSpecs.get(this);
    if (width) widthSpecs.set(ducked, width);
    duckSpecs.set(ducked, Object.freeze({ source, ...spec }));
    return ducked;
  }

  width(amount: Mod<Norm>, options: WidthOptions = {}): Bus {
    validateRouteValue(amount, "norm", "width amount");
    if (options === null || typeof options !== "object" || Array.isArray(options)) {
      throw new AudioCodeError("INVALID_ROUTE", "width() options must be an object");
    }
    const unknown = Object.keys(options).find((key) => key !== "monoBelow");
    if (unknown !== undefined) throw new AudioCodeError("INVALID_ROUTE", `width has an unknown field: ${unknown}`);
    if (options.monoBelow instanceof Control) {
      throw new AudioCodeError(
        "UNSUPPORTED_ARCHITECTURE_OPTION",
        "dynamic width crossover controls require bus-control ownership and are not available in this slice",
      );
    }
    if (options.monoBelow !== undefined
      && (options.monoBelow?.unit !== "hz" || !Number.isFinite(options.monoBelow.value) || options.monoBelow.value <= 0)) {
      throw new AudioCodeError("INVALID_UNIT_VALUE", "width monoBelow must be positive finite Hz");
    }
    if (widthSpecs.has(this)) {
      throw new AudioCodeError("INVALID_ROUTE", "the current width slice accepts one width transform per bus");
    }
    const widened = new Bus(this.explicitId, this.inputs, this.gainDb, this.panPosition, this.chain);
    const send = sendSpecs.get(this);
    if (send) sendSpecs.set(widened, send);
    const duck = duckSpecs.get(this);
    if (duck) duckSpecs.set(widened, duck);
    widthSpecs.set(widened, Object.freeze({
      amount,
      ...(options.monoBelow === undefined ? {} : { monoBelow: options.monoBelow }),
    }));
    return widened;
  }
}

interface SendSpec {
  readonly source: Bus;
  readonly level: Mod<DbGain>;
  readonly preFader: boolean;
}

const sendSpecs = new WeakMap<Bus, SendSpec>();

/** Internal compiler view; deliberately absent from the package entry point. */
export function sendSpec(value: Bus): SendSpec | undefined { return sendSpecs.get(value); }

export interface NormalizedDuckOptions {
  readonly amount: DbGain;
  readonly attack: Ms;
  readonly release: Ms;
  readonly hold: Ms;
  readonly detector: "peak" | "rms";
  readonly band?: FrequencyBand;
}

interface DuckSpec extends NormalizedDuckOptions { readonly source: Bus | TriggerPattern }

const duckSpecs = new WeakMap<Bus, DuckSpec>();

function normalizeDuck(options: DuckOptions): NormalizedDuckOptions {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new AudioCodeError("INVALID_ROUTE", "duck() requires an options object");
  }
  const allowed = ["amount", "attack", "release", "hold", "detector", "band"];
  const unknown = Object.keys(options).find((key) => !allowed.includes(key));
  if (unknown !== undefined) throw new AudioCodeError("INVALID_ROUTE", `duck has an unknown field: ${unknown}`);
  if (options.amount?.unit !== "db-gain" || !Number.isFinite(options.amount.value) || options.amount.value > 0) {
    throw new AudioCodeError("INVALID_UNIT_VALUE", "duck amount must be a finite non-positive DbGain");
  }
  const attack = options.attack ?? ms(5);
  const release = options.release ?? ms(100);
  const hold = options.hold ?? ms(0);
  for (const [name, value] of [["attack", attack], ["release", release], ["hold", hold]] as const) {
    if (value?.unit !== "ms" || !Number.isFinite(value.value) || value.value < 0) {
      throw new AudioCodeError("INVALID_UNIT_VALUE", `duck ${name} must be nonnegative finite Ms`);
    }
  }
  const detector = options.detector ?? "rms";
  if (detector !== "peak" && detector !== "rms") {
    throw new AudioCodeError("INVALID_ROUTE", "duck detector must be peak or rms");
  }
  const band = options.band;
  if (band !== undefined) {
    const allowedBand = ["kind", "low", "high"];
    if (band === null || typeof band !== "object" || Array.isArray(band)
      || band.kind !== "frequency-band"
      || Object.keys(band).some((key) => !allowedBand.includes(key))
      || band.low?.unit !== "hz" || !Number.isFinite(band.low.value) || band.low.value <= 0
      || band.high?.unit !== "hz" || !Number.isFinite(band.high.value) || band.high.value <= band.low.value) {
      throw new AudioCodeError("INVALID_UNIT_VALUE", "duck band must be a finite positive ordered FrequencyBand");
    }
  }
  return Object.freeze({ amount: options.amount, attack, release, hold, detector, ...(band ? { band } : {}) });
}

/** Internal compiler view; deliberately absent from the package entry point. */
export function duckSpec(value: Bus): DuckSpec | undefined { return duckSpecs.get(value); }

interface WidthSpec {
  readonly amount: Mod<Norm>;
  readonly monoBelow?: Hz;
}

const widthSpecs = new WeakMap<Bus, WidthSpec>();

/** Internal compiler view; deliberately absent from the package entry point. */
export function widthSpec(value: Bus): WidthSpec | undefined { return widthSpecs.get(value); }

export function bus(options: { id: string; input: BusInput | readonly BusInput[]; gain?: Mod<DbGain>; pan?: Mod<Bipolar>; chain?: readonly Effect[] }): Bus {
  const inputs = Array.isArray(options.input) ? options.input : [options.input];
  if (options.chain !== undefined && !Array.isArray(options.chain)) {
    throw new AudioCodeError("INVALID_EFFECT", "bus chain must be an array of Effect values");
  }
  return new Bus(options.id, inputs, options.gain ?? dB(0), options.pan ?? bipolar(0), options.chain ?? []);
}

/** An explicit wet-return bus fed by a pre- or post-fader tap of another bus. */
export function send(options: SendOptions): Bus {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new AudioCodeError("INVALID_ROUTE", "send() requires an options object");
  }
  const allowed = ["id", "source", "level", "preFader", "chain", "gain", "pan"];
  const unknown = Object.keys(options).find((key) => !allowed.includes(key));
  if (unknown !== undefined) throw new AudioCodeError("INVALID_ROUTE", `send has an unknown field: ${unknown}`);
  if (!(options.source instanceof Bus)) {
    throw new AudioCodeError("UNPLACED_BUS_INPUT", "send source must be a Bus");
  }
  validateRouteValue(options.level, "db-gain", "send level");
  if (options.preFader !== undefined && typeof options.preFader !== "boolean") {
    throw new AudioCodeError("INVALID_ROUTE", "send preFader must be boolean");
  }
  if (!Array.isArray(options.chain)) {
    throw new AudioCodeError("INVALID_EFFECT", "send chain must be an array of Effect values");
  }
  const result = new Bus(
    options.id,
    [options.source],
    options.gain ?? dB(0),
    options.pan ?? bipolar(0),
    options.chain,
  );
  sendSpecs.set(result, Object.freeze({
    source: options.source,
    level: options.level,
    preFader: options.preFader ?? false,
  }));
  return result;
}

const authoredMasterIds = new WeakSet<Master>();
/** Internal compiler provenance; the default target name is not an authored ID. */
export function masterHasAuthoredId(value: Master): boolean { return authoredMasterIds.has(value); }

/** One explicit master target. Audible processing belongs on its input bus. */
export class Master {
  readonly input: Bus;
  readonly ceiling?: DbTP;
  readonly explicitId: string;
  readonly chain: readonly Effect[];

  constructor(input: Bus, chain: readonly Effect[], ceiling?: DbTP, explicitId?: string) {
    if (!(input instanceof Bus)) throw new AudioCodeError("UNROUTED_ARRANGEMENT_LAYER", "master input must be a Bus");
    if (ceiling !== undefined && (ceiling.unit !== "dbtp" || !Number.isFinite(ceiling.value))) {
      throw new AudioCodeError("INVALID_UNIT_VALUE", "master ceiling must be a finite DbTP");
    }
    if (!chain.every((effect) => effect instanceof Effect)) {
      throw new AudioCodeError("INVALID_EFFECT", "master chain entries must be Effect values");
    }
    validId(explicitId === undefined ? "master" : explicitId);
    if (explicitId !== undefined) authoredMasterIds.add(this);
    this.input = input;
    if (ceiling !== undefined) this.ceiling = ceiling;
    this.explicitId = explicitId === undefined ? "master" : explicitId;
    this.chain = Object.freeze([...chain]);
    Object.freeze(this);
  }

  id(name: string): Master { return new Master(this.input, this.chain, this.ceiling, name); }
}

export function master(options: { input: Bus; chain?: readonly Effect[]; ceiling?: DbTP }): Master {
  if (options.chain !== undefined && !Array.isArray(options.chain)) {
    throw new AudioCodeError("INVALID_EFFECT", "master chain must be an array of Effect values");
  }
  return new Master(options.input, options.chain ?? [], options.ceiling);
}
