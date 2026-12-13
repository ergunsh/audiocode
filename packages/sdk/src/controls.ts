import { lowerPatternControl, type PatternControlContext } from "./pattern-control.js";
import { semanticHash } from "./canonical.js";
import type {
  Bars, Beats, Bipolar, Cents, Hz, Ms, Norm, Octaves, Semitones, Unit,
} from "./units.js";
import { AudioCodeError } from "./units.js";

export type ControlScope = "project" | "voice";
type AuthoredScope = ControlScope | "context" | "constant";

export type ControlKind =
  | "pattern" | "pattern-curve" | "constant" | "curve" | "exp" | "adsr"
  | "rel-note" | "rel-velocity" | "rel-gate" | "rel-parameter" | "transpose"
  | "plus" | "minus" | "times" | "clamp" | "map" | "lfo"
  | "random-unipolar" | "random-bipolar" | "sample-hold" | "random-walk" | "lfo-rate";

interface ControlSpec {
  readonly type: ControlKind;
  readonly unit: string;
  readonly scope: AuthoredScope;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly inputs: readonly Control<unknown>[];
  readonly randomStreamId?: string;
  readonly inherentVoice?: boolean;
  readonly inherentProject?: boolean;
}

export interface CanonicalControl {
  readonly type: ControlKind;
  readonly unit: string;
  readonly scope: ControlScope;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly inputs: readonly CanonicalControl[];
  readonly structuralHash: string;
}

export interface ModulatedParameter {
  readonly kind: "control-v1";
  readonly control: CanonicalControl;
}

function unitName(value: unknown, parameter = "control value"): string {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new AudioCodeError("INVALID_UNIT_VALUE", `${parameter} must be finite`);
    return "scalar";
  }
  const unit = (value as { readonly unit?: unknown } | null)?.unit;
  const number = (value as { readonly value?: unknown } | null)?.value;
  if (typeof unit !== "string" || typeof number !== "number" || !Number.isFinite(number)) {
    throw new AudioCodeError("INVALID_CONTROL", `${parameter} must be a finite unit value`);
  }
  return unit;
}

function unitNumber(value: unknown, parameter: string): number {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new AudioCodeError("INVALID_UNIT_VALUE", `${parameter} must be finite`);
    return Object.is(value, -0) ? 0 : value;
  }
  unitName(value, parameter);
  return (value as Unit<string>).value;
}

function controlFor<U>(value: U | Control<U>, expectedUnit: string): Control<U> {
  if (value instanceof Control) {
    if (value.unit !== expectedUnit) throw new AudioCodeError("UNIT_MISMATCH", `control units differ: ${expectedUnit} and ${value.unit}`);
    return value;
  }
  if (unitName(value) !== expectedUnit) throw new AudioCodeError("UNIT_MISMATCH", `control value must use ${expectedUnit}`);
  return new Control<U>({ type: "constant", unit: expectedUnit, scope: "constant", parameters: { value }, inputs: [] });
}

export class Control<U> {
  readonly _spec: ControlSpec;
  constructor(spec: ControlSpec) {
    this._spec = Object.freeze({ ...spec, parameters: Object.freeze({ ...spec.parameters }), inputs: Object.freeze([...spec.inputs]) });
    Object.freeze(this);
  }
  get unit(): string { return this._spec.unit; }
  plus(other: U | Control<U>): Control<U> {
    return new Control({ type: "plus", unit: this.unit, scope: "context", parameters: {}, inputs: [this, controlFor(other, this.unit)] });
  }
  minus(other: U | Control<U>): Control<U> {
    return new Control({ type: "minus", unit: this.unit, scope: "context", parameters: {}, inputs: [this, controlFor(other, this.unit)] });
  }
  times(value: number): Control<U> {
    if (!Number.isFinite(value)) throw new AudioCodeError("INVALID_UNIT_VALUE", "control multiplier must be finite");
    return new Control({ type: "times", unit: this.unit, scope: "context", parameters: { value: Object.is(value, -0) ? 0 : value }, inputs: [this] });
  }
  clamp(lo: U, hi: U): Control<U> {
    if (unitName(lo, "clamp lo") !== this.unit || unitName(hi, "clamp hi") !== this.unit) throw new AudioCodeError("UNIT_MISMATCH", `clamp endpoints must use ${this.unit}`);
    const loValue = unitNumber(lo, "clamp lo");
    const hiValue = unitNumber(hi, "clamp hi");
    if (loValue > hiValue) throw new AudioCodeError("INVALID_CONTROL", "clamp lo must not exceed hi");
    return new Control({ type: "clamp", unit: this.unit, scope: "context", parameters: { lo, hi }, inputs: [this] });
  }
  scope(scope: ControlScope): Control<U> {
    if (this._spec.inherentProject && scope !== "project") throw new AudioCodeError("INVALID_CONTROL_SCOPE", "pattern controls are inherently project-scoped");
    if (this._spec.inherentVoice && scope !== "voice") throw new AudioCodeError("INVALID_CONTROL_SCOPE", `${this._spec.type} is inherently voice-scoped`);
    return new Control({ ...this._spec, scope });
  }
}

