import { validSpec, validValues, type CanvasPanel, type NativeControl as Widget } from "./canvas.js";
import { Control, type Mod } from "./controls.js";
import { Effect, effectSpec, makeWasmEffect } from "./mix.js";
import type { AudioProject, AuditionCanvas } from "./project.js";
import { AudioCodeError, dB, hz, ms, norm, type DbGain, type Hz, type Ms, type Norm } from "./units.js";

type ParameterUnit = Norm | Hz | Ms | DbGain;
type Parameter = {
  readonly default: ParameterUnit;
  readonly min: number;
  readonly max: number;
  readonly label?: string;
};
type Options<P extends Record<string, Parameter>> = {readonly [K in keyof P]?: Mod<P[K]["default"]>};
type KnobValues<P> = {readonly [K in keyof P]: number};
type Factory<P extends Record<string, Parameter>> = {
  (options?: Options<P>): Effect;
  /** @experimental Generate knobs for a single effect in a fixed score. */
  canvas(create: (effect: Effect) => AudioProject, panel?: CanvasPanel, id?: string): AuditionCanvas<KnobValues<P>>;
};

// Private binding for the generated, effect-only Canvas. Custom score
// callbacks continue to run through the ordinary evaluator.
const bindings = new WeakMap<object, {canvas:object; id:string; hash:string}>();
export function effectBinding(project:AudioProject, canvas:unknown) {
  const b = project.master && bindings.get(project.master);
  return b && b.canvas === canvas ? b : undefined;
}

function fail(message: string): never { throw new AudioCodeError("INVALID_EFFECT", "defineEffect: " + message); }
const unitFactories = { norm, hz, ms, "db-gain":dB };
const object = (x: unknown) => x !== null && typeof x === "object" && !Array.isArray(x);
const text = (x: string, n: number) => typeof x === "string" && x.trim() && x.length <= n && !/[\x00-\x1f]/.test(x);

/**
 * Bind an audiocode dsp artifact to typed, automatable parameters.
 * @experimental Keep the processor source and generated artifact together. See audiocode docs dsp.
 */
export function defineEffect<const K extends string, P extends Record<NoInfer<K>, Parameter>>(
  artifact: { readonly keys: readonly K[]; readonly wasm: string },
  spec: { readonly name: string; readonly parameters: P & Record<Exclude<keyof P, K>, never>; readonly maxTail?: Ms },
): Factory<P> {
  if (!object(artifact) || typeof artifact.wasm !== "string" || artifact.wasm.length > 131072 ||
    !/^0061736d01000000(?:[a-f0-9]{2})+$/.test(artifact.wasm) ||
    !Array.isArray(artifact.keys) || !artifact.keys.length || artifact.keys.length > 8 ||
    Object.keys(artifact).some(k => !["wasm","keys"].includes(k)) ||
    new Set(artifact.keys).size !== artifact.keys.length ||
    Array.from(artifact.keys).some(k => typeof k !== "string" || !/^[A-Za-z][A-Za-z0-9_]{0,19}$/.test(k) || k in Object.prototype)) {
    fail("invalid compiled module or parameter list");
  }
  const {wasm} = artifact;
  const keys: readonly K[] = [...artifact.keys];
  if (!object(spec) || !text(spec.name, 32) || !object(spec.parameters) ||
    Object.keys(spec).some(k => !["name","parameters","maxTail"].includes(k)) ||
    Object.keys(spec.parameters).length !== keys.length) fail("expected name and matching parameters");
  const name = spec.name;
  const tail = spec.maxTail === undefined ? ms(0) : spec.maxTail;
  if (tail?.unit !== "ms" || !Number.isFinite(tail.value) || tail.value < 0 || tail.value > 60000) fail("maxTail must be 0–60000 ms");
  const maxTail = ms(tail.value);
  const params = keys.map(key => {
    const p: Parameter = spec.parameters[key];
    if (!object(p) || !Object.hasOwn(spec.parameters,key) || !object(p.default) ||
      !Object.hasOwn(unitFactories,p.default.unit) || Object.keys(p).some(k => !["default","min","max","label"].includes(k))) {
      fail("invalid definition for " + key);
    }
    const {min,max} = p, {unit,value} = p.default;
    const label = p.label === undefined ? key : p.label;
    if (!text(label,20) || ![min,max,value].every(n => Number.isFinite(n) && Math.abs(n) <= 1e6) ||
      min >= max || value < min || value > max || (unit === "norm" && (min < 0 || max > 1)) ||
      ((unit === "hz" || unit === "ms") && min <= 0) ||
      (unit === "db-gain" && !Number.isFinite(Math.fround(10 ** (max / 20))))) fail("invalid range or default for " + key);
    return {key,unit,min,max,label,value};
  });
  const createEffect = (options: Options<P> = {}): Effect => {
    if (!object(options) || Object.keys(options).some(k => !keys.includes(k as K))) fail("unknown parameter");
    const parameters = params.map(({key,min,max,unit,value:initial}) => {
      const arg = Object.hasOwn(options,key) ? options[key] : unitFactories[unit](initial);
      if (arg?.unit !== unit) fail("expected " + unit + " for " + key);
      const value = arg instanceof Control ? arg : unitFactories[unit](arg.value);
      return Object.freeze({key,min,max,unit,value});
    });
    return Effect[makeWasmEffect](Object.freeze({wasm,maxTail,parameters:Object.freeze(parameters)}));
  };

  function canvas(create: (effect: Effect) => AudioProject, panel?: CanvasPanel, id = "canvas-effect"): AuditionCanvas<KnobValues<P>> {
    if (typeof create !== "function") fail("canvas needs a project builder");
    const initial = Object.freeze(Object.fromEntries(params.map(p => [p.key,p.value]))) as KnobValues<P>;
    const axes = params.map(({key,label,min,max,value,unit}) => {
      const points = Array.from({length:51}, (_,i) => i===0 ? min : i===50 ? max : Number((min + (max-min)*i/50).toPrecision(12)));
      const values = [...new Set([...points.filter(n => n >= min && n <= max), value])].sort((a,b)=>a-b);
      const labelFor = (n: number) => unit === "norm" ? Number((n*100).toFixed(2))+"%" : String(n);
      return {key,label,low:labelFor(min),high:labelFor(max),unit:unit === "db-gain" ? "dB" : unit === "hz" ? "Hz" : unit,values};
    });
    const controls: Widget[] = [];
    for (let i=0; i<axes.length; i+=6) {
      const knobs = axes.slice(i,i+6);
      const common = {id:"dsp-"+i,label:name,title:name};
      if (knobs.length === 1) {
        const {label,...axis} = knobs[0]!;
        controls.push({...common,type:"Knob",title:name+" · "+label,axis});
      } else controls.push({...common,type:"Knobs",knobs});
    }
    const spec = {initial,controls,...(panel === undefined ? {} : {panel})};
    if (!validSpec(spec)) fail("invalid Canvas controls or panel");
    const result: AuditionCanvas<KnobValues<P>> = {...spec,preview(values) {
      if (!validValues(controls,values)) fail("invalid knob values");
      const effect = createEffect(Object.fromEntries(params.map(p => [p.key,unitFactories[p.unit](values[p.key])])) as Options<P>).id(id);
      const project = create(effect);
      if (project?.master && values === initial) {
        bindings.set(project.master,{canvas:result,id,hash:effectSpec(effect).structuralHash});
      }
      return project;
    }};
    return Object.freeze(result);
  }
  return Object.freeze(Object.assign(createEffect,{canvas}));
}
