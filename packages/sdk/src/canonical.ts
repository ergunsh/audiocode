// The single canonical JSON serializer. Every hash the SDK produces -- node
// structural hashes, instrument identity, pattern identity, the project hash --
// must be computed over exactly the bytes that reach the engine, so they all
// route through here. Three near-identical copies of this logic previously
// existed, which is how a number could be hashed one way and written another.

import { createHash } from "node:crypto";
import { AudioCodeError } from "./units.js";

/**
 * Serializes a number so the SDK and the engine agree on its text.
 *
 * A double needs up to 17 significant digits to be reproduced exactly, but at
 * that width the two JSON parsers disagree: the engine's serde_json reads
 * `97.99885899543733` (a G2 frequency) as the neighbouring double and writes it
 * back as `...32`, so an IR the SDK hashed one way the engine hashed another.
 * Any computed value can land there -- a note frequency, a percussion decay
 * divided by three -- so precision is normalized here, at the one place numbers
 * enter canonical JSON, rather than patched per field.
 *
 * 15 significant digits is the widest decimal every double round-trips through
 * unambiguously, and it is far finer than anything audible: a frequency stays
 * exact to 1e-13 Hz. Integers are emitted unchanged, so the common case is
 * byte-identical to plain JSON.
 */
export function canonicalNumber(value: number): string {
  if (!Number.isFinite(value)) throw new AudioCodeError("INVALID_UNIT_VALUE", "canonical numbers must be finite");
  if (Object.is(value, -0)) return "0";
  if (Number.isInteger(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER) return JSON.stringify(value);
  const text = JSON.stringify(Number(value.toPrecision(15)));
  // Both writers must retain plain notation: serde_json switches below 1e-5,
  // earlier than JavaScript's 1e-6 boundary. Those values previously reached
  // native validation with a mismatched structural hash; refuse them here.
  // Beyond serde_json's i64/u64 integer range, even a plain JS decimal is
  // parsed as f64 and written in exponent notation. Reject that gap too.
  // Use the normalized value: these are the actual bytes being hashed.
  const normalized = Number(text);
  if ((value !== 0 && Math.abs(normalized) < 0.00001)
    || normalized < -(2 ** 63) || normalized >= 2 ** 64
    || text.includes("e") || text.includes("E")) {
    throw new AudioCodeError("INVALID_UNIT_VALUE", `canonical numbers must be writable in plain decimal: ${text}`, { value });
  }
  return text;
}

function stringify(value: unknown, narrow: boolean): string {
  if (value === null || typeof value !== "object") {
    if (typeof value === "number") {
      if (!Number.isFinite(value)) throw new AudioCodeError("INVALID_UNIT_VALUE", "canonical numbers must be finite");
      return narrow ? canonicalNumber(value) : JSON.stringify(Object.is(value, -0) ? 0 : value);
    }
    if (value === undefined) throw new AudioCodeError("INVALID_IR", "undefined cannot appear in canonical IR");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((entry) => stringify(entry, narrow)).join(",")}]`;
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object)
    .filter((key) => object[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stringify(object[key], narrow)}`)
    .join(",")}}`;
}

/** Deterministic JSON: object keys sorted, `undefined` members dropped. */
export function canonicalStringify(value: unknown): string {
  return stringify(value, true);
}

/**
 * Deterministic JSON that preserves a number exactly.
 *
 * The 15-digit narrowing above exists so the SDK and the engine agree on IR
 * hashes. Values that are only ever *input* to the engine must not be narrowed:
 * the SDK never hashes them, and rounding a render range's end can push it past
 * the project it was derived from -- four beats at 97bpm is 2.4742291666666665
 * seconds, which narrows to 2.47422916666667, and rendering the whole project
 * by explicit range was then refused as ending past its own end.
 */
export function stableStringify(value: unknown): string {
  return stringify(value, false);
}

/** Byte identity for native source files, without JSON encoding. */
export function binaryHash(bytes: Uint8Array | string): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

export function semanticHash(value: unknown): string {
  return binaryHash(canonicalStringify(value));
}
