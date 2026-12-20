// Exact rational arithmetic on bigint. This is the canonical musical-time
// coordinate type (system design §14.1): pattern algebra uses
// arbitrary-precision integer arithmetic internally, reduces rationals before
// serialization, and validates them against the IR's signed 64-bit
// numerator / positive 64-bit denominator limits rather than rounding.

import { AudioCodeError } from "./units.js";

export interface Rational {
  readonly n: bigint;
  readonly d: bigint;
}

export interface RationalJson {
  readonly n: string;
  readonly d: string;
}

const I64_MIN = -(2n ** 63n);
const I64_MAX = 2n ** 63n - 1n;

function bigAbs(v: bigint): bigint {
  return v < 0n ? -v : v;
}

function bigGcd(a: bigint, b: bigint): bigint {
  let x = bigAbs(a);
  let y = bigAbs(b);
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0n ? 1n : x;
}

function normalize(n: bigint, d: bigint): Rational {
  if (d === 0n) {
    throw new AudioCodeError("INVALID_UNIT_VALUE", "rational denominator cannot be zero");
  }
  let numerator = n;
  let denominator = d;
  if (denominator < 0n) {
    numerator = -numerator;
    denominator = -denominator;
  }
  const g = bigGcd(numerator, denominator);
  if (g !== 1n) {
    numerator /= g;
    denominator /= g;
  }
  return Object.freeze({ n: numerator, d: denominator });
}

function toBigIntStrict(value: bigint | number, label: string): bigint {
  if (typeof value === "bigint") return value;
  if (!Number.isFinite(value) || !Number.isInteger(value)) {
    throw new AudioCodeError("INVALID_UNIT_VALUE", `${label} requires an integer bigint or safe integer number`, { value });
  }
  return BigInt(value);
}

export function rational(n: bigint | number, d: bigint | number = 1n): Rational {
  return normalize(toBigIntStrict(n, "rational numerator"), toBigIntStrict(d, "rational denominator"));
}

export function ratAdd(a: Rational, b: Rational): Rational {
  return normalize(a.n * b.d + b.n * a.d, a.d * b.d);
}

export function ratSub(a: Rational, b: Rational): Rational {
  return normalize(a.n * b.d - b.n * a.d, a.d * b.d);
}

export function ratMul(a: Rational, b: Rational): Rational {
  return normalize(a.n * b.n, a.d * b.d);
}

export function ratDiv(a: Rational, b: Rational): Rational {
  if (b.n === 0n) {
    throw new AudioCodeError("INVALID_UNIT_VALUE", "rational division by zero");
  }
  return normalize(a.n * b.d, a.d * b.n);
}

export function ratNeg(a: Rational): Rational {
  return Object.freeze({ n: -a.n, d: a.d });
}

export function ratCmp(a: Rational, b: Rational): -1 | 0 | 1 {
  const lhs = a.n * b.d;
  const rhs = b.n * a.d;
  if (lhs < rhs) return -1;
  if (lhs > rhs) return 1;
  return 0;
}

export function ratEq(a: Rational, b: Rational): boolean {
  return ratCmp(a, b) === 0;
}

export function ratLt(a: Rational, b: Rational): boolean {
  return ratCmp(a, b) < 0;
}

export function ratLte(a: Rational, b: Rational): boolean {
  return ratCmp(a, b) <= 0;
}

export function ratGt(a: Rational, b: Rational): boolean {
  return ratCmp(a, b) > 0;
}

export function ratGte(a: Rational, b: Rational): boolean {
  return ratCmp(a, b) >= 0;
}

// Floor division, correct for negatives: floor(n/d) with d > 0 always (by
// invariant), so the truncating bigint division only needs adjusting when
// there is a nonzero remainder and the numerator is negative.
export function ratFloor(a: Rational): bigint {
  const q = a.n / a.d;
  const r = a.n % a.d;
  return r !== 0n && r < 0n ? q - 1n : q;
}

