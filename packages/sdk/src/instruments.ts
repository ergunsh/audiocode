import { semanticHash } from "./canonical.js";
import { Control, control, env, freeze, freezeInstrumentWithParameters, gain, impulse, lowerGraph, Materialization, mix, noise, PitchControl, registerInstrumentMaterializationSource, rel, saturate, saw, Signal, sine, square, svf12, tri, type FreezeOptions, type LoweredGraph, voiceEnvelope, voiceGate, voiceMetallicNoise, type Mod } from "./graph.js";
import { Buffer } from "./assets.js";
import { SourceBank, isAudioSource } from "./source-bank.js";
import { noteSpec, type Pitch } from "./notes.js";
import { graphAssetNames, materializationConsumesRootSeed, materializationSeed } from "./graph.js";
import { controlReleaseMs, parameterControl } from "./controls.js";
import { AudioCodeError, cents, dB, hz, ms, norm, octaves, q, type Cents, type DbFS, type DbGain, type Hz, type Ms, type Norm, type Octaves, type TimeRange, sec } from "./units.js";

type StealPolicy = "oldest" | "quietest" | "none";
const ID = /^[A-Za-z][A-Za-z0-9._-]{0,127}$/;

export interface InstrumentParameterDefinition<U = unknown> {
  readonly name: string;
  readonly unit?: string;
  readonly default: U;
  readonly min?: U;
  readonly max?: U;
}
export interface InstrumentParameterInfo<U = unknown> extends InstrumentParameterDefinition<U> { readonly path: string }
export interface VariantInfo {
  readonly name: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly measurements: Readonly<{
    readonly centroid?: Hz;
    readonly decay?: Ms;
    readonly peak?: DbFS;
    readonly loudness?: { readonly unit: "lufs"; readonly value: number };
    readonly crestFactor?: number;
  }>;
}
export interface InstrumentVariantPreset {
  readonly name: string;
  /** A complete record over the instrument's declared, renderable parameters. */
  readonly values: Readonly<Record<string, unknown>>;
  readonly measurements: VariantInfo["measurements"];
}
/**
 * The values an instrument factory builds its voice from.
 *
 * `P` is the declared parameter list, captured from the `parameters` literal by
 * `instrument()`, so `param("cutoff")` resolves its own unit from the
 * declaration and an undeclared name does not typecheck. Nothing has to name
 * the unit twice, which is what keeps the two copies from disagreeing. A
 * parameter list assembled elsewhere and passed in as a variable widens to the
 * loose default below; the name and unit are still checked, at build time with
 * a structured error, exactly as they are for a JavaScript caller.
 */
export interface VoiceContext<P extends readonly InstrumentParameterDefinition[] = readonly InstrumentParameterDefinition[]> {
  readonly note: PitchControl;
  readonly velocity: Control<Norm>;
  readonly gate: Control<Norm>;
  /** Reads a declared parameter during a voice. Unknown names are build errors. */
  param<N extends P[number]["name"]>(name: N): Control<Extract<P[number], { readonly name: N }>["default"]>;
}

interface SamplePlayerSpec {
  readonly sources: readonly (Buffer | Materialization)[];
  readonly addressing: "scalar" | "positional" | "named";
  readonly entryNames: readonly string[];
  readonly rootNote: Hz | null;
  readonly mode: "one-shot" | "gated";
  readonly interpolation: "sinc" | "linear";
  readonly region?: TimeRange;
  readonly loop?: Readonly<{range:TimeRange; crossfade:Ms}>;
}

interface InstrumentSpec {
  readonly samplePlayer?: SamplePlayerSpec;
  readonly voice: Signal;
  readonly ampEnvelope?: Control<Norm>;
  readonly parameters: readonly InstrumentParameterInfo[];
  readonly variants: readonly InstrumentVariantPreset[];
  readonly articulations: readonly string[];
  readonly maxVoices: number;
  readonly steal: StealPolicy;
  readonly chokeGroup?: string;
  readonly explicitId?: string;
  readonly randomStreamId?: string;
}

const hash = semanticHash;
function validateName(name: string, code: string): void { if (!ID.test(name)) throw new AudioCodeError(code, `invalid identifier: ${name}`); }
// A bound parameter is evaluated by the same control evaluator every other
// modulation goes through, so its unit has to be one the control graph carries.
const PARAMETER_UNITS = ["hz", "norm", "bipolar", "db-gain", "ms", "octaves", "ratio", "q", "dbfs", "scalar"];

function parameterUnit(value: unknown, name: string): string {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new AudioCodeError("INVALID_UNIT_VALUE", `parameter ${name} must be finite`);
    return "scalar";
  }
  const unit = (value as { readonly unit?: unknown } | null)?.unit;
  const number = (value as { readonly value?: unknown } | null)?.value;
  if (typeof unit !== "string" || typeof number !== "number" || !Number.isFinite(number)) {
    throw new AudioCodeError("INVALID_PARAMETER", `parameter ${name} must be a finite typed value`, { parameter: name });
  }
  return unit;
}

/** The number a declared or bound parameter value carries, whatever its unit. */
function parameterNumber(value: unknown): number {
  return typeof value === "number" ? value : (value as { readonly value: number }).value;
}

/**
 * Checks one value against a bindable parameter's declaration. Both a declared
 * default and a per-event `.set()` value go through here, so an event can never
 * bind something the instrument would have refused at declaration time.
 */
