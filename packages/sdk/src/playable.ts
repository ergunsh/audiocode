// The playable pattern hierarchy, following the API reference (§19–20, §24):
//
//   Pattern<T>
//   ├─ NotePattern            = Pattern<NoteSpec>      timed notes, unbound
//   └─ PlayablePattern<T>     = Pattern<PlayableSpec>  bound to an instrument
//      ├─ PlayablePattern<NoteSpec>  ← NotePattern.sound()
//      └─ TriggerPattern             = PlayablePattern<TriggerSpec>  ← s()
//
// A chord is not a separate kind of object: `notes([...])` is a NotePattern
// whose single slot stacks several NoteSpecs, which is what "emits all supplied
// pitches simultaneously at the start of the pattern slot" means.
//
// These live in one module because `NotePattern.sound()` constructs a
// `PlayablePattern`, which would otherwise be a runtime import cycle.

import { semanticHash } from "./canonical.js";
import { Instrument, player, checkParameterValue, instrumentVariant, type InstrumentParameterInfo } from "./instruments.js";
import { SourceBank, isAudioSource, type BankSource } from "./source-bank.js";
import { Control } from "./controls.js";
import { DEGREE_ATOM, parseMiniNotation, topLevelSlots, type AtomReader, type NotationSelector } from "./mininotation.js";
import { Pattern, cycleRange, pure, silence, stack, type PatternNodeIr } from "./pattern.js";
import { noteSpec, pitch, validateNoteSpec, type NoteSpec, type Pitch } from "./notes.js";
import { ratAdd, ratMul, ratSub, rational, type Rational } from "./rational.js";
import { PatternClock, type PatternPlacementClock, type MeterMap } from "./musical-time.js";
import { AudioCodeError, type Beats, type DbGain, type Norm } from "./units.js";
import { degreePitch, slotDuration, type DegreeOptions } from "./harmony.js";

/**
 * The pitch an `x` trigger sounds at. Percussion archetypes tune themselves
 * absolutely and ignore it; it matters only for pitch-tracking instruments.
 * Melodic patterning (`degrees()`) is what will carry real pitches.
 */
export const TRIGGER_PITCH: Pitch = pitch("C4");

/** A mini-notation trigger. `sourceIndex` selects a bank entry; only 0 exists. */
export interface TriggerSpec {
  readonly sourceIndex: number;
  /** Selected sample within one shared player voice pool. */
  readonly sampleIndex?: number;
  /** Present only when this event selects one named archetype preset. */
  readonly variant?: string;
}
const TRIGGER: TriggerSpec = Object.freeze({ sourceIndex: 0 });

export type PlayableSpec = NoteSpec | TriggerSpec;

function isNoteSpec(value: PlayableSpec): value is NoteSpec {
  return (value as NoteSpec).pitch !== undefined;
}

/** One lowered note, in exact beats relative to the layer's start. */
export interface LayerEvent {
  readonly onsetBeats: Rational;
  readonly durationBeats: Rational;
  readonly pitch: Pitch;
  readonly velocity: number;
  readonly gate: number;
  /** Zero for a scalar source; a resolved SourceBank entry otherwise. */
  readonly sourceIndex: number;
  /** Selected sample within one shared player voice pool. */
  readonly sampleIndex?: number;
  /** Named archetype preset applied before explicit `.set()` overrides. */
  readonly variant?: string;
  readonly articulation?: string;
  /** Parameter values `.set()` bound on this event, checked against the instrument. */
  readonly parameters?: Readonly<Record<string, unknown>>;
}

export { bank, SourceBank } from "./source-bank.js";
export type { BankSource } from "./source-bank.js";

