// Scales, keys and scale-degree melodies (API reference §18.2, §19).

import { AudioCodeError, beats, hz, type Beats, type Norm } from "./units.js";
import { pitch, type NoteName, type Pitch } from "./notes.js";

export interface Scale {
  readonly name: string;
  readonly intervals: readonly number[];
}
export interface Key {
  readonly tonic: NoteName;
  readonly mode: string;
  readonly scale: Scale;
}

export type ModeName = "major" | "minor" | "dorian" | "mixolydian" | "phrygian" | "lydian";

// Semitone offsets from the tonic. `minor` is the natural minor.
const MODES: Readonly<Record<ModeName, readonly number[]>> = Object.freeze({
  major: [0, 2, 4, 5, 7, 9, 11],
  minor: [0, 2, 3, 5, 7, 8, 10],
  dorian: [0, 2, 3, 5, 7, 9, 10],
  mixolydian: [0, 2, 4, 5, 7, 9, 10],
  phrygian: [0, 1, 3, 5, 7, 8, 10],
  lydian: [0, 2, 4, 6, 7, 9, 11],
});

export function scale(name: ModeName | readonly number[]): Scale {
  if (typeof name === "string") {
    const intervals = MODES[name];
    if (!intervals) throw new AudioCodeError("UNKNOWN_SCALE", `unknown scale: ${name}`, { scale: name });
    return Object.freeze({ name, intervals: Object.freeze([...intervals]) });
  }
  if (!Array.isArray(name) || name.length === 0) {
    throw new AudioCodeError("UNKNOWN_SCALE", "a custom scale needs at least one interval");
  }
  if (!name.every((step) => Number.isSafeInteger(step))) {
    throw new AudioCodeError("UNKNOWN_SCALE", "scale intervals must be whole semitones");
  }
  if (name.some((step, index) => index > 0 && step <= name[index - 1]!)) {
    throw new AudioCodeError("UNKNOWN_SCALE", "scale intervals must ascend");
  }
  return Object.freeze({ name: "custom", intervals: Object.freeze([...name]) });
}

const TONIC = /^[A-G](#|b)?$/;

export function key(tonic: NoteName, mode: ModeName | Scale): Key {
  if (typeof tonic !== "string" || !TONIC.test(tonic)) {
    throw new AudioCodeError("INVALID_PITCH", `invalid tonic: ${String(tonic)}`, { tonic });
  }
  const resolved = typeof mode === "string" ? scale(mode) : mode;
  if (!resolved?.intervals?.length) throw new AudioCodeError("UNKNOWN_SCALE", "key needs a scale");
  return Object.freeze({ tonic, mode: resolved.name, scale: resolved });
}

/**
 * Resolves a zero-based scale degree to a pitch.
 *
 * Degrees outside the scale wrap and carry the octave with them, in both
 * directions: in C major, degree 7 is the C an octave up and degree -1 is the B
 * below the tonic. That makes a line's shape independent of where it sits.
 */
export function degreePitch(value: number, keyValue: Key, octave: number): Pitch {
  if (!Number.isSafeInteger(value)) {
    throw new AudioCodeError("INVALID_PITCH", `a scale degree must be a whole number, got ${value}`, { degree: value });
  }
  if (!Number.isSafeInteger(octave)) {
    throw new AudioCodeError("INVALID_PITCH", `octave must be a whole number, got ${octave}`, { octave });
  }
  const steps = keyValue.scale.intervals.length;
  const index = ((value % steps) + steps) % steps;
  const wrapped = Math.floor(value / steps);
  const tonicMidi = pitch(`${keyValue.tonic}${octave}` as `${NoteName}${number}`).midi;
  const midi = tonicMidi + keyValue.scale.intervals[index]! + 12 * wrapped;
  if (midi < 0 || midi > 127) {
    throw new AudioCodeError("INVALID_PITCH", `degree ${value} in ${keyValue.tonic} ${keyValue.mode} at octave ${octave} is outside MIDI range`, { degree: value, midi });
  }
  // The same derivation `pitch()` uses, so the two agree exactly and native
  // validation's MIDI/frequency cross-check passes.
  return Object.freeze({ midi, frequency: hz(440 * 2 ** ((midi - 69) / 12)) });
}

/** Default note length when `degrees()` is not given one: one slot. */
export function slotDuration(slots: number): Beats {
  return beats(4 / slots);
}

export type DegreeOptions = {
  readonly key: Key;
  readonly octave?: number;
  readonly duration?: Beats;
  readonly velocity?: Norm;
};