export function checkParameterValue(parameter: InstrumentParameterInfo, value: unknown): void {
  const unit = parameterUnit(value, parameter.name);
  if (unit !== parameter.unit) {
    throw new AudioCodeError("UNIT_MISMATCH", `parameter ${parameter.name} requires ${String(parameter.unit)}, got ${unit}`, { parameter: parameter.name });
  }
  const number = parameterNumber(value);
  if (parameter.min !== undefined && number < parameterNumber(parameter.min)) {
    throw new AudioCodeError("INVALID_UNIT_VALUE", `parameter ${parameter.name} is below its declared minimum`, { parameter: parameter.name });
  }
  if (parameter.max !== undefined && number > parameterNumber(parameter.max)) {
    throw new AudioCodeError("INVALID_UNIT_VALUE", `parameter ${parameter.name} is above its declared maximum`, { parameter: parameter.name });
  }
}

function frozenMaterializationParameters(
  instrumentValue: Instrument,
  values: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  if (values === null || typeof values !== "object" || Array.isArray(values)) {
    throw new AudioCodeError("INVALID_PARAMETER", "instrument freeze parameters must be an object");
  }
  const ownKeys = Reflect.ownKeys(values);
  if (ownKeys.some((key) => typeof key !== "string")) {
    throw new AudioCodeError("INVALID_PARAMETER", "instrument freeze parameter names must be strings");
  }
  const normalized: Record<string, unknown> = {};
  for (const name of (ownKeys as string[]).sort()) {
    const parameter = instrumentValue._spec.parameters.find((candidate) => candidate.name === name);
    if (!parameter) {
      throw new AudioCodeError("UNKNOWN_PARAM", `instrument does not declare parameter: ${name}`, { parameter: name });
    }
    const value = values[name];
    checkParameterValue(parameter, value);
    const frozen = typeof value === "number"
      ? (Object.is(value, -0) ? 0 : value)
      : (() => {
        const object = value as { readonly unit: string; readonly value: number };
        if (Object.keys(object).length !== 2) {
          throw new AudioCodeError("INVALID_PARAMETER", `parameter ${name} contains an unknown field`, { parameter: name });
        }
        return Object.freeze({ unit: object.unit, value: Object.is(object.value, -0) ? 0 : object.value });
      })();
    if (parameterNumber(frozen) !== parameterNumber(parameter.default)) normalized[name] = frozen;
  }
  return Object.freeze(normalized);
}

function frozenParameters(parameters: readonly InstrumentParameterDefinition[] | undefined, defaults: Readonly<Record<string, unknown>> | undefined): readonly InstrumentParameterInfo[] {
  const names = new Set<string>();
  const declared = Object.freeze((parameters ?? []).map((definition) => {
    validateName(definition.name, "INVALID_PARAMETER");
    if (names.has(definition.name)) throw new AudioCodeError("DUPLICATE_PARAMETER", `duplicate parameter: ${definition.name}`);
    names.add(definition.name);
    const value = defaults?.[definition.name] ?? definition.default;
    const unit = parameterUnit(value, definition.name);
    if (!PARAMETER_UNITS.includes(unit)) throw new AudioCodeError("INVALID_PARAMETER", `parameter ${definition.name} uses a unit the control graph cannot carry: ${unit}`, { parameter: definition.name });
    if (definition.unit !== undefined && definition.unit !== unit) throw new AudioCodeError("UNIT_MISMATCH", `parameter ${definition.name} declares ${definition.unit} but its default is ${unit}`, { parameter: definition.name });
    const info = Object.freeze({ ...definition, unit, default: value, path: `parameters.${definition.name}` });
    for (const bound of ["min", "max"] as const) {
      if (info[bound] !== undefined && parameterUnit(info[bound], definition.name) !== unit) {
        throw new AudioCodeError("UNIT_MISMATCH", `parameter ${definition.name} bounds must use ${unit}`, { parameter: definition.name });
      }
    }
    if (info.min !== undefined && info.max !== undefined && parameterNumber(info.min) > parameterNumber(info.max)) {
      throw new AudioCodeError("INVALID_PARAMETER", `parameter ${definition.name} declares min above max`, { parameter: definition.name });
    }
    checkParameterValue(info, value);
    return info;
  }).sort((a, b) => a.name.localeCompare(b.name)));
  for (const name of Object.keys(defaults ?? {})) {
    if (!names.has(name)) throw new AudioCodeError("UNKNOWN_PARAM", `default given for undeclared parameter: ${name}`, { parameter: name });
  }
  return declared;
}
function frozenArticulations(values: readonly string[] | undefined): readonly string[] {
  const unique = new Set<string>();
  for (const value of values ?? []) {
    if (!value || value.trim() !== value) throw new AudioCodeError("INVALID_ARTICULATION", "articulations must be non-empty trimmed strings");
    unique.add(value);
  }
  return Object.freeze([...unique].sort());
}