function triggerReader(source: Instrument | SourceBank): AtomReader<TriggerSpec> {
  const select = (_value: TriggerSpec, selector: NotationSelector): TriggerSpec => {
    if (source instanceof SourceBank) {
      if (selector.kind === "index") {
        if (source.addressing !== "positional" || source._sources[selector.index] === undefined) {
          throw new AudioCodeError("INVALID_VARIANT_INDEX", `bank has no positional entry at index ${selector.index}`, { index: selector.index });
        }
        return Object.freeze({ sourceIndex: selector.index });
      }
      if (source.addressing !== "named") {
        throw new AudioCodeError("UNKNOWN_VARIANT_NAME", `a positional bank has no named entry ${selector.name}`, { variant: selector.name });
      }
      const index = source.entryNames.indexOf(selector.name);
      if (index < 0) throw new AudioCodeError("UNKNOWN_VARIANT_NAME", `unknown bank entry: ${selector.name}`, { variant: selector.name });
      return Object.freeze({ sourceIndex: index });
    }
    const samples = source._spec.samplePlayer;
    if (samples && samples.addressing !== "scalar") {
      const index = selector.kind === "index"
        ? samples.addressing === "positional" ? selector.index : -1
        : samples.addressing === "named" ? samples.entryNames.indexOf(selector.name) : -1;
      if (!Number.isSafeInteger(index) || index < 0 || index >= samples.sources.length) {
        throw new AudioCodeError(selector.kind === "index" ? "INVALID_VARIANT_INDEX" : "UNKNOWN_VARIANT_NAME", "sample bank has no matching entry");
      }
      return Object.freeze({ sourceIndex: 0, sampleIndex: index });
    }
    const preset = instrumentVariant(source, selector);
    return Object.freeze({ sourceIndex: 0, variant: preset.name });
  };
  return Object.freeze({
    matches: (character: string) => character === "x",
    read: (token: string) => token === "x" ? TRIGGER : null,
    select,
    expected: "x",
  });
}

interface PlayableMeta {
  readonly cycleLength?: { readonly unit: "beats" | "bars"; readonly value: number };
  readonly explicitId?: string;
  readonly randomStreamId?: string;
  readonly seed?: number;
}

/**
 * How far a layer extends. Notation declares slots, so its rests are part of
 * the loop and the extent is the whole cycle span; a note list has no notation,
 * so its extent is where its content ends.
 */
type ExtentMode = "content" | "cycles";

/** A pattern bound to an instrument: one layer of a standalone render. */
export class PlayablePattern<T extends PlayableSpec = PlayableSpec> extends Pattern<T> {
  readonly source: Instrument | SourceBank;
  readonly gainDb: number;
  /** How many cycles this layer contributes to a standalone render. */
  readonly cycleCount: number;
  readonly extentMode: ExtentMode;

  constructor(
    node: PatternNodeIr,
    meta: PlayableMeta,
    source: Instrument | SourceBank,
    gainDb = 0,
    cycleCount = 1,
    extentMode: ExtentMode = "content",
  ) {
    super(node, meta);
    this.source = source;
    this.gainDb = gainDb;
    this.cycleCount = cycleCount;
    this.extentMode = extentMode;
    if (new.target === PlayablePattern) Object.freeze(this);
  }

  /** Compatibility accessor for scalar playables; bank playables expose their first entry. */
  get instrument(): Instrument { return this.sourceInstruments()[0]!; }

  sourceInstruments(): readonly Instrument[] {
    if (!(this.source instanceof SourceBank)) return Object.freeze([this.source]);
    if (!this.source._sources.every((source) => source instanceof Instrument)) {
      throw new AudioCodeError("UNSUPPORTED_SOURCE", "playable source banks must contain normalized instruments");
    }
    return this.source._sources as readonly Instrument[];
  }

  // Every inherited transform routes through here, so the instrument, level,
  // cycle count and extent rule survive `.fast()`, `.every()`, `.id()` and the
  // rest, giving the polymorphic `this` the reference declares.
  protected override _derive(node: PatternNodeIr, metaOverride: PlayableMeta = {}): this {
    const Ctor = this.constructor as new (
      node: PatternNodeIr, meta: PlayableMeta, source: Instrument | SourceBank,
      gainDb: number, cycleCount: number, extentMode: ExtentMode,
    ) => this;
    return new Ctor(
      node,
      { cycleLength: this._cycleLength, ...metaOverride },
      this.source,
      this.gainDb,
      this.cycleCount,
      this.extentMode,
    );
  }

