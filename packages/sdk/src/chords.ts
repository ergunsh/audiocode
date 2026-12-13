// Harmony lowers to ordinary pitches; native execution never parses symbols.
import { AudioCodeError, hz } from "./units.js";
import { pitch, type Pitch, type NoteName } from "./notes.js";

export interface Chord { readonly pitches: readonly Pitch[] }
export interface VoicingOptions {
  readonly range?: readonly [Pitch, Pitch];
  readonly spread?: "close" | "open";
  readonly inversion?: number;
}
const ROOT = "(?:C#|Db|D#|Eb|F#|Gb|G#|Ab|A#|Bb|[CDEFGAB])";
const ROOT_NAME = new RegExp(`^${ROOT}$`);
const BODY = new RegExp(`^(maj|dim|aug|sus2|sus4|m)?(maj7|13|11|9|7|6)?((?:b5|#5|b9|#9|#11|b13)*)(?:/(${ROOT}))?$`);
function options(value: unknown, allowed: readonly string[], code: string): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)
    || Reflect.ownKeys(value).some(key => typeof key !== "string" || !allowed.includes(key)))
    throw new AudioCodeError(code, "unsupported harmony options");
}
function midiPitch(midi: number): Pitch {
  if (!Number.isSafeInteger(midi) || midi < 0 || midi > 127)
    throw new AudioCodeError("INVALID_PITCH", "harmony pitch is outside MIDI range", {midi});
  return Object.freeze({midi,frequency:hz(440 * 2 ** ((midi - 69) / 12))});
}
function checkedMidi(value: Pitch): number {
  if (value === null || typeof value !== "object" || !Number.isSafeInteger(value.midi)
    || value.midi < 0 || value.midi > 127 || value.frequency?.unit !== "hz"
    || !Number.isFinite(value.frequency.value)
    || Math.abs(value.frequency.value - 440 * 2 ** ((value.midi - 69) / 12)) > 1e-12 * value.frequency.value)
    throw new AudioCodeError("INVALID_PITCH", "harmony requires matching MIDI and frequency values");
  return value.midi;
}
function result(values: readonly number[]): Chord {
  return Object.freeze({pitches:Object.freeze([...new Set(values)].sort((a,b)=>a-b).map(midiPitch))});
}

export function chord(symbol: string, o: {readonly octave?: number} = {}): Chord {
  options(o,["octave"],"CHORD_SYNTAX");
  if (typeof symbol !== "string" || symbol.length > 256)
    throw new AudioCodeError("CHORD_SYNTAX", "chord symbol must be a bounded string");
  // Consume an accidental as part of the root once. Never backtrack C#5 into
  // C with an altered fifth when the C# suffix is unsupported.
  const rootName = /^[A-G][#b]?/.exec(symbol)?.[0];
  const suffix = rootName && ROOT_NAME.test(rootName) ? BODY.exec(symbol.slice(rootName.length)) : null;
  const parsed = suffix ? [symbol,rootName!,...suffix.slice(1)] : null;
  if (!parsed) throw new AudioCodeError("CHORD_SYNTAX", "unsupported chord symbol", {symbol});
  const octave = o.octave === undefined ? 4 : o.octave;
  if (!Number.isSafeInteger(octave)) throw new AudioCodeError("INVALID_PITCH", "chord octave must be a safe integer");
  const root = pitch(`${parsed[1]}${octave}` as `${NoteName}${number}`).midi;
  const quality = parsed[2] ?? "", extension = parsed[3] ?? "";
  const degrees = new Map<number,number>([[1,0],[3,quality === "m" || quality === "dim" ? 3 : 4],[5,quality === "dim" ? 6 : quality === "aug" ? 8 : 7]]);
  if (quality === "sus2" || quality === "sus4") {degrees.delete(3);degrees.set(quality === "sus2" ? 2 : 4,quality === "sus2" ? 2 : 5);}
  if (extension === "6") degrees.set(6,9);
  else if (extension) {
    degrees.set(7,extension === "maj7" || quality === "maj" ? 11 : quality === "dim" ? 9 : 10);
    if (["9","11","13"].includes(extension)) degrees.set(9,14);
    if (["11","13"].includes(extension)) degrees.set(11,17);
    if (extension === "13") degrees.set(13,21);
  }
  // Distinct alterations of one degree coexist; repeated tokens are idempotent.
  const altered = new Set<number>();
  for (const token of parsed[4]!.matchAll(/(b|#)(5|9|11|13)/g)) {
    const degree = Number(token[2]);
    degrees.delete(degree);
    const natural = ({5:7,9:14,11:17,13:21} as Record<number,number>)[degree]!;
    altered.add(natural + (token[1] === "b" ? -1 : 1));
  }
  const values = [...degrees.values(),...altered].map(interval=>root+interval);
  if (parsed[5]) {
    const bassClass = pitch(`${parsed[5]}4` as `${NoteName}${number}`).midi % 12;
    const lowest = Math.min(...values);
    if (lowest % 12 !== bassClass) values.push(lowest - ((lowest - bassClass + 120) % 12));
  }
  return result(values);
}

export function voicing(value: Chord, o: VoicingOptions = {}): Chord {
  options(o,["range","spread","inversion"],"INVALID_VOICING");
  if (value === null || typeof value !== "object" || !Array.isArray(value.pitches) || value.pitches.length === 0 || value.pitches.length > 128)
    throw new AudioCodeError("INVALID_VOICING", "voicing requires one to 128 pitches");
  const notes = [...new Set(value.pitches.map(checkedMidi))].sort((a,b)=>a-b);
  const inversion = o.inversion === undefined ? 0 : o.inversion, spread = o.spread === undefined ? "close" : o.spread;
  if (!Number.isSafeInteger(inversion) || Math.abs(inversion) > 128 || !["close","open"].includes(spread))
    throw new AudioCodeError("INVALID_VOICING", "invalid inversion or spread");
  for (let i=0;i<Math.abs(inversion);i++) {
    if (inversion > 0) {
      const low=notes.shift()!; const high=notes.at(-1) ?? low;
      notes.push(low+12*Math.max(1,Math.floor((high-low)/12)+1));
    } else {
      const high=notes.pop()!; const low=notes[0] ?? high;
      notes.unshift(high-12*Math.max(1,Math.floor((high-low)/12)+1));
    }
  }
  // Open position is drop-two: lower the second-highest voice one octave.
  if (spread === "open" && notes.length >= 3) {notes[notes.length-2]! -= 12;notes.sort((a,b)=>a-b);}
  if (o.range !== undefined) {
    if (!Array.isArray(o.range) || o.range.length !== 2) throw new AudioCodeError("INVALID_VOICING", "voicing range needs two pitches");
    const low=checkedMidi(o.range[0]),high=checkedMidi(o.range[1]);
    if (low>high) throw new AudioCodeError("INVALID_VOICING", "voicing range must ascend");
    const minimum=Math.ceil((low-notes[0]!)/12),maximum=Math.floor((high-notes.at(-1)!)/12);
    if (minimum>maximum) throw new AudioCodeError("INVALID_VOICING", "voicing does not fit the requested range");
    const shift=12*Math.max(minimum,Math.min(0,maximum));
    for(let i=0;i<notes.length;i++)notes[i]! += shift;
  }
  return result(notes);
}