export class Instrument {
  readonly _spec: InstrumentSpec;
  constructor(spec: InstrumentSpec) {
    this._spec = Object.freeze({
      ...spec,
      parameters: Object.freeze([...spec.parameters]),
      variants: Object.freeze(spec.variants.map((variant) => Object.freeze({
        ...variant,
        values: Object.freeze({ ...variant.values }),
        measurements: Object.freeze({ ...variant.measurements }),
      }))),
      articulations: Object.freeze([...spec.articulations]),
    });
    registerInstrumentMaterializationSource(this);
    Object.freeze(this);
  }
  get explicitId(): string | undefined { return this._spec.explicitId; }
  id(name: string): Instrument { validateName(name, "INVALID_ID"); return new Instrument({ ...this._spec, explicitId: name }); }
  randomStream(name: string): Instrument { validateName(name, "INVALID_ID"); return new Instrument({ ...this._spec, randomStreamId: name }); }
  freeze(options: FreezeOptions): Materialization;
  freeze(params: Readonly<Record<string, unknown>>, options: FreezeOptions): Materialization;
  freeze(
    paramsOrOptions: FreezeOptions | Readonly<Record<string, unknown>>,
    maybeOptions?: FreezeOptions,
  ): Materialization {
    if (maybeOptions === undefined) return freeze(this, paramsOrOptions as FreezeOptions);
    return freezeInstrumentWithParameters(
      this,
      frozenMaterializationParameters(this, paramsOrOptions as Readonly<Record<string, unknown>>),
      maybeOptions,
    );
  }
  voices(count: number, options: { steal?: StealPolicy } = {}): Instrument {
    if (!Number.isSafeInteger(count) || count < 1) throw new AudioCodeError("INVALID_VOICE_COUNT", "voices must be a positive integer");
    return new Instrument({ ...this._spec, maxVoices: count, steal: options.steal ?? this._spec.steal });
  }
  chokeGroup(name: string): Instrument { validateName(name, "INVALID_CHOKE_GROUP"); return new Instrument({ ...this._spec, chokeGroup: name }); }
  expand(): LoweredGraph {
    const unresolved = Object.fromEntries(graphAssetNames(this._spec.voice).map((logicalName) => [logicalName,
      { templateHash: semanticHash({ kind: "unresolved-asset-v1", logicalName }) }]));
    return lowerGraph(this._spec.voice, "voice", unresolved);
  }
  parameters(): readonly InstrumentParameterInfo[] { return Object.freeze(this._spec.parameters.map((parameter) => Object.freeze({ ...parameter }))); }
  articulations(): readonly string[] { return this._spec.articulations; }
  /**
   * Seconds of amplitude tail after the last NoteOff. The render duration adds
   * this so a release is not chopped off; zero when the voice is hard-gated.
   */
  releaseSeconds(): number { return this._spec.samplePlayer?.mode === "one-shot" ? 0 : controlReleaseMs(this._spec.ampEnvelope) / 1000; }
  structuralHash(): string {
    return hash({
      graph: this.expand(),
      parameters: this._spec.parameters,
      ...(this._spec.variants.length === 0 ? {} : { variants: this._spec.variants.map(({ name, values }) => ({ name, values })) }),
      articulations: this._spec.articulations,
      maxVoices: this._spec.maxVoices,
      steal: this._spec.steal,
      chokeGroup: this._spec.chokeGroup,
      randomStreamId: this._spec.randomStreamId,
    });
  }
}

function withVariants(instrumentValue: Instrument, presets: readonly InstrumentVariantPreset[]): Instrument {
  const names = new Set<string>();
  const parameterNames = instrumentValue._spec.parameters.map((parameter) => parameter.name);
  const variants = presets.map((preset) => {
    validateName(preset.name, "UNKNOWN_VARIANT_NAME");
    if (!names.add(preset.name)) throw new AudioCodeError("INVALID_INSTRUMENT", `duplicate instrument variant: ${preset.name}`);
    const namesInPreset = Object.keys(preset.values).sort();
    if (namesInPreset.length !== parameterNames.length || namesInPreset.some((name, index) => name !== parameterNames[index])) {
      throw new AudioCodeError("INVALID_INSTRUMENT", `variant ${preset.name} must bind every declared parameter exactly once`, { variant: preset.name });
    }
    for (const parameter of instrumentValue._spec.parameters) checkParameterValue(parameter, preset.values[parameter.name]);
    return Object.freeze({ name: preset.name, values: Object.freeze({ ...preset.values }), measurements: Object.freeze({ ...preset.measurements }) });
  });
  return new Instrument({ ...instrumentValue._spec, variants: Object.freeze(variants) });
}

/** Resolves notation's stable index/name selector against one instrument. */
export function instrumentVariant(
  instrumentValue: Instrument,
  selector: { readonly kind: "index"; readonly index: number } | { readonly kind: "name"; readonly name: string },
): InstrumentVariantPreset {
  const preset = selector.kind === "index"
    ? instrumentValue._spec.variants[selector.index]
    : instrumentValue._spec.variants.find((candidate) => candidate.name === selector.name);
  if (!preset) {
    if (selector.kind === "index" || instrumentValue._spec.variants.length === 0) {
      throw new AudioCodeError("INVALID_VARIANT_INDEX", `instrument has no variant at index ${selector.kind === "index" ? selector.index : "for this selector"}`);
    }
    throw new AudioCodeError("UNKNOWN_VARIANT_NAME", `unknown instrument variant: ${selector.name}`, { variant: selector.name });
  }
  return preset;
}

function variantInfos(presets: readonly InstrumentVariantPreset[]): VariantInfo[] {
  return presets.map((preset) => ({
    name: preset.name,
    params: { ...preset.values },
    measurements: { ...preset.measurements },
  }));
}

/**
 * The parameter names some `rel-parameter` control in a lowered voice reads.
 * A declared parameter absent from this set is a knob wired to nothing: a
 * `.set()` on it would be accepted and change no sample, which is exactly the
 * silent no-op the binding kind exists to prevent.
 */
function parameterReads(graph: LoweredGraph): ReadonlySet<string> {
  const names = new Set<string>();
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) { for (const entry of value) visit(entry); return; }
    if (value === null || typeof value !== "object") return;
    const object = value as Record<string, unknown>;
    if (object.type === "rel-parameter") {
      const name = (object.parameters as Record<string, unknown> | undefined)?.name;
      if (typeof name === "string") names.add(name);
    }
    for (const entry of Object.values(object)) visit(entry);
  };
  for (const node of Object.values(graph.nodes)) visit(node.parameters);
  return names;
}

