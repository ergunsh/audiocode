// Independent verification mathematics; never imported by the engine or SDK.
import assert from "node:assert/strict";

export function fft(input, imaginary, inverse = false) {
  const n = input.length;
  assert.ok(n > 1 && (n & (n - 1)) === 0, "radix-two extent");
  const real = Float64Array.from(input);
  const imag = imaginary ? Float64Array.from(imaginary) : new Float64Array(n);
  assert.equal(imag.length, n);
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [real[i], real[j]] = [real[j], real[i]];
      [imag[i], imag[j]] = [imag[j], imag[i]];
    }
  }
  for (let size = 2; size <= n; size *= 2) {
    const angle = (inverse ? 2 : -2) * Math.PI / size;
    const wr = Math.cos(angle), wi = Math.sin(angle);
    for (let base = 0; base < n; base += size) {
      let tr = 1, ti = 0;
      for (let j = 0; j < size / 2; j++) {
        const a = base + j, b = a + size / 2;
        const br = real[b] * tr - imag[b] * ti;
        const bi = real[b] * ti + imag[b] * tr;
        real[b] = real[a] - br; imag[b] = imag[a] - bi;
        real[a] += br; imag[a] += bi;
        const next = tr * wr - ti * wi;
        ti = tr * wi + ti * wr; tr = next;
      }
    }
  }
  if (inverse) for (let i = 0; i < n; i++) { real[i] /= n; imag[i] /= n; }
  return { real, imag };
}

// Complex Fourier-series coefficients for phase p in [0,1): saw=2p-1,
// triangle=1-4|p-.5|, pulse=+1 for p<width and -1 otherwise.
export function coefficient(wave, harmonic, width = 0.5) {
  if (harmonic === 0) return [wave === "square" ? 2 * width - 1 : 0, 0];
  if (wave === "sine") return harmonic === 1 ? [0, -0.5] : [0, 0];
  if (wave === "saw") return [0, 1 / (Math.PI * harmonic)];
  if (wave === "triangle") return [harmonic % 2 ? -4 / (Math.PI * harmonic) ** 2 : 0, 0];
  assert.equal(wave, "square");
  return [Math.sin(2 * Math.PI * harmonic * width) / (Math.PI * harmonic),
    -(1 - Math.cos(2 * Math.PI * harmonic * width)) / (Math.PI * harmonic)];
}

const energyDb = (numerator, denominator) => {
  assert.ok(denominator > 0 && numerator >= 0);
  return numerator === 0 ? null : 10 * Math.log10(numerator / denominator);
};

export function oscillatorSpectrum(pcm, { rate, size, start, bin, wave, width = 0.5, gain }) {
  assert.ok(size >= rate && start + size <= pcm.length, "at least one stationary second");
  const { real, imag } = fft(pcm.subarray(start, start + size));
  const admitted = new Set([0]);
  let wantedEnergy = 0, actualEnergy = 0, harmonicError = 0;
  let fundamentalErrorDb;
  for (let h = 0; h * bin < size / 2; h++) {
    const k = h * bin;
    const [cr, ci] = coefficient(wave, h, width);
    // Zero-valued even harmonics are not admitted just because they are an
    // integer multiple of the fundamental. DC is measured separately below.
    if (Math.hypot(cr, ci) < 1e-14 && h !== 0) continue;
    admitted.add(k);
    const phase = 2 * Math.PI * k * start / size;
    const er = gain * (cr * Math.cos(phase) - ci * Math.sin(phase));
    const ei = gain * (cr * Math.sin(phase) + ci * Math.cos(phase));
    const ar = real[k] / size, ai = imag[k] / size;
    const weight = h === 0 ? 1 : 2;
    wantedEnergy += weight * (er * er + ei * ei);
    if (h !== 0) actualEnergy += weight * (ar * ar + ai * ai);
    harmonicError += weight * ((ar - er) ** 2 + (ai - ei) ** 2);
    if (h === 1) fundamentalErrorDb = 20 * Math.log10(Math.hypot(ar, ai) / Math.hypot(er, ei));
  }
  let aliasEnergy = 0;
  for (let k = 1; k <= size / 2; k++) if (!admitted.has(k))
    aliasEnergy += (k === size / 2 ? 1 : 2) * (real[k] ** 2 + imag[k] ** 2) / size ** 2;
  return { aliasDb: energyDb(aliasEnergy, actualEnergy), fundamentalErrorDb,
    validHarmonicErrorDb: energyDb(harmonicError, wantedEnergy),
    dc: real[0] / size, expectedDc: gain * coefficient(wave, 0, width)[0],
    admittedBins: admitted.size, measuredFrames: size, startFrame: start };
}