  private _rebuild(overrides: { gainDb?: number; cycleCount?: number; extentMode?: ExtentMode }): this {
    const Ctor = this.constructor as new (
      node: PatternNodeIr, meta: PlayableMeta, source: Instrument | SourceBank,
      gainDb: number, cycleCount: number, extentMode: ExtentMode,
    ) => this;
    return new Ctor(
      this._node,
      {
        cycleLength: this._cycleLength,
        ...(this._explicitId === undefined ? {} : { explicitId: this._explicitId }),
        ...(this._randomStreamId === undefined ? {} : { randomStreamId: this._randomStreamId }),
        ...(this._seed === undefined ? {} : { seed: this._seed }),
      },
      this.source,
      overrides.gainDb ?? this.gainDb,
      overrides.cycleCount ?? this.cycleCount,
      overrides.extentMode ?? this.extentMode,
    );
  }

  /** Sets this layer's level. It replaces any previous value; the last call wins. */
  gain(amount: DbGain): this {
    if (amount?.unit !== "db-gain" || !Number.isFinite(amount.value)) {
      throw new AudioCodeError("INVALID_UNIT_VALUE", "layer gain must be a finite DbGain");
    }
    return this._rebuild({ gainDb: amount.value });
  }

  /** Repeats this layer for `count` cycles in a standalone render. */
  cycles(count: number): this {
    if (!Number.isSafeInteger(count) || count < 1) {
      throw new AudioCodeError("INVALID_PATTERN", "cycles must be a positive integer", { cycles: count });
    }
    return this._rebuild({ cycleCount: count, extentMode: "cycles" });
  }

  /**
   * Rebinds one declared instrument parameter per event. The value may be a
   * single typed value or a `Pattern` of them; a pattern is sampled at each
   * event's own onset, so a rest in it leaves the instrument's default in
   * place rather than silencing anything.
   */
  set<U>(name: string, value: U | Pattern<U>): this {
    const parameters = this.sourceInstruments().map((instrument) => instrument._spec.parameters.find((candidate) => candidate.name === name));
    const parameter = parameters[0];
    if (!parameter || parameters.some((candidate) => !candidate || candidate.unit !== parameter.unit)) {
      throw new AudioCodeError("UNKNOWN_PARAM", `every source selected by this pattern must declare parameter ${name} in the same unit`, { parameter: name });
    }
    if (value instanceof Control) {
      throw new AudioCodeError("UNSUPPORTED_ARCHITECTURE_OPTION", "a per-event parameter binding is a value, not a control; modulate inside the instrument instead", { parameter: name });
    }
    // A constant is checked here so the mistake is reported where it was
    // written; a pattern's values are checked as each event is lowered.
    if (!(value instanceof Pattern)) {
      for (const candidate of parameters) checkParameterValue(candidate!, value);
    }
    return this._derive({ kind: "set-parameter", name, value: (value instanceof Pattern ? value : pure(value))._node, child: this._node });
  }

