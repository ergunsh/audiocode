//! Independent Fourier accumulators share weights, never their reduction order.
//! This is a disposable memo of the pure oscillator function, not audio state.
use super::{PI, Shape, TAU, harmonic_weight, sample};

const LANES: usize = 8;

// Only the upper taper differs from unity. Cache its first 64 weights inline
// instead of reserving a worst-case taper in every oscillator of every voice.
// Lower fundamentals can have a longer taper. Evaluate those remaining terms
// with the identical scalar function, without allocating or dropping partials.
const TAPER_WEIGHTS: usize = 64;

#[derive(Clone, Copy)]
struct WeightCache {
    increment: f64,
    count: usize,
    unity: usize,
    values: [f64; TAPER_WEIGHTS],
}

impl Default for WeightCache {
    fn default() -> Self {
        Self {
            increment: 0.0,
            count: 0,
            unity: 0,
            values: [0.0; TAPER_WEIGHTS],
        }
    }
}

impl WeightCache {
    fn prepare(&mut self, increment: f64) {
        if self.count != 0 && self.increment.to_bits() == increment.to_bits() {
            return;
        }
        self.increment = increment;
        self.count = ((0.49 / increment).ceil() as usize).clamp(1, 4096);
        self.unity = self.count;
        // Compare the same product as harmonic_weight, including its rounding
        // at the cutoff and its unconditional fundamental.
        while self.unity > 1 && self.unity as f64 * increment > 0.45 {
            self.unity -= 1;
        }
        for harmonic in self.unity + 1..=self.count.min(self.unity + TAPER_WEIGHTS) {
            self.values[harmonic - self.unity - 1] = harmonic_weight(harmonic, increment);
        }
    }

    #[inline]
    fn at(&self, harmonic: usize) -> f64 {
        if harmonic <= self.unity {
            1.0
        } else {
            self.values
                .get(harmonic - self.unity - 1)
                .copied()
                .unwrap_or_else(|| harmonic_weight(harmonic, self.increment))
        }
    }
}

#[derive(Clone, Copy, Default)]
pub(crate) struct SampleCache {
    shape: Option<Shape>,
    increment: u64,
    width: u64,
    expected_phase: f64,
    values: [f32; LANES],
    next: usize,
    stable_frames: u8,
    weights: WeightCache,
}

impl SampleCache {
    #[inline]
    pub(crate) fn sample(
        &mut self,
        shape: Shape,
        phase: f64,
        increment: f64,
        width: f64,
        antialias: bool,
    ) -> f32 {
        if !antialias {
            return sample(shape, phase, increment, width, false);
        }
        let width_bits = if shape == Shape::Square {
            width.to_bits()
        } else {
            0
        };
        let matching = self.shape == Some(shape)
            && self.increment == increment.to_bits()
            && self.width == width_bits
            && self.expected_phase.to_bits() == phase.to_bits();
        self.stable_frames = if matching {
            self.stable_frames.saturating_add(1).min(4)
        } else {
            0
        };
        self.shape = Some(shape);
        self.increment = increment.to_bits();
        self.width = width_bits;
        self.expected_phase = (phase + increment).fract();
        if !matching || self.stable_frames < 4 {
            self.next = LANES;
            return sample(shape, phase, increment, width, true);
        }
        if self.next == LANES {
            self.weights.prepare(increment);
            let mut at = phase;
            let phases = std::array::from_fn(|_| {
                let value = at;
                at = (at + increment).fract();
                value
            });
            self.values = match shape {
                Shape::Saw => prepared_samples::<0>(phases, width, &self.weights),
                Shape::Square => prepared_samples::<1>(phases, width, &self.weights),
                Shape::Triangle => prepared_samples::<2>(phases, width, &self.weights),
            };
            self.next = 0;
        }
        let value = self.values[self.next];
        self.next += 1;
        value
    }
}

#[cfg(test)]
fn samples<const SHAPE: u8>(phases: [f64; LANES], increment: f64, width: f64) -> [f32; LANES] {
    let mut weights = WeightCache::default();
    weights.prepare(increment);
    prepared_samples::<SHAPE>(phases, width, &weights)
}

