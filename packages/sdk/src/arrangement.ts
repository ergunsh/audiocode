import { PlayablePattern } from "./playable.js";
import { Buffer } from "./assets.js";
import { Materialization } from "./graph.js";
import { Transition } from "./transitions.js";
import type { Beats, Bars, Bpm, DbGain, Ms, Ratio, Semitones, TimeRange } from "./units.js";
import { AudioCodeError, beats, dB } from "./units.js";

export type ArrangementLayer = PlayablePattern | Clip;
export type AudioSource = Buffer | Materialization;
export type SectionTransform = (section: Section) => Section;

export interface TempoStretchOptions { mode?: "tempo"; quality?: "preview" | "final"; sourceTempo?: Bpm }
export interface ClipAdaptation {
  readonly sourceRangeMs: readonly [number, number] | null;
  readonly reverse: boolean;
  readonly rate: number;
  readonly stretch: boolean;
  readonly transpose: number;
  readonly quality: "preview" | "final";
  readonly fadeInMs: number;
  readonly fadeOutMs: number;
}
const DEFAULT_ADAPTATION: ClipAdaptation = Object.freeze({sourceRangeMs:null,reverse:false,rate:1,stretch:false,transpose:0,quality:"final",fadeInMs:0,fadeOutMs:0});
function optionsObject(value: unknown, allowed: readonly string[], label: string): void {
  if (!value || typeof value !== "object" || Array.isArray(value) || Reflect.ownKeys(value).some(key => typeof key !== "string" || !allowed.includes(key))) {
    throw new AudioCodeError("INVALID_CLIP", `${label} contains unsupported options`);
  }
}

function validId(id: string): void {
  if (!/^[A-Za-z][A-Za-z0-9._-]{0,127}$/.test(id)) {
    throw new AudioCodeError("INVALID_ID", `invalid public ID: ${id}`);
  }
}

function validLength(length: Beats | Bars): void {
  if (!length || !["beats", "bars"].includes(length.unit) || !Number.isFinite(length.value) || length.value <= 0) {
    throw new AudioCodeError("INVALID_UNIT_VALUE", "section length must be positive Beats or Bars");
  }
}

function layerId(layer: ArrangementLayer): string | undefined {
  return layer instanceof PlayablePattern ? layer._explicitId : layer.explicitId;
}

export class Clip {
  readonly audioSource: AudioSource;
  readonly timelineStart: Beats | Bars;
  readonly timelineDuration: Beats | Bars | undefined;
  readonly gainDb: DbGain;
  readonly explicitId?: string;
  readonly adaptation?: ClipAdaptation;
  readonly sourceTempo?: Bpm;

  constructor(audioSource: AudioSource, timelineStart: Beats | Bars, timelineDuration: Beats | Bars | undefined, gainDb: DbGain, explicitId?: string, adaptation?: ClipAdaptation, sourceTempo?: Bpm) {
    if (!(audioSource instanceof Buffer) && !(audioSource instanceof Materialization)) {
      throw new AudioCodeError("UNSUPPORTED_SOURCE", "audioClip requires a Buffer or Materialization source");
    }
    if (timelineDuration !== undefined) validLength(timelineDuration);
    if (!timelineStart || !["beats", "bars"].includes(timelineStart.unit) || !Number.isFinite(timelineStart.value) || timelineStart.value < 0) {
      throw new AudioCodeError("INVALID_UNIT_VALUE", "clip start must be non-negative Beats or Bars");
    }
    if (gainDb?.unit !== "db-gain" || !Number.isFinite(gainDb.value)) throw new AudioCodeError("INVALID_UNIT_VALUE", "clip gain must be a finite DbGain");
    if (adaptation !== undefined) {
      optionsObject(adaptation, Object.keys(DEFAULT_ADAPTATION), "clip adaptation");
      const range = adaptation.sourceRangeMs;
      if (typeof adaptation.reverse !== "boolean" || typeof adaptation.stretch !== "boolean"
        || !Number.isFinite(adaptation.rate) || adaptation.rate <= 0 || !Number.isFinite(adaptation.transpose)
        || !["preview", "final"].includes(adaptation.quality)
        || [adaptation.fadeInMs, adaptation.fadeOutMs].some(value => !Number.isFinite(value) || value < 0)
        || (range !== null && (!Array.isArray(range) || range.length !== 2 || !range.every(Number.isFinite) || range[0]! < 0 || range[1]! <= range[0]!))) {
        throw new AudioCodeError("INVALID_CLIP", "clip adaptation requires finite values and a valid source range");
      }
    }
    if (sourceTempo !== undefined && (sourceTempo?.unit !== "bpm" || !Number.isFinite(sourceTempo.value) || sourceTempo.value <= 0)) {
      throw new AudioCodeError("INVALID_CLIP", "clip source tempo must be positive Bpm");
    }
    this.audioSource = audioSource;
    this.timelineStart = timelineStart;
    this.timelineDuration = timelineDuration;
    this.gainDb = gainDb;
    if (explicitId !== undefined) this.explicitId = explicitId;
    if (adaptation !== undefined) this.adaptation = Object.freeze({...adaptation, sourceRangeMs: adaptation.sourceRangeMs ? Object.freeze([...adaptation.sourceRangeMs]) as readonly [number, number] : null});
    if (sourceTempo !== undefined) this.sourceTempo = sourceTempo;
    Object.freeze(this);
  }