export function instrument<const P extends readonly InstrumentParameterDefinition[] = []>(
  factory: (context: VoiceContext<P>) => Signal,
  options: { mode?: "gated" | "one-shot"; articulations?: readonly string[]; ampEnvelope?: Control<Norm>; parameters?: P; defaults?: Readonly<Record<string, unknown>> } = {},
): Instrument {
  const parameters = frozenParameters(options.parameters, options.defaults);
  const context = Object.freeze({
    note: rel.note,
    velocity: rel.velocity,
    gate: rel.gate,
    param(name: string): Control<unknown> {
      const declared = parameters.find((parameter) => parameter.name === name);
      if (!declared) throw new AudioCodeError("UNKNOWN_PARAM", `instrument does not declare parameter: ${name}`, { parameter: name });
      return parameterControl(declared.name, declared.unit as string, declared.default);
    },
  }) as VoiceContext<P>;
  const voice = factory(context);
  if (!(voice instanceof Signal)) throw new AudioCodeError("INVALID_INSTRUMENT", "instrument factory must return a Signal");
  const ampEnvelope = options.ampEnvelope;
  if (ampEnvelope !== undefined && (!(ampEnvelope instanceof Control) || ampEnvelope._spec.type !== "adsr")) throw new AudioCodeError("UNSUPPORTED_ARCHITECTURE_OPTION", "ampEnvelope currently requires env.adsr; compose other amplitude controls with Signal.mul()");
  const declared = new Instrument({ voice: voiceGate(voice, ampEnvelope, undefined, options.mode), ...(ampEnvelope ? { ampEnvelope } : {}), parameters, variants: Object.freeze([]), articulations: frozenArticulations(options.articulations), maxVoices: 8, steal: "oldest" });
  if (parameters.length > 0) {
    const read = parameterReads(declared.expand());
    const unread = parameters.find((parameter) => !read.has(parameter.name));
    if (unread) {
      throw new AudioCodeError("INVALID_PARAMETER", `declared parameter is never read by the voice: ${unread.name}`, { parameter: unread.name });
    }
  }
  return declared;
}

type SubtractiveOscillator =
  | { readonly wave: "noise"; readonly level?: DbGain }
  | { readonly wave: "saw" | "square" | "triangle" | "sine" | "sub"; readonly detune?: Cents; readonly octave?: number; readonly level?: DbGain };
export interface SubtractiveOptions {
  readonly oscillators: readonly SubtractiveOscillator[];
  readonly filter?: {
    readonly type?: "svf12";
    readonly cutoff?: Mod<Hz>;
    readonly resonance?: Mod<Norm>;
    readonly envAmount?: Octaves;
    readonly keyTrack?: Norm;
  };
  readonly ampEnvelope?: Control<Norm>;
  readonly filterEnvelope?: Control<Norm>;
  readonly glide?: Ms;
}
function oscillator(wave: SubtractiveOscillator, note: PitchControl): Signal {
  if (wave.wave === "noise") return wave.level ? gain(noise(), wave.level) : noise();
  const transpose = (wave.octave ?? 0) * 12 + (wave.detune?.value ?? 0) / 100;
  const frequency = note.transpose(cents(transpose * 100));
  const source = wave.wave === "sub" ? sine(frequency.transpose(octaves(-1)))
      : wave.wave === "saw" ? saw(frequency)
        : wave.wave === "square" ? square(frequency)
          : wave.wave === "triangle" ? tri(frequency) : sine(frequency);
  return wave.level ? gain(source, wave.level) : source;
}
export function subtractive(options: SubtractiveOptions): Instrument {
  if (options.oscillators.length === 0) throw new AudioCodeError("INVALID_INSTRUMENT", "subtractive requires at least one oscillator");
  if (options.glide !== undefined && (options.glide?.unit !== "ms"
    || !Number.isFinite(options.glide.value) || options.glide.value < 0)) {
    throw new AudioCodeError("INVALID_UNIT_VALUE", "subtractive glide must be finite non-negative milliseconds");
  }
  if (options.filter?.type !== undefined && options.filter.type !== "svf12") throw new AudioCodeError("UNSUPPORTED_ARCHITECTURE_OPTION", "the current modulation slice supports the svf12 filter");
  if (options.filter?.keyTrack !== undefined && options.filter.keyTrack.value !== 0) throw new AudioCodeError("UNSUPPORTED_ARCHITECTURE_OPTION", "filter key tracking is not supported by this runtime profile");
  if (options.oscillators.some((oscillator) => oscillator.wave === "noise" && ("detune" in oscillator || "octave" in oscillator))) {
    throw new AudioCodeError("UNSUPPORTED_ARCHITECTURE_OPTION", "noise oscillators do not support detune or octave in this runtime profile");
  }
  const declared = instrument((context) => {
    let voice = mix(...options.oscillators.map((entry) => oscillator(entry, context.note)));
    if (options.filter) {
      let cutoff: Mod<Hz> = options.filter.cutoff ?? hz(20_000);
      if (options.filterEnvelope) {
        if (cutoff instanceof Control) throw new AudioCodeError("UNSUPPORTED_ARCHITECTURE_OPTION", "filterEnvelope with an already-modulated cutoff is ambiguous; compose one Control<Hz> explicitly");
        const top = cutoff.plus(options.filter.envAmount ?? octaves(0));
        cutoff = control.map(options.filterEnvelope, { input: [norm(0), norm(1)], output: [cutoff, top], curve: "exponential" });
      } else if (options.filter.envAmount !== undefined && options.filter.envAmount.value !== 0) {
        throw new AudioCodeError("UNSUPPORTED_ARCHITECTURE_OPTION", "filter envAmount requires filterEnvelope");
      }
      // An unspecified resonance stays at the Butterworth Q the filter has
      // always used, so adding the resonance parameter does not retune every
      // existing instrument. Asking for resonance maps norm(0..1) across
      // Q 0.5..20 exponentially, norm(0) being the critically damped end.
      const { resonance } = options.filter;
      const filterQ = resonance === undefined
        ? q(Math.SQRT1_2)
        : resonance instanceof Control
          ? control.map(resonance, { input: [norm(0), norm(1)], output: [q(0.5), q(20)], curve: "exponential" })
          : q(0.5 * (20 / 0.5) ** resonance.value);
      voice = svf12(voice, { mode: "lowpass", cutoff, q: filterQ });
    }
    return voice;
  }, options.ampEnvelope ? { ampEnvelope: options.ampEnvelope } : {});
  return options.glide && options.glide.value > 0
    ? new Instrument({ ...declared._spec, voice: voiceGate(declared._spec.voice._spec.inputs[0]!, options.ampEnvelope, ms(options.glide.value)) })
    : declared;
}