export class SeededControl<U> extends Control<U> {
  randomStream(id: string): SeededControl<U> {
    if (typeof id !== "string" || !/^[A-Za-z][A-Za-z0-9._-]{0,127}$/.test(id)) {
      throw new AudioCodeError("INVALID_ID", "random stream ID must begin with a letter and contain at most 128 letters, digits, dots, underscores or hyphens");
    }
    return new SeededControl({...this._spec, randomStreamId: id});
  }
  override scope(scope: ControlScope): SeededControl<U> {
    return new SeededControl({...super.scope(scope)._spec});
  }
}

const STOCHASTIC_TYPES = new Set<ControlKind>(["random-unipolar", "random-bipolar", "sample-hold", "random-walk"]);
export function consumesControlSeed(value: unknown): boolean {
  if (value instanceof Control) return (STOCHASTIC_TYPES.has(value._spec.type) && value._spec.parameters.seed === null)
    || value._spec.inputs.some(consumesControlSeed);
  if (Array.isArray(value)) return value.some(consumesControlSeed);
  if (value !== null && typeof value === "object") return Object.values(value).some(consumesControlSeed);
  return false;
}

export class PitchControl extends Control<Hz> {
  constructor(spec: ControlSpec = { type: "rel-note", unit: "hz", scope: "voice", parameters: {}, inputs: [], inherentVoice: true }) { super(spec); }
  /**
   * Transposes by a fixed interval, or by a `Control<Octaves>` when the amount
   * is itself modulated — which is what lets an instrument expose its octave as
   * a declared parameter. A modulated offset is carried as a second input
   * rather than as a parameter, so it composes like every other control.
   */
  transpose(offset: Octaves | Semitones | Cents | Control<Octaves>): PitchControl {
    if (offset instanceof Control) {
      if (offset.unit !== "octaves") throw new AudioCodeError("UNIT_MISMATCH", "a modulated transpose offset must yield octaves");
      return new PitchControl({ type: "transpose", unit: "hz", scope: "context", parameters: {}, inputs: [this, offset] });
    }
    return new PitchControl({ type: "transpose", unit: "hz", scope: "context", parameters: { offset }, inputs: [this] });
  }
  override scope(scope: ControlScope): PitchControl {
    if (this._spec.inherentProject && scope !== "project") throw new AudioCodeError("INVALID_CONTROL_SCOPE", "pattern controls are inherently project-scoped");
    if (this._spec.inherentVoice && scope !== "voice") throw new AudioCodeError("INVALID_CONTROL_SCOPE", `${this._spec.type} is inherently voice-scoped`);
    return new PitchControl({ ...this._spec, scope });
  }
}

export type Mod<U> = U | Control<U>;

/**
 * The control types whose value cannot change during one voice. Everything
 * here is either a literal, a read of something the note fixes at NoteOn, or
 * arithmetic over those; `adsr`, `exp`, `curve`, `lfo`, and `rel-gate` are
 * absent because each of them moves while the voice sounds.
 */
const VOICE_CONSTANT_TYPES: ReadonlySet<ControlKind> = new Set<ControlKind>([
  "constant", "rel-parameter", "rel-note", "rel-velocity", "random-unipolar", "random-bipolar",
  "transpose", "plus", "minus", "times", "clamp", "map",
]);

/**
 * Refuses a control whose value moves during a voice, for the template slots
 * that resolve exactly once at NoteOn. Accepting one there would take only its
 * value at NoteOn and silently ignore the rest of its motion — precisely the
 * inaudible binding this surface exists to prevent — so the offending control
 * is refused by name.
 */
export function assertVoiceConstant(root: Control<unknown>, what: string): void {
  const visit = (node: Control<unknown>): void => {
    if (!VOICE_CONSTANT_TYPES.has(node._spec.type)) {
      throw new AudioCodeError(
        "UNSUPPORTED_ARCHITECTURE_OPTION",
        `${what} is resolved once at NoteOn, so it must be voice-constant; ${node._spec.type} changes while the voice sounds`,
      );
    }
    for (const input of node._spec.inputs) visit(input);
  };
  visit(root);
}