  private rebuild(overrides: Partial<{ source: AudioSource; start: Beats | Bars; duration: Beats | Bars; gain: DbGain; id: string }>): Clip {
    return new Clip(overrides.source ?? this.audioSource, overrides.start ?? this.timelineStart, overrides.duration ?? this.timelineDuration, overrides.gain ?? this.gainDb, overrides.id ?? this.explicitId, this.adaptation, this.sourceTempo);
  }
  private adapt(values: Partial<ClipAdaptation>, sourceTempo = this.sourceTempo): Clip {
    return new Clip(this.audioSource, this.timelineStart, this.timelineDuration, this.gainDb, this.explicitId, {...DEFAULT_ADAPTATION,...this.adaptation,...values}, sourceTempo);
  }
  id(name: string): Clip { validId(name); return this.rebuild({ id: name }); }
  at(position: Beats | Bars): Clip { return this.rebuild({ start: position }); }
  source(range: TimeRange): Clip {
    if (!range || range.kind !== "time-range" || range.start?.unit !== "seconds" || range.end?.unit !== "seconds" || !Number.isFinite(range.start.value) || !Number.isFinite(range.end.value) || range.start.value < 0 || range.end.value <= range.start.value) {
      throw new AudioCodeError("INVALID_TIME_RANGE", "clip source requires an increasing non-negative seconds range");
    }
    return this.adapt({sourceRangeMs:[range.start.value*1000, range.end.value*1000]});
  }
  duration(value: Beats | Bars): Clip { return this.rebuild({ duration: value }); }
  gain(value: DbGain): Clip { return this.rebuild({ gain: value }); }
  reverse(): Clip { return this.adapt({reverse:!(this.adaptation?.reverse ?? false)}); }
  rate(value: Ratio): Clip {
    if (value?.unit !== "ratio" || !Number.isFinite(value.value) || value.value <= 0) throw new AudioCodeError("INVALID_UNIT_VALUE", "clip rate requires a finite positive Ratio");
    return this.adapt({rate:value.value});
  }
  transpose(value: Semitones): Clip {
    if (value?.unit !== "semitones" || !Number.isFinite(value.value)) throw new AudioCodeError("INVALID_UNIT_VALUE", "clip transpose requires finite Semitones");
    return this.adapt({transpose:value.value});
  }
  stretch(options: TempoStretchOptions = {}): Clip {
    optionsObject(options,["mode","quality","sourceTempo"],"clip stretch");
    if ((options.mode !== undefined && options.mode !== "tempo") || (options.quality !== undefined && options.quality !== "preview" && options.quality !== "final")
      || (options.sourceTempo !== undefined && (options.sourceTempo?.unit !== "bpm" || !Number.isFinite(options.sourceTempo.value) || options.sourceTempo.value <= 0))) {
      throw new AudioCodeError("INVALID_CLIP", "clip stretch requires tempo mode, a known quality and positive source tempo");
    }
    return this.adapt({stretch:true,quality:options.quality ?? "final"},options.sourceTempo);
  }
  fade(options: { in?: Ms; out?: Ms }): Clip {
    optionsObject(options,["in","out"],"clip fade");
    for (const value of [options.in,options.out]) if (value !== undefined && (value?.unit !== "ms" || !Number.isFinite(value.value) || value.value < 0)) throw new AudioCodeError("INVALID_UNIT_VALUE", "clip fades require non-negative Ms");
    return this.adapt({...(options.in ? {fadeInMs:options.in.value} : {}),...(options.out ? {fadeOutMs:options.out.value} : {})});
  }
}

export function audioClip(source: AudioSource, options: { sourceRange?: TimeRange; start?: Beats | Bars; duration?: Beats | Bars; gain?: DbGain; transpose?: Semitones } = {}): Clip {
  optionsObject(options, ["sourceRange", "start", "duration", "gain", "transpose"], "audioClip");
  const unknown = Object.keys(options).filter((key) => !["sourceRange", "start", "duration", "gain", "transpose"].includes(key));
  if (unknown.length > 0) throw new AudioCodeError("UNSUPPORTED_ARCHITECTURE_OPTION", `audioClip does not support option: ${unknown.sort()[0]}`);
  let clip = new Clip(source, options.start ?? beats(0), options.duration, options.gain ?? dB(0));
  if (options.sourceRange) clip = clip.source(options.sourceRange);
  if (options.transpose) clip = clip.transpose(options.transpose);
  return clip;
}

export class Section {
  readonly explicitId: string;
  readonly length: Beats | Bars;
  readonly layers: readonly ArrangementLayer[];
  readonly transitionIn?: Transition;
  readonly transitionOut?: Transition;