  /** This layer's cycle length in exact beats. */
  cycleBeats(meter?: MeterMap, origin = rational(0)): Rational {
    const { unit, value } = this._cycleLength;
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new AudioCodeError("INVALID_PATTERN", "a playable cycle length must be a positive whole number of beats or bars");
    }
    if (meter) return meter.spanAt(origin, this._cycleLength);
    return rational(BigInt(value) * (unit === "bars" ? 4n : 1n));
  }

  clock(placement: PatternPlacementClock): PatternClock {
    return new PatternClock(placement, this._cycleLength.unit, this._cycleLength.value);
  }

  /**
   * Queries the whole layer and converts cycle coordinates to beats. Onsets
   * stay exact rationals the whole way, so a triplet never lands a sample
   * early. A `NoteSpec` carries its own duration; a `TriggerSpec` does not, so
   * its note lasts its slot.
   */
  layerEvents(rootSeed: number, bpmValue = 120, placement?: PatternPlacementClock): readonly LayerEvent[] {
    const beatsPerCycle = this.cycleBeats(placement?.meterMap, placement?.origin);
    const clock = placement ? this.clock(placement) : undefined;
    const queryEnd = placement?.durationBeats ? clock!.cycleAtBeat(ratAdd(placement.origin, placement.durationBeats)) : rational(BigInt(this.cycleCount));
    const events = this.query(cycleRange(rational(0n), queryEnd), {
      rootSeed,
      cycleBeats: beatsPerCycle,
      bpm: bpmValue,
      ...(clock ? { clock } : {}),
    });
    return Object.freeze(events.map((event) => {
      const onsetBeats = clock ? clock.localBeat(event.start) : ratMul(event.start, beatsPerCycle);
      const value = event.value;
      const sourceIndex = isNoteSpec(value) ? 0 : value.sourceIndex;
      const instrument = this.sourceInstruments()[sourceIndex];
      if (!Number.isSafeInteger(sourceIndex) || sourceIndex < 0 || !instrument) {
        throw new AudioCodeError("INVALID_VARIANT_INDEX", `source index ${sourceIndex} is outside this source`, { index: sourceIndex });
      }
      const samples = instrument._spec.samplePlayer;
      const sampleIndex = samples ? isNoteSpec(value) ? 0 : value.sampleIndex ?? 0 : undefined;
      if (samples && (!Number.isSafeInteger(sampleIndex) || sampleIndex! < 0 || sampleIndex! >= samples.sources.length)) {
        throw new AudioCodeError("INVALID_VARIANT_INDEX", "sample index is outside this player bank");
      }
      if (!samples && !isNoteSpec(value) && value.sampleIndex !== undefined) {
        throw new AudioCodeError("INVALID_VARIANT_INDEX", "only sample players accept sample selection");
      }
      if (samples && isNoteSpec(value) && samples.rootNote === null) {
        throw new AudioCodeError("INVALID_PITCH", "pitched sample events require player rootNote");
      }
      const parameters = this._boundParameters(value, instrument);
      const variant = isNoteSpec(value) ? undefined : value.variant;
      if (isNoteSpec(value)) {
        return Object.freeze({
          onsetBeats,
          durationBeats: beatsOf(value.duration),
          pitch: value.pitch,
          velocity: value.velocity.value,
          gate: value.gate.value,
          sourceIndex,
          ...(sampleIndex === undefined ? {} : { sampleIndex }),
          ...(value.articulation ? { articulation: value.articulation } : {}),
          ...(parameters ? { parameters } : {}),
        });
      }
      return Object.freeze({
        onsetBeats,
        durationBeats: clock ? ratSub(clock.localBeat(event.end), onsetBeats) : ratMul(ratSub(event.end, event.start), beatsPerCycle),
        pitch: TRIGGER_PITCH,
        velocity: 0.8,
        gate: 1,
        sourceIndex,
        ...(sampleIndex === undefined ? {} : { sampleIndex }),
        ...(variant ? { variant } : {}),
        ...(parameters ? { parameters } : {}),
      });
    }));
  }

  /**
   * Validates the parameter values one queried event carries. A pattern of
   * values is opaque until it is sampled, so the declaration check that a
   * constant gets at `.set()` time happens here for everything else.
   */
  private _boundParameters(value: PlayableSpec, instrument: Instrument): Readonly<Record<string, unknown>> | undefined {
    const bound = (value as { readonly parameters?: Readonly<Record<string, unknown>> }).parameters;
    if (bound === undefined) return undefined;
    const names = Object.keys(bound).sort();
    if (names.length === 0) return undefined;
    const checked: Record<string, unknown> = {};
    for (const name of names) {
      const parameter: InstrumentParameterInfo | undefined = instrument._spec.parameters.find((candidate) => candidate.name === name);
      if (!parameter) {
        throw new AudioCodeError("UNKNOWN_PARAM", `instrument does not declare parameter: ${name}`, { parameter: name });
      }
      checkParameterValue(parameter, bound[name]);
      checked[name] = bound[name];
    }
    return Object.freeze(checked);
  }
}

