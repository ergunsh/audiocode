// Independent oracle for the decimal seconds serialized in native JSON requests.
// Multiplying binary floats can round a near-half frame to an exact half first.
export function nearestFrame(seconds, sampleRate = 48000) {
  if (!Number.isFinite(seconds) || seconds < 0 || !Number.isSafeInteger(sampleRate) || sampleRate <= 0) throw new RangeError('invalid frame coordinate');
  const [coefficient, exponent = '0'] = String(seconds).toLowerCase().split('e');
  const [whole, fraction = ''] = coefficient.split('.');
  const power = Number(exponent) - fraction.length;
  let numerator = BigInt(whole + fraction) * BigInt(sampleRate);
  const denominator = power < 0 ? 10n ** BigInt(-power) : 1n;
  if (power > 0) numerator *= 10n ** BigInt(power);
  const lower = numerator / denominator, remainder = numerator % denominator;
  const rounded = lower + (2n * remainder > denominator || (2n * remainder === denominator && lower % 2n === 1n) ? 1n : 0n);
  const result = Number(rounded);
  if (!Number.isSafeInteger(result)) throw new RangeError('frame coordinate exceeds safe integer range');
  return result;
}