export interface PercussionOptions {
  readonly body?: { readonly type: "sine" | "triangle"; readonly tune: Hz; readonly decay?: Ms; readonly pitchEnvelope?: { readonly from: Octaves; readonly time: Ms }; readonly level?: Norm };
  readonly noise?: { readonly type: "white" | "pink" | "metallic"; readonly decay: Ms; readonly filter?: { readonly frequency: Hz }; readonly level?: Norm };
  readonly mix?: DbGain;
  readonly drive?: Norm;
  readonly click?: Norm;
}

/**
 * The same percussion shape with every slot open to a control. It is internal
 * because `perc()` is the declared public surface and takes plain values; the
 * archetypes below build their voices from this one so a declared parameter
 * reaches the slot directly.
 */
interface PercussionVoiceOptions {
  readonly body?: { readonly type: "sine" | "triangle"; readonly tune: Mod<Hz>; readonly decay?: Mod<Ms>; readonly pitchEnvelope?: { readonly from: Mod<Octaves>; readonly time: Mod<Ms> }; readonly level?: Mod<Norm> };
  readonly noise?: { readonly type: "white" | "pink" | "metallic"; readonly decay: Mod<Ms>; readonly filter?: { readonly frequency: Hz }; readonly level?: Mod<Norm> };
  readonly mix?: Mod<DbGain>;
  readonly drive?: Mod<Norm>;
  readonly click?: Mod<Norm>;
}

/** Scales a source by a level that may be a plain `Norm` or a control. */
function scale(signal: Signal, level: Mod<Norm>): Signal {
  return level instanceof Control ? signal.mul(level) : signal.mul(level.value);
}

/**
 * A level that can only ever be silent is worth omitting; one that is a
 * control cannot be read at build time, so the node stays and the control
 * decides. This is what lets an archetype's `drive` reach zero and mean it.
 */
function audible(level: Mod<Norm> | undefined): level is Mod<Norm> {
  return level !== undefined && (level instanceof Control || level.value > 0);
}

/**
 * The percussion voice signal, shared by `perc()` and every archetype built on
 * it. Each slot takes a plain value or a voice-constant control, so an
 * archetype declares its parameters once and wires them straight in.
 */
function percVoice(options: PercussionVoiceOptions): Signal {
  const sources: Signal[] = [];
  if (options.body) {
    const pitchEnvelope = options.body.pitchEnvelope;
    let body = options.body.type === "triangle"
      ? tri(options.body.tune, pitchEnvelope ? { voicePitchEnvelope: pitchEnvelope } : {})
      : sine(options.body.tune, pitchEnvelope ? { voicePitchEnvelope: pitchEnvelope } : {});
    if (options.body.decay) body = voiceEnvelope(body, options.body.decay);
    sources.push(options.body.level ? scale(body, options.body.level) : body);
  }
  if (options.noise) {
    let hiss: Signal = options.noise.type === "metallic" ? voiceMetallicNoise() : noise(options.noise.type === "pink" ? "pink" : "white");
    if (options.noise.filter) hiss = svf12(hiss, { mode: "lowpass", cutoff: options.noise.filter.frequency, q: q(Math.SQRT1_2) });
    hiss = voiceEnvelope(hiss, options.noise.decay);
    sources.push(options.noise.level ? scale(hiss, options.noise.level) : hiss);
  }
  if (audible(options.click)) sources.push(voiceEnvelope(scale(impulse(), options.click), ms(10)));
  let source = sources.length === 1 ? sources[0]! : mix(...sources);
  if (audible(options.drive)) source = saturate(source, options.drive);
  return options.mix ? gain(source, options.mix) : source;
}

export function perc(options: PercussionOptions): Instrument {
  if (!options.body && !options.noise) throw new AudioCodeError("INVALID_INSTRUMENT", "perc requires a body or noise source");
  if (options.body && options.body.type !== "sine" && options.body.type !== "triangle") throw new AudioCodeError("UNSUPPORTED_ARCHITECTURE_OPTION", "perc supports sine and triangle body types in this runtime profile");
  const rawNoise = options.noise?.filter as (PercussionOptions["noise"] extends { readonly filter?: infer T } ? T : never) & Record<string, unknown> | undefined;
  if (rawNoise && ("type" in rawNoise || "q" in rawNoise)) throw new AudioCodeError("UNSUPPORTED_ARCHITECTURE_OPTION", "perc supports only a static lowpass noise filter frequency in this runtime profile");
  return instrument(() => percVoice(options));
}

// Every archetype below declares its whole surface as bindable parameters and
// reads each one through `context.param()`. Nothing an archetype reports is
// metadata: a value it names can be rebound per event and is heard.
//
// The declared defaults are the normative v1 defaults; `defaults` carries what
// this call was constructed with, so `kick808({ tune: hz(48) })` moves the
// parameter's default rather than baking a number into the graph.

