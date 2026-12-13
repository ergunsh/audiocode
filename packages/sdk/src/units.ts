export interface Unit<K extends string> {
  readonly unit: K;
  readonly value: number;
}

export interface FrequencyBand {
  readonly kind: "frequency-band";
  readonly low: Hz;
  readonly high: Hz;
}

export interface TimeRange {
  readonly kind: "time-range";
  readonly start: Seconds;
  readonly end: Seconds;
}

export interface Hz extends Unit<"hz"> {
  plus(value: Octaves | Semitones | Cents): Hz;
  minus(value: Octaves | Semitones | Cents): Hz;
  times(value: Ratio): Hz;
}
export interface Ms extends Unit<"ms"> { times(value: number): Ms; dividedBy(value: number): Ms }
export interface Seconds extends Unit<"seconds"> { times(value: number): Seconds; dividedBy(value: number): Seconds }
export interface DbGain extends Unit<"db-gain"> { plus(value: DbGain): DbGain; minus(value: DbGain): DbGain }
export interface DbFS extends Unit<"dbfs"> {}
export interface DbTP extends Unit<"dbtp"> {}
export interface Bipolar extends Unit<"bipolar"> {}
export interface Norm extends Unit<"norm"> {}
export interface Ratio extends Unit<"ratio"> {}
export interface QFactor extends Unit<"q"> {}
export interface Bpm extends Unit<"bpm"> {}
export interface Beats extends Unit<"beats"> { times(value: number): Beats; dividedBy(value: number): Beats }
export interface Bars extends Unit<"bars"> { times(value: number): Bars; dividedBy(value: number): Bars }
export interface Cycles extends Unit<"cycles"> { times(value: number): Cycles; dividedBy(value: number): Cycles }
export interface BeatRange { readonly kind: "beat-range"; readonly start: Beats; readonly end: Beats }
export interface BarRange { readonly kind: "bar-range"; readonly start: Bars; readonly end: Bars }
export interface Octaves extends Unit<"octaves"> {}
export interface Semitones extends Unit<"semitones"> {}
export interface Cents extends Unit<"cents"> {}