/** An exact rational from an authored beat value. */
function beatsOf(value: Beats): Rational {
  const text = String(value.value);
  const [whole, fraction = ""] = text.split(".");
  const digits = `${whole}${fraction}`;
  return rational(BigInt(digits), 10n ** BigInt(fraction.length));
}

export class TriggerPattern extends PlayablePattern<TriggerSpec> {
  /** Replaces this layer's rhythm with one parsed from mini-notation. */
  pattern(text: string): TriggerPattern {
    const parsed = parseMiniNotation(text, triggerReader(this.source));
    return new TriggerPattern(
      parsed._node,
      {
        cycleLength: this._cycleLength,
        ...(this._explicitId === undefined ? {} : { explicitId: this._explicitId }),
      },
      this.source,
      this.gainDb,
      this.cycleCount,
      // Notation declares slots, so its rests belong to the loop.
      "cycles",
    );
  }
}

/** A timed pattern of notes, not yet bound to an instrument. */
export class NotePattern extends Pattern<NoteSpec> {
  /** Validates and snapshots an unbound composition of note patterns. */
  static from(pattern: Pattern<NoteSpec>): NotePattern {
    if (!(pattern instanceof Pattern) || pattern instanceof PlayablePattern)
      throw new AudioCodeError("INVALID_PATTERN", "NotePattern.from requires an unbound note pattern");
    try {
      const node = structuredClone(pattern._node);
      const seen = new Set<PatternNodeIr>(), active = new Set<PatternNodeIr>();
      const pending: {node:PatternNodeIr;leave:boolean}[] = [{node,leave:false}];
      while (pending.length) {
        const row=pending.pop()!, current=row.node;
        if (row.leave) {active.delete(current);continue;}
        if (current === null || typeof current !== "object" || active.has(current))
          throw new AudioCodeError("INVALID_PATTERN", "malformed or cyclic note pattern");
        if (seen.has(current)) continue;
        seen.add(current);active.add(current);pending.push({node:current,leave:true});
        if (seen.size>10000) throw new AudioCodeError("PATTERN_RESOURCE_LIMIT", "note composition exceeds 10000 nodes");
        if (current.kind === "atom") {
          const spec=current.value as NoteSpec;
          if (spec === null || typeof spec !== "object" || Array.isArray(spec))
            throw new AudioCodeError("INVALID_NOTE", "note composition contains a non-note value");
          validateNoteSpec(spec);
        } else if (current.kind === "seq" || current.kind === "stack" || current.kind === "cat") {
          if (!Array.isArray(current.children) || current.children.length === 0) throw new AudioCodeError("INVALID_PATTERN", "missing pattern children");
          for(const child of current.children)pending.push({node:child,leave:false});
        } else if (current.kind === "when-cycle") {
          pending.push({node:current.base,leave:false},{node:current.transformed,leave:false});
        } else if (current.kind === "set-parameter") {
          throw new AudioCodeError("INVALID_PATTERN", "bind instrument parameters after sound()");
        } else if ("child" in current && ["fast","slow","rev","shift","degrade-by","undegrade-by","euclid","iter","swing","humanize","nudge","seed"].includes(current.kind)) pending.push({node:current.child,leave:false});
        else if (current.kind !== "silence") throw new AudioCodeError("INVALID_PATTERN", "unknown note pattern node");
      }
      return new NotePattern(node, {
        cycleLength:Object.freeze({...pattern._cycleLength}),
        ...(pattern._explicitId === undefined ? {} : {explicitId:pattern._explicitId}),
        ...(pattern._randomStreamId === undefined ? {} : {randomStreamId:pattern._randomStreamId}),
        ...(pattern._seed === undefined ? {} : {seed:pattern._seed}),
      });
    } catch (error) {
      if (error instanceof AudioCodeError) throw error;
      throw new AudioCodeError("INVALID_PATTERN", "note composition cannot be snapshotted");
    }
  }
  /** Binds these notes to an instrument, producing one playable layer. */
  sound(instrument: Instrument): PlayablePattern<NoteSpec> {
    const articulations = instrument.articulations();
    for (const event of this.query(cycleRange(rational(0n), rational(1n)))) {
      if (event.value.articulation && !articulations.includes(event.value.articulation)) {
        throw new AudioCodeError("UNKNOWN_ARTICULATION", `instrument does not support articulation: ${event.value.articulation}`, { articulation: event.value.articulation });
      }
    }
    return new PlayablePattern<NoteSpec>(
      this._node,
      {
        cycleLength: this._cycleLength,
        ...(this._explicitId === undefined ? {} : { explicitId: this._explicitId }),
      },
      instrument,
    );
  }
}