export function originalOscillatorSpectrum(pcm, wave, gain) {
  const rate = 48000, start = 4800, size = 48000, frequency = 10000;
  assert.ok(start + size <= pcm.length);
  let energy = 0, dc = 0, admittedEnergy = 0, referenceEnergy = 0, error = 0;
  for (let n = start; n < start + size; n++) { energy += pcm[n] ** 2 / size; dc += pcm[n] / size; }
  let fundamentalErrorDb;
  for (let h = 1; h * frequency < rate / 2; h++) {
    const [cr, ci] = coefficient(wave, h);
    if (Math.hypot(cr, ci) < 1e-14) continue;
    let real = 0, imag = 0;
    for (let n = start; n < start + size; n++) {
      const phase = 2 * Math.PI * h * frequency * n / rate;
      real += pcm[n] * Math.cos(phase) / size;
      imag -= pcm[n] * Math.sin(phase) / size;
    }
    admittedEnergy += 2 * (real * real + imag * imag);
    referenceEnergy += 2 * gain * gain * (cr * cr + ci * ci);
    error += 2 * ((real - gain * cr) ** 2 + (imag - gain * ci) ** 2);
    if (h === 1) fundamentalErrorDb = 20 * Math.log10(Math.hypot(real, imag) / (gain * Math.hypot(cr, ci)));
  }
  return { aliasDb: energyDb(Math.max(0, energy - dc * dc - admittedEnergy), admittedEnergy),
    fundamentalErrorDb, validHarmonicErrorDb: energyDb(error, referenceEnergy), dc, expectedDc: 0,
    measuredFrames: size, startFrame: start, method: "direct projection plus independent time-domain Parseval residual; numerical floor -120 dB" };
}

// Closest coherent bins whose authored Hz value survives the native f32
// frequency boundary exactly. Neighbor cases use the immediately adjacent
// representable coherent bins, not a detuned finite-window approximation.
export function pitchMatrix(rate, size) {
  const rows = [];
  for (let index = 0; index <= 6; index++) {
    const targetHz = 55 * (10_000 / 55) ** (index / 6);
    let center = Math.round(targetHz * size / rate);
    const valid = bin => Math.fround(bin * rate / size) === bin * rate / size;
    for (let distance = 0; !valid(center); distance++) {
      const near = Math.round(targetHz * size / rate);
      center = valid(near - distance) ? near - distance : near + distance;
    }
    let lower = center - 1, upper = center + 1;
    while (!valid(lower)) lower--;
    while (!valid(upper)) upper++;
    for (const [neighbor, bin] of [[-1, lower], [0, center], [1, upper]])
      rows.push({ targetHz, neighbor, bin, frequency: bin * rate / size });
  }
  return rows;
}

export function directConvolution(input, impulse, frames = input.length) {
  return Float64Array.from({ length: frames }, (_, n) => {
    let sum = 0;
    for (let k = 0; k < impulse.length && k <= n; k++)
      if (n - k < input.length) sum += input[n - k] * impulse[k];
    return sum;
  });
}

// Exact signed rational rounding, independent of SDK/native time utilities.
export function roundEven(numerator, denominator) {
  assert.ok(denominator > 0n);
  const sign = numerator < 0n ? -1n : 1n;
  const n = numerator * sign, q = n / denominator, remainder = n % denominator;
  return sign * (q + (2n * remainder > denominator ||
    (2n * remainder === denominator && q % 2n !== 0n) ? 1n : 0n));
}

export function controlAt(frame, rate, points, interpolation) {
  const timeMs = frame * 1000 / rate;
  if (timeMs < points[0][0]) return points[0][1];
  for (let i = 1; i < points.length; i++) {
    const [end, b] = points[i], [start, a] = points[i - 1];
    if (timeMs < end) return interpolation === "step" ? a : a + (b - a) * (timeMs - start) / (end - start);
  }
  return points.at(-1)[1];
}
