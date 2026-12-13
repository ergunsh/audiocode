// Immutable clock authoring and exact musical coordinates. Frame conversion
// remains exclusively native.
import { canonicalNumber } from "./canonical.js";
import { AudioCodeError, type Beats, type Bpm } from "./units.js";
import {
  RAT_ZERO, rational, ratAdd, ratCmp, ratDiv, ratMul, ratSub, type Rational,
} from "./rational.js";

const MAX_POINTS = 4096;
const MAX_CLOCK_INTEGER = (1n << 127n) - 1n;
function fail(code: string, message: string): never { throw new AudioCodeError(code, message); }
function record(value: unknown, keys: readonly string[], code: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)
    || Reflect.ownKeys(value).some(key => typeof key !== "string" || !keys.includes(key))) {
    return fail(code, "clock record contains unknown fields or is not an object");
  }
  return value as Record<string, unknown>;
}
function unit(value: unknown, expected: string, code: string): number {
  // Duration units carry these non-enumerable arithmetic methods. They are
  // authoring helpers, never fields in the emitted clock record.
  const object = record(value, expected === "beats" ? ["unit", "value", "times", "dividedBy"] : ["unit", "value"], code);
  if (object.unit !== expected || typeof object.value !== "number" || !Number.isFinite(object.value)) {
    return fail(code, `clock value requires finite ${expected}`);
  }
  return object.value;
}
/** Interpret the same plain-decimal canonical value that crosses the IR boundary. */
export function clockRational(value: number): Rational {
  const text = canonicalNumber(value);
  const [whole, fraction = ""] = text.split(".");
  return bounded(rational(BigInt(`${whole}${fraction}`), 10n ** BigInt(fraction.length)));
}
function bounded(value: Rational): Rational {
  if (value.n < -MAX_CLOCK_INTEGER || value.n > MAX_CLOCK_INTEGER || value.d > MAX_CLOCK_INTEGER) {
    return fail("PATTERN_RESOURCE_LIMIT", "musical clock arithmetic exceeds the native rational range");
  }
  return value;
}
function points(value: unknown, code: string): readonly unknown[] {
  if (!Array.isArray(value) || value.length === 0) return fail(code, "clock points must be a nonempty array");
  if (value.length > MAX_POINTS) return fail("RESOURCE_LIMIT", "musical clocks support at most 4096 points");
  return value;
}
function position(value: unknown, previous: number | undefined, code: string): number {
  const at = unit(value, "beats", code);
  if (at < 0 || (previous === undefined ? at !== 0 : at <= previous)) {
    return fail(code, "clock points must begin at beat zero and be strictly ordered");
  }
  clockRational(at);
  return at;
}
export interface TempoPoint {
  readonly at: Beats;
  readonly bpm: Bpm;
  readonly curve?: "step";
}
export interface TempoPointIR {
  readonly atBeats: number;
  readonly bpm: Bpm;
  readonly curve: "step";
}
interface TempoSegment { readonly at: Rational; readonly seconds: Rational; readonly secondsPerBeat: Rational }
export class TempoMap {
  readonly points: readonly TempoPointIR[];
  readonly #segments: readonly TempoSegment[];
  constructor(authored: readonly TempoPoint[]) {
    const output: TempoPointIR[] = [], segments: TempoSegment[] = [];
    for (const input of points(authored, "INVALID_TEMPO_MAP")) {
      const point = record(input, ["at", "bpm", "curve"], "INVALID_TEMPO_MAP");
      const atBeats = position(point.at, output.at(-1)?.atBeats, "INVALID_TEMPO_MAP");
      const bpm = unit(point.bpm, "bpm", "INVALID_TEMPO");
      if (bpm <= 0) fail("INVALID_TEMPO", "tempo must be positive");
      if (point.curve !== undefined && point.curve !== "step") fail("INVALID_TEMPO_MAP", "only step tempo is supported");
      const at = clockRational(atBeats), previous = segments.at(-1);
      const seconds = previous ? bounded(ratAdd(previous.seconds, ratMul(ratSub(at, previous.at), previous.secondsPerBeat))) : RAT_ZERO;
      segments.push(Object.freeze({ at, seconds, secondsPerBeat: bounded(ratDiv(rational(60), clockRational(bpm))) }));
      output.push(Object.freeze({ atBeats, bpm: Object.freeze({ unit: "bpm" as const, value: bpm }) as Bpm, curve: "step" }));
    }
    this.points = Object.freeze(output); this.#segments = Object.freeze(segments); Object.freeze(this);
  }
  secondsAtBeat(beat: Rational): Rational {
    const segment = segmentAt(this.#segments, beat, value => value.at);
    return bounded(ratAdd(segment.seconds, ratMul(ratSub(beat, segment.at), segment.secondsPerBeat)));
  }
  beatAtSeconds(seconds: Rational): Rational {
    const segment = segmentAt(this.#segments, seconds, value => value.seconds);
    return bounded(ratAdd(segment.at, ratDiv(ratSub(seconds, segment.seconds), segment.secondsPerBeat)));
  }
  shiftMilliseconds(at: Rational, milliseconds: Rational): Rational {
    return this.beatAtSeconds(bounded(ratAdd(this.secondsAtBeat(at), ratDiv(milliseconds, rational(1000)))));
  }
}
export interface MeterPoint { readonly at: Beats; readonly numerator: number; readonly denominator: 2 | 4 | 8 | 16 }
export interface MeterPointIR { readonly atBeats: number; readonly numerator: number; readonly denominator: 2 | 4 | 8 | 16 }
interface MeterSegment { readonly at: Rational; readonly bar: Rational; readonly beatsPerBar: Rational }
export class MeterMap {
  readonly points: readonly MeterPointIR[];
  readonly #segments: readonly MeterSegment[];
  constructor(authored: readonly MeterPoint[]) {
    const output: MeterPointIR[] = [], segments: MeterSegment[] = [];
    for (const input of points(authored, "INVALID_METER_MAP")) {
      const point = record(input, ["at", "numerator", "denominator"], "INVALID_METER_MAP");
      const atBeats = position(point.at, output.at(-1)?.atBeats, "INVALID_METER_MAP");
      if (typeof point.numerator !== "number" || !Number.isInteger(point.numerator) || point.numerator < 1 || point.numerator > 0xffff_ffff
        || typeof point.denominator !== "number" || ![2, 4, 8, 16].includes(point.denominator)) {
        fail("INVALID_METER_MAP", "meter requires a positive u32 numerator and denominator 2, 4, 8 or 16");
      }
      const at = clockRational(atBeats), previous = segments.at(-1);
      const bars = previous ? ratDiv(ratSub(at, previous.at), previous.beatsPerBar) : RAT_ZERO;
      if (bars.d !== 1n) fail("INVALID_METER_MAP", "meter changes must start on a preceding-meter bar boundary");
      segments.push(Object.freeze({ at, bar: bounded(ratAdd(previous?.bar ?? RAT_ZERO, bars)), beatsPerBar: rational(point.numerator * 4, point.denominator) }));
      output.push(Object.freeze({ atBeats, numerator: point.numerator, denominator: point.denominator as MeterPointIR["denominator"] }));
    }
    this.points = Object.freeze(output); this.#segments = Object.freeze(segments); Object.freeze(this);
  }
  barAtBeat(beat: Rational): Rational {
    const segment = segmentAt(this.#segments, beat, value => value.at);
    return bounded(ratAdd(segment.bar, ratDiv(ratSub(beat, segment.at), segment.beatsPerBar)));
  }
  beatAtBar(bar: Rational): Rational {
    const segment = segmentAt(this.#segments, bar, value => value.bar);
    return bounded(ratAdd(segment.at, ratMul(ratSub(bar, segment.bar), segment.beatsPerBar)));
  }
  spanAt(at: Rational, length: { readonly unit: "beats" | "bars"; readonly value: number }): Rational {
    const value = clockRational(length.value);
    return length.unit === "beats" ? value : ratSub(this.beatAtBar(ratAdd(this.barAtBeat(at), value)), at);
  }
}
function segmentAt<T>(segments: readonly T[], at: Rational, start: (segment: T) => Rational): T {
  let low = 0, high = segments.length;
  while (low < high) { const mid = (low + high) >>> 1; if (ratCmp(start(segments[mid]!), at) <= 0) low = mid + 1; else high = mid; }
  return segments[Math.max(0, low - 1)]!;
}

/** A finite pattern placement, expressed in project musical coordinates. */
export interface PatternPlacementClock {
  readonly tempoMap: TempoMap;
  readonly meterMap: MeterMap;
  readonly origin: Rational;
  readonly durationBeats?: Rational;
}

export class PatternClock {
  readonly #barOrigin: Rational;
  readonly #length: Rational;
  constructor(readonly placement: PatternPlacementClock, readonly unit: "beats" | "bars", length: number) {
    this.#barOrigin = placement.meterMap.barAtBeat(placement.origin);
    this.#length = clockRational(length);
  }
  beatAtCycle(cycle: Rational): Rational {
    const distance = ratMul(cycle, this.#length);
    return this.unit === "beats" ? ratAdd(this.placement.origin, distance)
      : this.placement.meterMap.beatAtBar(ratAdd(this.#barOrigin, distance));
  }
  cycleAtBeat(beat: Rational): Rational {
    return ratDiv(this.unit === "beats" ? ratSub(beat, this.placement.origin)
      : ratSub(this.placement.meterMap.barAtBeat(beat), this.#barOrigin), this.#length);
  }
  localBeat(cycle: Rational): Rational { return ratSub(this.beatAtCycle(cycle), this.placement.origin); }
  shiftMilliseconds(cycle: Rational, milliseconds: Rational): Rational {
    return this.cycleAtBeat(this.placement.tempoMap.shiftMilliseconds(this.beatAtCycle(cycle), milliseconds));
  }
  maxOffsetCycles(milliseconds: Rational): Rational {
    const fastest = Math.max(...this.placement.tempoMap.points.map(point => point.bpm.value));
    const shortestBar = Math.min(...this.placement.meterMap.points.map(point => point.numerator * 4 / point.denominator));
    const minimumBeats = ratMul(this.#length, this.unit === "bars" ? clockRational(shortestBar) : rational(1));
    return ratDiv(ratMul(milliseconds, clockRational(fastest)), ratMul(rational(60000), minimumBeats));
  }
  maxOffsetBeats(beats: Rational): Rational {
    const shortestBar = Math.min(...this.placement.meterMap.points.map(point => point.numerator * 4 / point.denominator));
    return ratDiv(beats, ratMul(this.#length, this.unit === "bars" ? clockRational(shortestBar) : rational(1)));
  }
  maxCycleSeconds(): Rational {
    const slowest = Math.min(...this.placement.tempoMap.points.map(point => point.bpm.value));
    const longestBar = Math.max(...this.placement.meterMap.points.map(point => point.numerator * 4 / point.denominator));
    return ratDiv(ratMul(rational(60), ratMul(this.#length, this.unit === "bars" ? clockRational(longestBar) : rational(1))), clockRational(slowest));
  }
}

export const tempoMap = (points: readonly TempoPoint[]): TempoMap => new TempoMap(points);
export const meterMap = (points: readonly MeterPoint[]): MeterMap => new MeterMap(points);