/** One note. */
export function note(value: Pitch | string, options: { duration?: Beats; velocity?: Norm; articulation?: string; gate?: Norm } = {}): NotePattern {
  return notes([value], options);
}

/**
 * Notes sounded together: every pitch occupies the same slot, which is what
 * makes this the chord constructor. Use `seq()` or `degrees()` for a melody.
 */
export function notes(values: readonly (Pitch | string)[], options: { duration?: Beats; velocity?: Norm; articulation?: string; gate?: Norm } = {}): NotePattern {
  if (values.length === 0) throw new AudioCodeError("INVALID_NOTE", "notes requires at least one pitch");
  const specs = values.map((value) => noteSpec(value, options));
  const stacked = specs.length === 1 ? pure(specs[0]!) : stack(...specs.map((spec) => pure(spec)));
  return new NotePattern(stacked._node, {});
}

/** Plays `instrument` from a rhythm. Start with `.pattern("x ~ x ~")`. */
export function s(source: BankSource | SourceBank): TriggerPattern {
  let normalized: Instrument | SourceBank;
  if (source instanceof Instrument) normalized = source;
  else if (isAudioSource(source)) normalized = player(source);
  else if (source instanceof SourceBank) {
    normalized = source._sources.every((entry) => entry instanceof Instrument) ? source
      : new SourceBank(source.addressing, source._sources.map((entry) => entry instanceof Instrument ? entry : player(entry)), source.entryNames, source.explicitId);
  } else throw new AudioCodeError("UNSUPPORTED_SOURCE", "s() requires an Instrument, AudioSource, or SourceBank");
  return new TriggerPattern(silence._node, {}, normalized);
}

/**
 * A melody written as scale degrees. `0` is the tonic; degrees outside the
 * scale wrap and carry the octave with them, so a line keeps its shape wherever
 * it sits. `~` is a rest, and the notation is the same one `pattern()` reads —
 * `[a b]`, `<a b>`, `a*n`, `a/n`, `a(p,s)` and `a?` all work on a melody too.
 *
 * Without an explicit `duration` each note fills its slot, so
 * `degrees("0 1 2 3")` is legato and `degrees("0 1")` is two half-notes.
 */
export function degrees(pattern: string | readonly number[], options: DegreeOptions): NotePattern {
  if (!options?.key?.scale?.intervals?.length) {
    throw new AudioCodeError("INVALID_PATTERN", "degrees requires a key, for example key(\"D\", \"minor\")");
  }
  const octave = options.octave ?? 3;
  const text = Array.isArray(pattern) ? pattern.join(" ") : pattern;
  if (typeof text !== "string" || text.trim() === "") {
    throw new AudioCodeError("INVALID_MINI_NOTATION", "degrees requires a non-empty pattern");
  }
  const duration = options.duration ?? slotDuration(topLevelSlots(text));
  // Degrees resolve to note specs as the notation is read, so the pattern
  // carries exactly what `notes()` carries and every transform downstream sees
  // one value type. No new algebra operation is needed.
  const reader: AtomReader<NoteSpec> = {
    matches: DEGREE_ATOM.matches,
    expected: DEGREE_ATOM.expected,
    read: (token) => {
      const degree = DEGREE_ATOM.read(token);
      return degree === null ? null : noteSpec(degreePitch(degree, options.key, octave), {
        duration,
        ...(options.velocity === undefined ? {} : { velocity: options.velocity }),
      });
    },
  };
  return new NotePattern(parseMiniNotation(text, reader)._node, {});
}