export interface Kick808Params { readonly tune: Hz; readonly decay: Ms; readonly pitchDrop: Octaves; readonly drive: Norm; readonly level: DbGain }
export interface Kick909Params { readonly tune: Hz; readonly decay: Ms; readonly click: Norm; readonly drive: Norm; readonly level: DbGain }
export interface Snare909Params { readonly tune: Hz; readonly decay: Ms; readonly noise: Norm; readonly tone: Norm; readonly level: DbGain }

const KICK808_VARIANTS = Object.freeze([
  { name: "tight-club", values: Object.freeze({ tune: hz(58), decay: ms(100), pitchDrop: octaves(2.8), drive: norm(0.12), level: dB(-6) }), measurements: Object.freeze({}) },
  { name: "long-boom", values: Object.freeze({ tune: hz(45), decay: ms(535), pitchDrop: octaves(2.8), drive: norm(0.05), level: dB(-7) }), measurements: Object.freeze({}) },
] satisfies readonly InstrumentVariantPreset[]);
const KICK909_VARIANTS = Object.freeze([
  { name: "tight-club", values: Object.freeze({ tune: hz(62), decay: ms(150), click: norm(0.55), drive: norm(0.20), level: dB(-6) }), measurements: Object.freeze({}) },
  { name: "deep-room", values: Object.freeze({ tune: hz(48), decay: ms(420), click: norm(0.18), drive: norm(0.10), level: dB(-7) }), measurements: Object.freeze({}) },
] satisfies readonly InstrumentVariantPreset[]);
const SNARE909_VARIANTS = Object.freeze([
  { name: "tight-club", values: Object.freeze({ tune: hz(205), decay: ms(145), noise: norm(0.58), tone: norm(0.72), level: dB(-8) }), measurements: Object.freeze({}) },
  { name: "wide-noise", values: Object.freeze({ tune: hz(165), decay: ms(360), noise: norm(0.88), tone: norm(0.32), level: dB(-9) }), measurements: Object.freeze({}) },
] satisfies readonly InstrumentVariantPreset[]);
const HAT_VARIANTS = Object.freeze([
  { name: "closed-bright", values: Object.freeze({ decay: ms(17), tone: norm(0.85) }), measurements: Object.freeze({}) },
  { name: "open-dark", values: Object.freeze({ decay: ms(180), tone: norm(0.38) }), measurements: Object.freeze({}) },
] satisfies readonly InstrumentVariantPreset[]);
const SUB_BASS_VARIANTS = Object.freeze([
  { name: "clean-sub", values: Object.freeze({ octave: octaves(-1), drive: norm(0) }), measurements: Object.freeze({}) },
  { name: "driven-sub", values: Object.freeze({ octave: octaves(-1), drive: norm(0.42) }), measurements: Object.freeze({}) },
] satisfies readonly InstrumentVariantPreset[]);

// Reference-calibrated compound pitch: a brief excitation plus body settling.
// Shape interpolates in decay milliseconds, not a presumed hardware knob scale.
const KICK808_DEPTH = Math.log2(1 + 298.950038 / 49.64);
export function kick808(options: Partial<Kick808Params> = {}): Instrument {
  const values = { tune: options.tune ?? hz(49.64), decay: options.decay ?? ms(220), pitchDrop: options.pitchDrop ?? octaves(KICK808_DEPTH), drive: options.drive ?? norm(0), level: options.level ?? dB(-6) };
  return withVariants(instrument((context) => {
    const decay = context.param("decay");
    const times = (a: number, b: number, c: number) =>
      control.map(decay.clamp(ms(18), ms(220)), { input: [ms(18), ms(220)], output: [ms(a), ms(b)] })
        .plus(control.map(decay.clamp(ms(220), ms(535)), { input: [ms(220), ms(535)], output: [ms(b), ms(c)] })).minus(ms(b));
    const weights = (a: number, b: number, c: number) =>
      control.map(decay.clamp(ms(18), ms(220)), { input: [ms(18), ms(220)], output: [norm(a), norm(b)] })
        .plus(control.map(decay.clamp(ms(220), ms(535)), { input: [ms(220), ms(535)], output: [norm(b), norm(c)] })).minus(norm(b));
    const body = sine(context.param("tune"), { voicePitchEnvelope: {
      from: context.param("pitchDrop"),
      components: [
        { weight: weights(273.992666 / 298.950038, 283.545948 / 298.950038, 271.140085 / 298.950038), time: times(2.7, 2.3, 2.5) },
        { weight: weights(11.123049 / 298.950038, 15.404090 / 298.950038, 6.099616 / 298.950038), time: times(21, 39, 30) },
        { weight: weights(0, 0, 6.980259 / 298.950038), time: ms(100) },
      ],
    } });
    return gain(saturate(voiceEnvelope(body, decay), context.param("drive")), context.param("level"));
  }, {
    mode: "one-shot",
    parameters: [
      { name: "tune", default: hz(49.64), min: hz(20), max: hz(200) },
      { name: "decay", default: ms(220), min: ms(5), max: ms(2000) },
      { name: "pitchDrop", default: octaves(KICK808_DEPTH), min: octaves(0), max: octaves(4) },
      { name: "drive", default: norm(0), min: norm(0), max: norm(1) },
      { name: "level", default: dB(-6) },
    ],
    defaults: values,
  }), KICK808_VARIANTS);
}

export namespace kick808 {
  export function variants(): VariantInfo[] { return variantInfos(KICK808_VARIANTS); }
  export function variant(name: string): Instrument {
    const preset = instrumentVariant(kick808(), { kind: "name", name });
    return kick808(preset.values as unknown as Partial<Kick808Params>);
  }
}