  constructor(id: string, length: Beats | Bars, layers: readonly ArrangementLayer[], transitions: { transitionIn?: Transition; transitionOut?: Transition } = {}) {
    validId(id);
    validLength(length);
    if (layers.length === 0 || !layers.every((layer) => layer instanceof PlayablePattern || layer instanceof Clip)) {
      throw new AudioCodeError("UNSUPPORTED_SOURCE", "a section requires at least one playable or clip layer");
    }
    this.explicitId = id;
    this.length = length;
    this.layers = Object.freeze([...layers]);
    for (const direction of ["transitionIn", "transitionOut"] as const) {
      const value = transitions[direction];
      if (value !== undefined) {
        if (!(value instanceof Transition)) throw new AudioCodeError("INVALID_TRANSITION", "section transitions require a transition helper");
        this[direction] = value;
      }
    }
    Object.freeze(this);
  }

  id(name: string): Section { return new Section(name, this.length, this.layers, this); }

  repeat(count: number, options: { variations?: readonly SectionTransform[] } = {}): SectionRepeat {
    if (!Number.isSafeInteger(count) || count < 1) {
      throw new AudioCodeError("INVALID_PATTERN", "section repeat count must be a positive integer");
    }
    if (options.variations && options.variations.length > count) {
      throw new AudioCodeError("INVALID_PATTERN", "section variations cannot outnumber repeated instances");
    }
    return new SectionRepeat(this, count, options.variations ?? []);
  }

  withLayer(layer: ArrangementLayer): Section {
    if (!(layer instanceof PlayablePattern) && !(layer instanceof Clip)) throw new AudioCodeError("UNSUPPORTED_SOURCE", "section layers must be playable patterns or clips");
    return new Section(this.explicitId, this.length, [...this.layers, layer], this);
  }

  withoutLayer(id: string): Section {
    validId(id);
    const layers = this.layers.filter((layer) => layerId(layer) !== id);
    if (layers.length === this.layers.length) throw new AudioCodeError("INVALID_ID", `section has no layer named ${id}`);
    if (layers.length === 0) throw new AudioCodeError("UNSUPPORTED_SOURCE", "a section cannot remove its final layer");
    return new Section(this.explicitId, this.length, layers, this);
  }

  transform(fn: SectionTransform): Section {
    const transformed = fn(this);
    if (!(transformed instanceof Section)) throw new AudioCodeError("UNSUPPORTED_SOURCE", "a section transform must return a Section");
    return transformed;
  }
}

export class SectionRepeat {
  readonly section: Section;
  readonly count: number;
  readonly variations: readonly SectionTransform[];
  constructor(section: Section, count: number, variations: readonly SectionTransform[]) {
    this.section = section;
    this.count = count;
    this.variations = Object.freeze([...variations]);
    Object.freeze(this);
  }
}

export interface SectionInstance {
  readonly base: Section;
  readonly effective: Section;
  readonly repeatIndex: number;
  readonly position: number;
}

export interface DirectClipInstance { readonly clip: Clip; readonly position: number }

export class Arrangement {
  readonly explicitId?: string;
  readonly instances: readonly SectionInstance[];
  readonly directClips: readonly DirectClipInstance[];
  constructor(instances: readonly SectionInstance[], directClips: readonly DirectClipInstance[], explicitId?: string) {
    if (instances.length === 0 && directClips.length === 0) throw new AudioCodeError("UNSUPPORTED_SOURCE", "arrange requires at least one section or clip");
    this.instances = Object.freeze([...instances]);
    this.directClips = Object.freeze([...directClips]);
    if (explicitId !== undefined) this.explicitId = explicitId;
    Object.freeze(this);
  }
  id(name: string): Arrangement { validId(name); return new Arrangement(this.instances, this.directClips, name); }
  clips(): readonly Clip[] {
    return Object.freeze([
      ...this.directClips.map((item) => item.clip),
      ...this.instances.flatMap((instance) => instance.effective.layers.filter((layer): layer is Clip => layer instanceof Clip)),
    ]);
  }
}

export function section(id: string, options: { length: Beats | Bars; layers: readonly ArrangementLayer[]; transitionIn?: Transition; transitionOut?: Transition }): Section {
  return new Section(id, options.length, options.layers, options);
}

export function arrange(...items: readonly (Section | SectionRepeat | Clip)[]): Arrangement {
  const instances: SectionInstance[] = [];
  const directClips: DirectClipInstance[] = [];
  let position = 0;
  for (const item of items) {
    if (item instanceof Clip) {
      directClips.push(Object.freeze({ clip: item, position }));
      position += 1;
      continue;
    }
    if (item instanceof Section) {
      instances.push(Object.freeze({ base: item, effective: item, repeatIndex: 0, position }));
      position += 1;
      continue;
    }
    if (!(item instanceof SectionRepeat)) throw new AudioCodeError("UNSUPPORTED_SOURCE", "arrange accepts sections and section repeats");
    for (let index = 0; index < item.count; index += 1) {
      const transform = item.variations[index];
      const effective = transform ? item.section.transform(transform) : item.section;
      instances.push(Object.freeze({ base: item.section, effective, repeatIndex: index, position }));
      position += 1;
    }
  }
  return new Arrangement(instances, directClips);
}