export function ratIsInt(a: Rational): boolean {
  return a.d === 1n;
}

// Lossy, for display/conversion only.
export function ratNum(a: Rational): number {
  return Number(a.n) / Number(a.d);
}

// Authored timing uses the number's shortest round-tripping decimal spelling.
// Keep offsets and note lengths on the same basis when computing note ends.
export function ratFromDecimal(value: number): Rational {
  if (!Number.isFinite(value)) {
    throw new AudioCodeError("INVALID_UNIT_VALUE", "rational conversion requires a finite number", { value });
  }
  if (Number.isSafeInteger(value)) return rational(value);
  const [mantissa, exponent = "0"] = String(value).split("e");
  const [whole, fraction = ""] = mantissa!.split(".");
  const digits = BigInt(`${whole}${fraction}`);
  const scale = fraction.length - Number(exponent);
  return scale < 0 ? rational(digits * 10n ** BigInt(-scale)) : rational(digits, 10n ** BigInt(scale));
}

// Exact for any finite double: decompose the IEEE754 bit pattern into
// sign * mantissa * 2^exponent and fold the power of two into numerator or
// denominator, so the result is bit-for-bit exact for the value the double
// actually holds (not the decimal literal the caller may have intended).
export function ratFromNumber(v: number): Rational {
  if (!Number.isFinite(v)) {
    throw new AudioCodeError("INVALID_UNIT_VALUE", "rational conversion requires a finite number", { value: v });
  }
  if (v === 0) return RAT_ZERO;

  const buffer = new ArrayBuffer(8);
  const view = new DataView(buffer);
  view.setFloat64(0, v);
  const hi = view.getUint32(0);
  const lo = view.getUint32(4);

  const sign = (hi >>> 31) === 1 ? -1n : 1n;
  const biasedExponent = (hi >>> 20) & 0x7ff;
  const mantissaHigh = BigInt(hi & 0xfffff);
  const mantissaLow = BigInt(lo >>> 0);
  let mantissa = (mantissaHigh << 32n) | mantissaLow;
  let exponent: bigint;
  if (biasedExponent === 0) {
    // Subnormal: value = sign * mantissa * 2^-1074.
    exponent = -1074n;
  } else {
    // Normal: value = sign * (2^52 + mantissa) * 2^(biasedExponent - 1075).
    mantissa |= 1n << 52n;
    exponent = BigInt(biasedExponent) - 1075n;
  }

  let n = sign * mantissa;
  let d = 1n;
  if (exponent >= 0n) {
    n <<= exponent;
  } else {
    d <<= -exponent;
  }
  return normalize(n, d);
}

export function ratMin(a: Rational, b: Rational): Rational {
  return ratLte(a, b) ? a : b;
}

export function ratMax(a: Rational, b: Rational): Rational {
  return ratGte(a, b) ? a : b;
}

export const RAT_ZERO: Rational = Object.freeze({ n: 0n, d: 1n });
export const RAT_ONE: Rational = Object.freeze({ n: 1n, d: 1n });

export function ratToJson(a: Rational): RationalJson {
  return { n: a.n.toString(), d: a.d.toString() };
}

export function ratFromJson(v: { n: string; d: string }): Rational {
  let n: bigint;
  let d: bigint;
  try {
    n = BigInt(v.n);
    d = BigInt(v.d);
  } catch {
    throw new AudioCodeError("INVALID_UNIT_VALUE", "rational JSON must encode base-10 integer strings", { value: v });
  }
  return normalize(n, d);
}

// Numerator must fit signed 64-bit, denominator must be a positive
// signed-64-bit value; never rounds to stay in range.
export function assertRationalLimits(a: Rational, where: string): void {
  if (a.n < I64_MIN || a.n > I64_MAX || a.d < 1n || a.d > I64_MAX) {
    throw new AudioCodeError("PATTERN_RESOURCE_LIMIT", `rational value out of signed 64-bit range at ${where}`, { where, n: a.n.toString(), d: a.d.toString() });
  }
}