export function kick909(options: Partial<Kick909Params> = {}): Instrument {
  const values = { tune: options.tune ?? hz(55), decay: options.decay ?? ms(250), click: options.click ?? norm(0.35), drive: options.drive ?? norm(0.12), level: options.level ?? dB(-6) };
  return withVariants(instrument((context) => percVoice({
    body: { type: "sine", tune: context.param("tune"), decay: context.param("decay") },
    click: context.param("click"),
    drive: context.param("drive"),
    mix: context.param("level"),
  }), {
    parameters: [
      { name: "tune", default: hz(55), min: hz(1) },
      { name: "decay", default: ms(250), min: ms(1) },
      { name: "click", default: norm(0.35), min: norm(0), max: norm(1) },
      { name: "drive", default: norm(0.12), min: norm(0), max: norm(1) },
      { name: "level", default: dB(-6) },
    ],
    defaults: values,
  }), KICK909_VARIANTS);
}

export namespace kick909 {
  export function variants(): VariantInfo[] { return variantInfos(KICK909_VARIANTS); }
  export function variant(name: string): Instrument {
    const preset = instrumentVariant(kick909(), { kind: "name", name });
    return kick909(preset.values as unknown as Partial<Kick909Params>);
  }
}

export function snare909(options: Partial<Snare909Params> = {}): Instrument {
  const values = { tune: options.tune ?? hz(180), decay: options.decay ?? ms(220), noise: options.noise ?? norm(0.70), tone: options.tone ?? norm(0.50), level: options.level ?? dB(-8) };
  return withVariants(instrument((context) => percVoice({
    body: { type: "triangle", tune: context.param("tune"), decay: context.param("decay"), level: context.param("tone") },
    noise: { type: "white", decay: context.param("decay"), level: context.param("noise") },
    mix: context.param("level"),
  }), {
    parameters: [
      { name: "decay", default: ms(220), min: ms(1) },
      { name: "level", default: dB(-8) },
      { name: "noise", default: norm(0.70), min: norm(0), max: norm(1) },
      { name: "tone", default: norm(0.50), min: norm(0), max: norm(1) },
      { name: "tune", default: hz(180), min: hz(1) },
    ],
    defaults: values,
  }), SNARE909_VARIANTS);
}

export namespace snare909 {
  export function variants(): VariantInfo[] { return variantInfos(SNARE909_VARIANTS); }
  export function variant(name: string): Instrument {
    const preset = instrumentVariant(snare909(), { kind: "name", name });
    return snare909(preset.values as unknown as Partial<Snare909Params>);
  }
}

/** `open` selects decay/tone defaults; both controls remain bindable per event. */
export function hat(options: { open?: boolean; decay?: Ms; tone?: Norm } = {}): Instrument {
  const open = options.open ?? false;
  const decay = options.decay ?? ms(open ? 180 : 17);
  const tone = options.tone ?? norm(open ? 0.55 : 0.85);
  return withVariants(instrument(context => {
    const brightness = context.param("tone");
    const cutoff = control.map(brightness, {
      input: [norm(0), norm(1)], output: [hz(3500), hz(7000)],
    });
    // Six independent bandlimited clocks, fixed in Hz at every sample rate.
    const metal = mix(...[205.3, 304.4, 369.6, 522.7, 540, 800]
      .map(frequency => square(hz(frequency)))).mul(1 / 6);
    const highpass = (signal: Signal, frequency: number) => svf12(signal, {mode: "highpass", cutoff: hz(frequency), q: q(1.2)});
    const lowpass = (signal: Signal) => svf12(signal, {mode: "lowpass", cutoff, q: q(1)});
    const shimmer = highpass(svf12(metal, {mode: "bandpass", cutoff: hz(7000), q: q(2)}), 6200).mul(3.8);
    const air = highpass(noise("white").randomStream("hat-air"), 5500).mul(.16);
    const body = voiceEnvelope(lowpass(mix(shimmer, air)), context.param("decay"));
    const stick = voiceEnvelope(lowpass(highpass(noise("white").randomStream("hat-stick"), 4200)), ms(3)).mul(.12);
    const attack = env.curve([{at: ms(0), value: norm(0)}, {at: ms(.6), value: norm(1)}]);
    return mix(body, stick).mul(attack).mul(.3);
  }, {
    mode: "one-shot",
    parameters: [
      {name: "decay", default: ms(17), min: ms(1)},
      {name: "tone", default: norm(.85), min: norm(0), max: norm(1)},
    ],
    defaults: {decay, tone},
  }), HAT_VARIANTS);
}

export namespace hat {
  export function variants(): VariantInfo[] { return variantInfos(HAT_VARIANTS); }
  export function variant(name: string): Instrument {
    const preset = instrumentVariant(hat(), { kind: "name", name });
    return hat(preset.values as { decay: Ms; tone: Norm });
  }
}

/**
 * `wave` selects the graph shape rather than a value, so it is a construction
 * option and not a parameter; `octave` and `drive` are both read per voice and
 * can be rebound per event.
 */
export interface SubBassParams { readonly wave: "sine" | "triangle"; readonly octave: number; readonly drive: Norm }
export function subBass(options: Partial<SubBassParams> = {}): Instrument {
  const wave = options.wave ?? "sine";
  const values = { octave: octaves(options.octave ?? -1), drive: options.drive ?? norm(0) };
  return withVariants(instrument((context) => {
    const frequency = context.note.transpose(context.param("octave"));
    // The saturator is always in the graph, because `drive` is bindable and a
    // node that appeared only for some values would make `.set("drive", ...)`
    // audible on some events and inert on others. At zero drive the shaper is
    // exactly the identity, so this costs the undriven voice nothing.
    return saturate(wave === "sine" ? sine(frequency) : tri(frequency), context.param("drive"));
  }, {
    parameters: [
      { name: "drive", default: norm(0), min: norm(0), max: norm(1) },
      { name: "octave", default: octaves(-1), min: octaves(-4), max: octaves(4) },
    ],
    defaults: values,
  }), SUB_BASS_VARIANTS);
}