function effectiveScope(root: Control<unknown>, context: ControlScope): ControlScope {
  const scopes = new Set<ControlScope>();
  let hasRelative = false;
  const visit = (control: Control<unknown>): void => {
    if (control._spec.scope === "project" || control._spec.scope === "voice") scopes.add(control._spec.scope);
    if (["rel-note", "rel-velocity", "rel-gate", "rel-parameter"].includes(control._spec.type)) hasRelative = true;
    for (const input of control._spec.inputs) visit(input);
  };
  visit(root);
  if (scopes.size > 1) throw new AudioCodeError("INVALID_CONTROL_SCOPE", "one control tree cannot mix project and voice scopes");
  const scope = scopes.values().next().value as ControlScope | undefined ?? context;
  if (scope === "voice" && context === "project") {
    throw new AudioCodeError(hasRelative ? "UNBOUND_RELATIVE_CONTROL" : "UNBOUND_VOICE_CONTROL", "voice-scoped control used outside an instrument voice graph");
  }
  return scope;
}

export function lowerControl<U>(root: Control<U>, context: ControlScope, patternContext?: Partial<PatternControlContext>, parameterPath = "control"): CanonicalControl {
  const scope = effectiveScope(root as Control<unknown>, context);
  const lower = (control: Control<unknown>, path: string): CanonicalControl => {
    const inputs = control._spec.inputs.map((input, index) => lower(input, `${path}.input.${index}`));
    if (inputs.some((input) => input.scope !== scope)) throw new AudioCodeError("INVALID_CONTROL_SCOPE", "control inputs must share one resolved scope");
    if (control._spec.type === "pattern" && (!patternContext?.durationBeats || patternContext.bpm === undefined || scope !== "project")) {
      throw new AudioCodeError("INVALID_CONTROL_SCOPE", "pattern controls require a finite project arrangement consumer");
    }
    const type = control._spec.type === "pattern" ? "pattern-curve" : control._spec.type;
    let parameters = control._spec.type === "pattern"
      ? lowerPatternControl(control._spec.parameters, control.unit, patternContext as PatternControlContext) : control._spec.parameters;
    if (STOCHASTIC_TYPES.has(type)) parameters = Object.freeze({...parameters, randomStreamId: control._spec.randomStreamId ?? `control-${semanticHash(path).slice(7)}`});
    if (((["lfo", "sample-hold", "random-walk"].includes(type) && (parameters.rate as Unit<string>).unit !== "hz") || (type === "lfo-rate" && parameters.rateUnit !== "hz")) && patternContext?.tempoMap && patternContext.meterMap) {
      parameters = Object.freeze({...parameters, clock: Object.freeze({tempoMap: patternContext.tempoMap, meterMap: patternContext.meterMap})});
    }
    const semantic = { type, unit: control._spec.unit, scope, parameters, inputHashes: inputs.map((input) => input.structuralHash) };
    return Object.freeze({
      type,
      unit: control._spec.unit,
      scope,
      parameters,
      inputs: Object.freeze(inputs),
      structuralHash: semanticHash(semantic),
    });
  };
  return lower(root as Control<unknown>, parameterPath);
}

export function lowerModulated(value: unknown, context: ControlScope, patternContext?: Partial<PatternControlContext>, parameterPath = "control"): unknown {
  if (value instanceof Control) return Object.freeze({ kind: "control-v1" as const, control: lowerControl(value, context, patternContext, parameterPath) });
  if (Array.isArray(value)) return Object.freeze(value.map((entry, index) => lowerModulated(entry, context, patternContext, `${parameterPath}.${index}`)));
  if (value !== null && typeof value === "object") {
    const object = value as Record<string, unknown>;
    // Unit values are already canonical leaves and must not be recursively copied.
    if (typeof object.unit === "string" && typeof object.value === "number") return value;
    return Object.freeze(Object.fromEntries(Object.entries(object).map(([key, entry]) => [key, lowerModulated(entry, context, patternContext, `${parameterPath}.${key}`)])));
  }
  return value;
}

export function controlReleaseMs(control: Control<Norm> | undefined): number {
  if (!control || control._spec.type !== "adsr") return 0;
  return (control._spec.parameters.release as Ms).value;
}