fn prepared_samples<const SHAPE: u8>(
    phases: [f64; LANES],
    width: f64,
    weights: &WeightCache,
) -> [f32; LANES] {
    if SHAPE == 1 && (width == 0.0 || width == 1.0) {
        return [(2.0 * width - 1.0) as f32; LANES];
    }
    let count = weights.count;
    let steps = phases.map(|phase| (TAU * phase).sin_cos());
    let shifted_steps = if SHAPE == 1 {
        phases.map(|phase| (TAU * (phase - width)).sin_cos())
    } else {
        [(0.0, 0.0); LANES]
    };
    let mut sin = steps.map(|step| step.0);
    let mut cos = steps.map(|step| step.1);
    let mut shifted_sin = shifted_steps.map(|step| step.0);
    let mut shifted_cos = shifted_steps.map(|step| step.1);
    let mut sum = [if SHAPE == 1 { 2.0 * width - 1.0 } else { 0.0 }; LANES];
    for harmonic in 1..=count {
        let h = harmonic as f64;
        let weight = weights.at(harmonic);
        for lane in 0..LANES {
            sum[lane] += weight
                * match SHAPE {
                    0 => -2.0 / PI * sin[lane] / h,
                    1 => 2.0 / PI * (sin[lane] - shifted_sin[lane]) / h,
                    2 if harmonic % 2 == 1 => -8.0 / (PI * PI) * cos[lane] / (h * h),
                    _ => 0.0,
                };
            (sin[lane], cos[lane]) = (
                sin[lane] * steps[lane].1 + cos[lane] * steps[lane].0,
                cos[lane] * steps[lane].1 - sin[lane] * steps[lane].0,
            );
            if SHAPE == 1 {
                (shifted_sin[lane], shifted_cos[lane]) = (
                    shifted_sin[lane] * shifted_steps[lane].1
                        + shifted_cos[lane] * shifted_steps[lane].0,
                    shifted_cos[lane] * shifted_steps[lane].1
                        - shifted_sin[lane] * shifted_steps[lane].0,
                );
            }
        }
    }
    sum.map(|value| value as f32)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn low_pitch_taper_can_exceed_the_inline_memo_without_losing_partials() {
        let mut cache = WeightCache::default();
        let increment = 27.5 / 96000.0;
        cache.prepare(increment);
        assert!(cache.count - cache.unity > TAPER_WEIGHTS);
        for harmonic in cache.unity + TAPER_WEIGHTS..=cache.count {
            assert_eq!(
                cache.at(harmonic).to_bits(),
                harmonic_weight(harmonic, increment).to_bits()
            );
        }
    }

    #[test]
    fn weight_memo_matches_scalar_across_every_harmonic_count_boundary() {
        let mut cache = WeightCache::default();
        for count in 1..=4096 {
            let boundary = 0.49_f64 / count as f64;
            for increment in [boundary.next_down(), boundary, boundary.next_up()] {
                cache.prepare(increment);
                for harmonic in 1..=cache.count {
                    assert_eq!(
                        cache.at(harmonic).to_bits(),
                        harmonic_weight(harmonic, increment).to_bits()
                    );
                }
            }
        }
        for increment in [0.0, 1e-12, 0.0001, 0.49] {
            cache.prepare(increment);
            for harmonic in 1..=cache.count {
                assert_eq!(
                    cache.at(harmonic).to_bits(),
                    harmonic_weight(harmonic, increment).to_bits()
                );
            }
        }
    }

    #[test]
    fn independent_accumulators_preserve_every_scalar_bit() {
        for increment in [0.0, 0.00011, 0.0031, 0.021, 0.25, 0.49] {
            for width in [0.0, 0.17, 0.5, 0.999999, 1.0] {
                for index in 0..32 {
                    let phases = std::array::from_fn(|lane| {
                        ((index * LANES + lane) as f64 * 0.6180339887498948).fract()
                    });
                    for (shape, actual) in [
                        (Shape::Saw, samples::<0>(phases, increment, width)),
                        (Shape::Square, samples::<1>(phases, increment, width)),
                        (Shape::Triangle, samples::<2>(phases, increment, width)),
                    ] {
                        for lane in 0..LANES {
                            assert_eq!(
                                actual[lane].to_bits(),
                                sample(shape, phases[lane], increment, width, true).to_bits()
                            );
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn memo_rejects_changed_pitch_width_shape_phase_and_alias_mode() {
        for rate in [44100.0, 48000.0, 96000.0] {
            let mut cache = SampleCache::default();
            let mut phase: f64 = 0.0;
            for frame in 0..2048 {
                let shape = [Shape::Saw, Shape::Square, Shape::Triangle][frame / 197 % 3];
                let increment = (if frame % 97 < 64 {
                    65.40639132514966
                } else {
                    110.0 + frame as f64
                }) / rate;
                let width = if frame % 131 < 100 {
                    0.37
                } else {
                    (frame % 131) as f64 / 131.0
                };
                let antialias = frame % 127 != 0;
                if frame % 137 == 0 {
                    phase = 0.81291;
                }
                assert_eq!(
                    cache
                        .sample(shape, phase, increment, width, antialias)
                        .to_bits(),
                    sample(shape, phase, increment, width, antialias).to_bits()
                );
                phase = (phase + increment).fract();
            }
        }
    }
}