export namespace subBass {
  export function variants(): VariantInfo[] { return variantInfos(SUB_BASS_VARIANTS); }
  export function variant(name: string): Instrument {
    const preset = instrumentVariant(subBass(), { kind: "name", name });
    const octave = preset.values.octave as Octaves;
    return subBass({ octave: octave.value, drive: preset.values.drive as Norm });
  }
}

/** A sample instrument using the same voice allocator as synthesis. */
export function player(
  source: Buffer | Materialization | SourceBank,
  options: { rootNote?: Pitch | Hz; mode?: "one-shot" | "gated"; interpolation?: "linear" | "sinc"; region?:TimeRange; ampEnvelope?:Control<Norm>; loop?:{range:TimeRange; crossfade?:Ms} } = {},
): Instrument {
  if (options === null || typeof options !== "object" || Array.isArray(options)
    || Reflect.ownKeys(options).some((key) => typeof key !== "string" || !["rootNote", "mode", "interpolation", "region", "loop", "ampEnvelope"].includes(key))) {
    throw new AudioCodeError("INVALID_INSTRUMENT", "player options contain an unsupported field");
  }
  const sources = source instanceof SourceBank ? source._sources : [source];
  if (sources.length === 0 || sources.length > 4096 || !sources.every(isAudioSource)) {
    throw new AudioCodeError("UNSUPPORTED_SOURCE", "player requires AudioSources or a bank containing only AudioSources");
  }
  const mode = options.mode === undefined ? "one-shot" : options.mode;
  const interpolation = options.interpolation === undefined ? "sinc" : options.interpolation;
  if (mode !== "one-shot" && mode !== "gated") throw new AudioCodeError("INVALID_INSTRUMENT", "player mode must be one-shot or gated");
  if (interpolation !== "sinc" && interpolation !== "linear") throw new AudioCodeError("INVALID_INSTRUMENT", "player interpolation must be sinc or linear");
  let rootNote: Hz | null = null;
  if (options.rootNote !== undefined) {
    const authored = options.rootNote;
    const frequency = (authored as Hz)?.unit === "hz" ? (authored as Hz).value : noteSpec(authored as Pitch).pitch.frequency.value;
    if (typeof frequency !== "number" || !Number.isFinite(frequency) || !Number.isFinite(Math.fround(frequency)) || Math.fround(frequency) <= 0) {
      throw new AudioCodeError("INVALID_PITCH", "player rootNote must be positive finite engine-representable Hz");
    }
    rootNote = hz(frequency);
  }
  const range = (value: TimeRange): TimeRange => {
    if (!value || typeof value !== "object" || value.kind !== "time-range"
      || Reflect.ownKeys(value).some(key => typeof key !== "string" || !["kind","start","end"].includes(key))
      || value.start?.unit !== "seconds" || value.end?.unit !== "seconds"
      || !Number.isFinite(value.start.value) || !Number.isFinite(value.end.value)
      || value.start.value < 0 || value.end.value <= value.start.value) {
      throw new AudioCodeError("INVALID_TIME_RANGE","player source ranges require finite nonempty seconds ranges");
    }
    return sec(value.start.value,value.end.value);
  };
  const region = options.region === undefined ? undefined : range(options.region);
  let loop: SamplePlayerSpec["loop"];
  if (options.loop !== undefined) {
    if (mode !== "gated" || !options.loop || typeof options.loop !== "object" || Array.isArray(options.loop)
      || Reflect.ownKeys(options.loop).some(key => typeof key !== "string" || !["range","crossfade"].includes(key))) {
      throw new AudioCodeError("INVALID_INSTRUMENT","player loop requires gated mode, range and optional crossfade");
    }
    const loopRange = range(options.loop.range), fade = options.loop.crossfade === undefined ? ms(0) : options.loop.crossfade;
    if (fade?.unit !== "ms" || !Number.isFinite(fade.value) || fade.value < 0) {
      throw new AudioCodeError("INVALID_TIME_RANGE","player crossfade must be finite nonnegative Ms");
    }
    loop = Object.freeze({range:loopRange,crossfade:ms(fade.value)});
  }
  const ampEnvelope = options.ampEnvelope;
  if (ampEnvelope !== undefined && (!(ampEnvelope instanceof Control) || ampEnvelope._spec?.type !== "adsr"))
    throw new AudioCodeError("UNSUPPORTED_ARCHITECTURE_OPTION","player ampEnvelope requires env.adsr");
  const spec: SamplePlayerSpec = Object.freeze({ sources: Object.freeze([...sources]) as readonly (Buffer | Materialization)[],
    addressing: source instanceof SourceBank ? source.addressing : "scalar",
    entryNames: source instanceof SourceBank ? source.entryNames : Object.freeze([]), rootNote, mode, interpolation,
    ...(region ? {region} : {}), ...(loop ? {loop} : {}) });
  const seeded = spec.sources.some((source) => source instanceof Materialization
    && materializationSeed(source) === "inherit" && materializationConsumesRootSeed(source));
  const voice = voiceGate(new Signal({ type: "voice-sample-player", parameters: { ...spec }, inputs: [], ...(seeded ? { seeded: true } : {}) }), ampEnvelope);
  return new Instrument({ voice, samplePlayer: spec, ...(ampEnvelope ? {ampEnvelope} : {}), parameters: Object.freeze([]), variants: Object.freeze([]),
    articulations: Object.freeze([]), maxVoices: 8, steal: "oldest" });
}