export class AudioCodeError extends Error {
  readonly code: string;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(code: string, message: string, details?: Readonly<Record<string, unknown>>) {
    super(message);
    this.name = "AudioCodeError";
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

function finite(value: number, unit: string): number {
  if (!Number.isFinite(value)) {
    throw new AudioCodeError("INVALID_UNIT_VALUE", `${unit} requires a finite number`, { unit, value });
  }
  return Object.is(value, -0) ? 0 : value;
}

function simple<K extends string>(unit: K, value: number): Unit<K> {
  return Object.freeze({ unit, value: finite(value, unit) });
}

function duration<K extends "ms" | "seconds" | "beats" | "bars" | "cycles">(unit: K, value: number): Unit<K> & { times(n: number): unknown; dividedBy(n: number): unknown } {
  const base = finite(value, unit);
  const make = (next: number) => duration(unit, next);
  const result = { unit, value: base } as Unit<K> & { times(n: number): unknown; dividedBy(n: number): unknown };
  Object.defineProperties(result, {
    times: { enumerable: false, value(n: number) { return make(base * finite(n, "scalar")); } },
    dividedBy: { enumerable: false, value(n: number) {
      finite(n, "scalar");
      if (n === 0) throw new AudioCodeError("INVALID_UNIT_VALUE", "division by zero");
      return make(base / n);
    } },
  });
  return Object.freeze(result);
}

function pitchRatio(value: Octaves | Semitones | Cents): number {
  const semis = value.unit === "octaves" ? value.value * 12 : value.unit === "cents" ? value.value / 100 : value.value;
  return 2 ** (semis / 12);
}

export function hz(value: number): Hz;
export function hz(from: number, to: number): FrequencyBand;
export function hz(value: number, to?: number): Hz | FrequencyBand {
  if (to !== undefined) {
    const low = hz(value);
    const high = hz(to);
    if (high.value <= low.value) throw new AudioCodeError("INVALID_UNIT_VALUE", "frequency band end must be greater than start");
    return Object.freeze({ kind: "frequency-band", low, high });
  }
  const base = finite(value, "hz");
  if (base <= 0) throw new AudioCodeError("INVALID_UNIT_VALUE", "frequency must be positive");
  const result = { unit: "hz" as const, value: base } as Hz;
  Object.defineProperties(result, {
    plus: { enumerable: false, value(offset: Octaves | Semitones | Cents) { return hz(base * pitchRatio(offset)); } },
    minus: { enumerable: false, value(offset: Octaves | Semitones | Cents) { return hz(base / pitchRatio(offset)); } },
    times: { enumerable: false, value(factor: Ratio) { return hz(base * factor.value); } },
  });
  return Object.freeze(result);
}

export const khz = (value: number): Hz => hz(finite(value, "khz") * 1000);
export const ms = (value: number): Ms => duration("ms", value) as Ms;
export function sec(value: number): Seconds;
export function sec(from: number, to: number): TimeRange;
export function sec(value: number, to?: number): Seconds | TimeRange {
  if (to !== undefined) {
    const start = duration("seconds", value) as Seconds;
    const end = duration("seconds", to) as Seconds;
    if (end.value <= start.value) throw new AudioCodeError("INVALID_TIME_RANGE", "range end must be greater than start");
    return Object.freeze({ kind: "time-range", start, end });
  }
  return duration("seconds", value) as Seconds;
}

export const dB = (value: number): DbGain => {
  const base = finite(value, "db-gain");
  const result = { unit: "db-gain" as const, value: base } as DbGain;
  Object.defineProperties(result, {
    plus: { enumerable: false, value: (v: DbGain) => dB(base + v.value) },
    minus: { enumerable: false, value: (v: DbGain) => dB(base - v.value) },
  });
  return Object.freeze(result);
};
export const dbfs = (value: number): DbFS => simple("dbfs", value);
export const dbtp = (value: number): DbTP => simple("dbtp", value);
export const bipolar = (value: number): Bipolar => {
  if (value < -1 || value > 1) throw new AudioCodeError("INVALID_UNIT_VALUE", "bipolar must be between -1 and 1");
  return simple("bipolar", value);
};
export const norm = (value: number): Norm => {
  if (value < 0 || value > 1) throw new AudioCodeError("INVALID_UNIT_VALUE", "norm must be between 0 and 1");
  return simple("norm", value);
};
export const ratio = (value: number): Ratio => {
  if (value <= 0) throw new AudioCodeError("INVALID_UNIT_VALUE", "ratio must be positive");
  return simple("ratio", value);
};
export const q = (value: number): QFactor => {
  if (value <= 0) throw new AudioCodeError("INVALID_UNIT_VALUE", "q must be positive");
  return simple("q", value);
};
export const bpm = (value: number): Bpm => {
  if (value <= 0) throw new AudioCodeError("INVALID_UNIT_VALUE", "bpm must be positive");
  return simple("bpm", value);
};
export const octaves = (value: number): Octaves => simple("octaves", value);
export const semitones = (value: number): Semitones => simple("semitones", value);
export const cents = (value: number): Cents => simple("cents", value);

export function assertDuration(value: Ms | Seconds, parameter: string): void {
  if (value.value < 0) throw new AudioCodeError("INVALID_UNIT_VALUE", `${parameter} may not be negative`, { parameter });
}

// Musical-time units (system design §14.1). Unlike ms/sec, these may be
// negative: signed offsets are required by pattern transforms such as
// `off()` and `nudge()`.
export function beats(value: number): Beats;
export function beats(from: number, to: number): BeatRange;
export function beats(value: number, to?: number): Beats | BeatRange {
  if (to !== undefined) {
    const start = duration("beats", value) as Beats;
    const end = duration("beats", to) as Beats;
    if (end.value <= start.value) throw new AudioCodeError("INVALID_TIME_RANGE", "range end must be greater than start");
    return Object.freeze({ kind: "beat-range", start, end });
  }
  return duration("beats", value) as Beats;
}

export function bars(value: number): Bars;
export function bars(from: number, to: number): BarRange;
export function bars(value: number, to?: number): Bars | BarRange {
  if (to !== undefined) {
    const start = duration("bars", value) as Bars;
    const end = duration("bars", to) as Bars;
    if (end.value <= start.value) throw new AudioCodeError("INVALID_TIME_RANGE", "range end must be greater than start");
    return Object.freeze({ kind: "bar-range", start, end });
  }
  return duration("bars", value) as Bars;
}

export function cycles(value: number): Cycles {
  return duration("cycles", value) as Cycles;
}