export const rel = Object.freeze({
  note: new PitchControl(),
  velocity: new Control<Norm>({ type: "rel-velocity", unit: "norm", scope: "voice", parameters: {}, inputs: [], inherentVoice: true }),
  gate: new Control<Norm>({ type: "rel-gate", unit: "norm", scope: "voice", parameters: {}, inputs: [], inherentVoice: true }),
});

/**
 * A voice-scoped read of one declared instrument parameter. The declared
 * default travels inside the control, so an event that does not rebind the
 * parameter resolves without a second lookup and native validation can check
 * the two declarations against each other.
 */
export function parameterControl<U>(name: string, unit: string, value: U): Control<U> {
  return new Control<U>({ type: "rel-parameter", unit, scope: "voice", inherentVoice: true, parameters: { name, default: value }, inputs: [] });
}

export const env = Object.freeze({
  adsr(options: { attack: Ms; decay: Ms; sustain: Norm; release: Ms; curve?: "linear" | "exponential" }): Control<Norm> {
    for (const [name, value] of [["attack", options.attack], ["decay", options.decay], ["release", options.release]] as const) {
      if (value?.unit !== "ms" || value.value < 0) throw new AudioCodeError("INVALID_CONTROL", `adsr ${name} must be a non-negative Ms`);
    }
    if (options.sustain?.unit !== "norm") throw new AudioCodeError("INVALID_CONTROL", "adsr sustain must be a Norm");
    return new Control({ type: "adsr", unit: "norm", scope: "voice", inherentVoice: true, parameters: { ...options, curve: options.curve ?? "exponential" }, inputs: [] });
  },
  exp(options: { from: Norm; to: Norm; time: Ms }): Control<Norm> {
    if (unitName(options.from, "exp from") !== "norm" || unitName(options.to, "exp to") !== "norm" || unitName(options.time, "exp time") !== "ms") throw new AudioCodeError("UNIT_MISMATCH", "exp requires Norm endpoints and an Ms time");
    if (options.time.value < 0) throw new AudioCodeError("INVALID_CONTROL", "exp time must be non-negative");
    return new Control({ type: "exp", unit: "norm", scope: "voice", inherentVoice: true, parameters: options, inputs: [] });
  },
  curve<U>(points: Array<{ at: Ms; value: U }>, options: { interpolation?: "linear" | "exponential" | "step"; scope?: ControlScope } = {}): Control<U> {
    if (points.length === 0) throw new AudioCodeError("INVALID_CONTROL", "curve requires at least one point");
    const unit = unitName(points[0]!.value, "curve value");
    let previous = -Infinity;
    for (const point of points) {
      if (point.at.value < 0 || point.at.value < previous) throw new AudioCodeError("INVALID_CONTROL", "curve times must be non-negative and ordered");
      if (unitName(point.value, "curve value") !== unit) throw new AudioCodeError("UNIT_MISMATCH", "curve values must share one unit");
      previous = point.at.value;
    }
    return new Control({ type: "curve", unit, scope: options.scope ?? "voice", parameters: { points: Object.freeze([...points]), interpolation: options.interpolation ?? "linear" }, inputs: [], inherentVoice: options.scope !== "project" });
  },
});

export const control = Object.freeze({
  constant<U>(value: U): Control<U> {
    return new Control({ type: "constant", unit: unitName(value), scope: "constant", parameters: { value }, inputs: [] });
  },
  map<U, V>(source: Control<U>, mapping: { input: readonly [U, U]; output: readonly [V, V]; curve?: "linear" | "exponential" }): Control<V> {
    const inputUnit = unitName(mapping.input[0], "mapping input");
    const outputUnit = unitName(mapping.output[0], "mapping output");
    if (source.unit !== inputUnit || unitName(mapping.input[1]) !== inputUnit) throw new AudioCodeError("UNIT_MISMATCH", "mapping input range must match the source unit");
    if (unitName(mapping.output[1]) !== outputUnit) throw new AudioCodeError("UNIT_MISMATCH", "mapping output range must share one unit");
    return new Control<V>({ type: "map", unit: outputUnit, scope: "context", parameters: { input: mapping.input, output: mapping.output, curve: mapping.curve ?? "linear" }, inputs: [source] });
  },
});

