import { AudioCodeError, beats, hz, norm, type Beats, type DbGain, type Hz, type Norm } from "./units.js";

export type NoteName = "C" | "C#" | "Db" | "D" | "D#" | "Eb" | "E" | "F" | "F#" | "Gb" | "G" | "G#" | "Ab" | "A" | "A#" | "Bb" | "B";
export interface Pitch { readonly midi: number; readonly frequency: Hz }
const PITCH = /^([A-G](?:#|b)?)(-?\d+)$/;
const SEMITONES: Readonly<Record<NoteName, number>> = Object.freeze({ C: 0, "C#": 1, Db: 1, D: 2, "D#": 3, Eb: 3, E: 4, F: 5, "F#": 6, Gb: 6, G: 7, "G#": 8, Ab: 8, A: 9, "A#": 10, Bb: 10, B: 11 });

export function pitch(value: `${NoteName}${number}`): Pitch {
  const parsed = PITCH.exec(value);
  if (!parsed) throw new AudioCodeError("INVALID_PITCH", `invalid pitch: ${value}`);
  const name = parsed[1] as NoteName; const octave = Number(parsed[2]);
  const midi = (octave + 1) * 12 + SEMITONES[name];
  if (!Number.isSafeInteger(midi) || midi < 0 || midi > 127) throw new AudioCodeError("INVALID_PITCH", `pitch is outside MIDI range: ${value}`);
  return Object.freeze({ midi, frequency: hz(440 * (2 ** ((midi - 69) / 12))) });
}
function asPitch(value: Pitch | string): Pitch { return typeof value === "string" ? pitch(value as `${NoteName}${number}`) : value; }

export interface NoteSpec {
  readonly pitch: Pitch;
  readonly duration: Beats;
  readonly velocity: Norm;
  readonly articulation?: string;
  readonly gate: Norm;
}
export function validateNoteSpec(spec: NoteSpec): NoteSpec {
  if (!Number.isSafeInteger(spec.pitch?.midi) || spec.pitch.midi < 0 || spec.pitch.midi > 127 || spec.pitch.frequency?.unit !== "hz" || !Number.isFinite(spec.pitch.frequency.value) || spec.pitch.frequency.value <= 0) throw new AudioCodeError("INVALID_PITCH", "note pitch must be a valid MIDI pitch with positive frequency");
  const expectedFrequency = 440 * (2 ** ((spec.pitch.midi - 69) / 12));
  if (Math.abs(spec.pitch.frequency.value - expectedFrequency) > expectedFrequency * 1e-12) throw new AudioCodeError("INVALID_PITCH", "pitch MIDI and frequency must agree");
  if (spec.duration?.unit !== "beats" || !Number.isFinite(spec.duration.value)) throw new AudioCodeError("INVALID_NOTE", "note duration must be finite Beats");
  if (spec.velocity?.unit !== "norm" || !Number.isFinite(spec.velocity.value) || spec.velocity.value < 0 || spec.velocity.value > 1) throw new AudioCodeError("INVALID_NOTE", "note velocity must be a Norm");
  if (spec.gate?.unit !== "norm" || !Number.isFinite(spec.gate.value) || spec.gate.value < 0 || spec.gate.value > 1) throw new AudioCodeError("INVALID_NOTE", "note gate must be a Norm");
  if (spec.duration.value <= 0) throw new AudioCodeError("INVALID_NOTE", "note duration must be positive");
  if (spec.articulation !== undefined && (!spec.articulation || spec.articulation.trim() !== spec.articulation)) throw new AudioCodeError("INVALID_ARTICULATION", "articulation must be a non-empty trimmed string");
  return Object.freeze(spec);
}

/** Applies defaults and validates one authored note. */
export function noteSpec(
  value: Pitch | string,
  options: { duration?: Beats; velocity?: Norm; articulation?: string; gate?: Norm } = {},
): NoteSpec {
  return validateNoteSpec({
    pitch: asPitch(value),
    duration: options.duration ?? beats(1),
    velocity: options.velocity ?? norm(0.8),
    ...(options.articulation === undefined ? {} : { articulation: options.articulation }),
    gate: options.gate ?? norm(1),
  });
}

export interface BeatRational { readonly numerator: string; readonly denominator: string }
const I64 = 9_223_372_036_854_775_807n;
function gcd(left: bigint, right: bigint): bigint { let a = left < 0n ? -left : left; let b = right < 0n ? -right : right; while (b) [a, b] = [b, a % b]; return a; }
/** Converts the authoring number to a reduced exact decimal rational for IR. */
export function beatRational(value: Beats): BeatRational {
  if (!Number.isFinite(value.value)) throw new AudioCodeError("PATTERN_RESOURCE_LIMIT", "beat value must be finite");
  const text = String(Object.is(value.value, -0) ? 0 : value.value);
  const parts = text.toLowerCase().split("e"); const coefficient = parts[0]!; const exponent = parts[1] === undefined ? 0 : Number(parts[1]);
  const negative = coefficient.startsWith("-"); const unsigned = negative ? coefficient.slice(1) : coefficient;
  const decimal = unsigned.split("."); const digits = `${decimal[0] ?? "0"}${decimal[1] ?? ""}`.replace(/^0+(?=\d)/, "") || "0";
  const scale = (decimal[1]?.length ?? 0) - exponent;
  let numerator = BigInt(digits) * (negative ? -1n : 1n); let denominator = 1n;
  if (scale >= 0) denominator = 10n ** BigInt(scale); else numerator *= 10n ** BigInt(-scale);
  const divisor = gcd(numerator, denominator); numerator /= divisor; denominator /= divisor;
  if (numerator < -I64 || numerator > I64 || denominator < 1n || denominator > I64) throw new AudioCodeError("PATTERN_RESOURCE_LIMIT", "beat value exceeds signed 64-bit rational limits");
  return Object.freeze({ numerator: numerator.toString(), denominator: denominator.toString() });
}

/** Converts an exact rational to the canonical signed-64/positive-64 IR pair. */
export function beatRationalFrom(numerator: bigint, denominator: bigint): BeatRational {
  if (denominator === 0n) throw new AudioCodeError("PATTERN_RESOURCE_LIMIT", "beat denominator must be non-zero");
  let n = numerator;
  let d = denominator;
  if (d < 0n) { n = -n; d = -d; }
  const divisor = gcd(n, d) || 1n;
  n /= divisor; d /= divisor;
  if (n < -I64 || n > I64 || d < 1n || d > I64) {
    throw new AudioCodeError("PATTERN_RESOURCE_LIMIT", "beat value exceeds signed 64-bit rational limits");
  }
  return Object.freeze({ numerator: n.toString(), denominator: d.toString() });
}