function lfoControl(shape: "sine" | "triangle" | "saw" | "square", rate: Hz | Beats | Bars | Control<Hz> | Control<Beats> | Control<Bars>, width?: Norm): Control<Bipolar> {
  if (rate instanceof Control) {
    if (!["hz", "beats", "bars"].includes(rate.unit)) throw new AudioCodeError("UNIT_MISMATCH", "LFO rate requires Hz, Beats or Bars");
    if (rate._spec.type === "constant") {
      const value = lfoControl(shape, rate._spec.parameters.value as Hz | Beats | Bars, width);
      return rate._spec.scope === "project" || rate._spec.scope === "voice" ? value.scope(rate._spec.scope) : value;
    }
    if (width !== undefined && (unitName(width, "lfo width") !== "norm" || width.value < 0 || width.value > 1)) throw new AudioCodeError("INVALID_CONTROL", "lfo width must be within 0..=1");
    return new Control({type:"lfo-rate", unit:"bipolar", scope:"context", parameters:{shape,rateUnit:rate.unit,algorithm:"phase-integral-v1",...(width ? {width} : {})},inputs:[rate]});
  }
  if (!["hz", "beats", "bars"].includes(unitName(rate, "lfo rate"))) throw new AudioCodeError("UNIT_MISMATCH", "LFO rate requires Hz, Beats or Bars");
  if (rate.value <= 0) throw new AudioCodeError("INVALID_CONTROL", "lfo rate must be positive");
  if (width !== undefined && (unitName(width, "lfo width") !== "norm" || width.value < 0 || width.value > 1)) throw new AudioCodeError("INVALID_CONTROL", "lfo width must be within 0..=1");
  return new Control({ type: "lfo", unit: "bipolar", scope: "context", parameters: { shape, rate, ...(width ? { width } : {}) }, inputs: [] });
}

export interface StochasticOptions {
  readonly seed?: number;
  readonly interpolation?: "step" | "linear" | "smooth";
}
function stochastic<U>(type: ControlKind, unit: string, seed: number | undefined,
  motion?: {rate: Hz | Beats | Bars; interpolation?: StochasticOptions["interpolation"]; step?: Norm}): SeededControl<U> {
  if (seed !== undefined && !Number.isSafeInteger(seed)) throw new AudioCodeError("INVALID_SEED", "stochastic seed must be a safe integer");
  if (motion) {
    if (!["hz", "beats", "bars"].includes(unitName(motion.rate)) || motion.rate.value <= 0) throw new AudioCodeError("INVALID_CONTROL", "stochastic rate must be positive Hz, Beats or Bars");
    if (motion.interpolation !== undefined && !["step", "linear", "smooth"].includes(motion.interpolation)) throw new AudioCodeError("INVALID_CONTROL", "stochastic interpolation must be step, linear or smooth");
    if (type === "random-walk" && (unitName(motion.step) !== "norm" || motion.step!.value < 0 || motion.step!.value > 1)) throw new AudioCodeError("INVALID_CONTROL", "walk step must be a Norm within 0..=1");
  }
  return new SeededControl({type, unit, scope:"context", inputs:[], parameters:{
    algorithm:"stochastic-control-v1", seed:seed ?? null,
    ...(motion ? {rate:motion.rate, interpolation:motion.interpolation ?? "step", ...(motion.step ? {step:motion.step} : {})} : {}),
  }});
}
export const rand = Object.freeze({
  unipolar: (seed?: number): SeededControl<Norm> => stochastic("random-unipolar", "norm", seed),
  bipolar: (seed?: number): SeededControl<Bipolar> => stochastic("random-bipolar", "bipolar", seed),
  walk: (options: StochasticOptions & {readonly rate: Hz | Beats | Bars; readonly step: Norm}): SeededControl<Bipolar> => stochastic("random-walk", "bipolar", options.seed, options),
});

export const lfo = Object.freeze({
  sampleHold: (rate: Hz | Beats | Bars, options: StochasticOptions = {}): SeededControl<Bipolar> => stochastic("sample-hold", "bipolar", options.seed, {rate, ...options}),
  sine: (rate: Hz | Beats | Bars | Control<Hz> | Control<Beats> | Control<Bars>): Control<Bipolar> => lfoControl("sine", rate),
  triangle: (rate: Hz | Beats | Bars | Control<Hz> | Control<Beats> | Control<Bars>): Control<Bipolar> => lfoControl("triangle", rate),
  saw: (rate: Hz | Beats | Bars | Control<Hz> | Control<Beats> | Control<Bars>): Control<Bipolar> => lfoControl("saw", rate),
  square: (rate: Hz | Beats | Bars | Control<Hz> | Control<Beats> | Control<Bars>, width?: Norm): Control<Bipolar> => lfoControl("square", rate, width),
});
