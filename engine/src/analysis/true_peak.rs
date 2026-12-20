//! 4x-oversampled true-peak estimation via a windowed-sinc (Blackman-Harris,
//! 24-tap half-width) interpolator, pinned as algorithm version
//! `windowed-sinc-4x-24tap-v1`.

use std::sync::OnceLock;

pub(crate) const TRUE_PEAK_HALF_TAPS: usize = 12;
// Quarter-frame positions and their integer tap differences are exact here.
// Larger theoretical cursors preserve the original floating-position path.
const EXACT_PHASE_FRAME_LIMIT: u64 = 1 << 50;

fn phase_weights(phase: usize) -> &'static [f64] {
    static WEIGHTS: OnceLock<[[f64; TRUE_PEAK_HALF_TAPS * 2]; 4]> = OnceLock::new();
    let weights = WEIGHTS.get_or_init(|| {
        std::array::from_fn(|phase| {
            std::array::from_fn(|tap| {
                let offset = tap as isize - TRUE_PEAK_HALF_TAPS as isize + 1;
                let distance = phase as f64 / 4.0 - offset as f64;
                let normalized = distance / TRUE_PEAK_HALF_TAPS as f64;
                if normalized.abs() >= 1.0 {
                    return 0.0;
                }
                let sinc = if distance.abs() < f64::EPSILON {
                    1.0
                } else {
                    (std::f64::consts::PI * distance).sin() / (std::f64::consts::PI * distance)
                };
                let window = 0.42
                    + 0.5 * (std::f64::consts::PI * normalized).cos()
                    + 0.08 * (2.0 * std::f64::consts::PI * normalized).cos();
                sinc * window
            })
        })
    });
    // Phase zero excludes its +12 tap in the original normalized-distance test.
    &weights[phase][..TRUE_PEAK_HALF_TAPS * 2 - usize::from(phase == 0)]
}

// Store the four phases for a tap together. An interior frame now reads
// each source sample once, preserving the ordered f64 sum in every phase.
struct Interior {
    taps: [[f64; 4]; TRUE_PEAK_HALF_TAPS * 2],
    sums: [f64; 4],
}

fn interior() -> &'static Interior {
    static TABLE: OnceLock<Interior> = OnceLock::new();
    TABLE.get_or_init(|| Interior {
        taps: std::array::from_fn(|tap| {
            std::array::from_fn(|phase| phase_weights(phase).get(tap).copied().unwrap_or(0.0))
        }),
        sums: std::array::from_fn(|phase| phase_weights(phase).iter().sum()),
    })
}

fn interpolated_value_direct(
    length: usize,
    frame: usize,
    phase: usize,
    sample: &impl Fn(usize) -> f32,
) -> f64 {
    let position = frame as f64 + phase as f64 / 4.0;
    let center = position.floor() as isize;
    let half_taps = TRUE_PEAK_HALF_TAPS as isize;
    let mut value = 0.0_f64;
    let mut weight_sum = 0.0_f64;
    for sample_index in center - half_taps + 1..=center + half_taps {
        if sample_index < 0 || sample_index >= length as isize {
            continue;
        }
        let distance = position - sample_index as f64;
        let normalized = distance / half_taps as f64;
        if normalized.abs() >= 1.0 {
            continue;
        }
        let sinc = if distance.abs() < f64::EPSILON {
            1.0
        } else {
            (std::f64::consts::PI * distance).sin() / (std::f64::consts::PI * distance)
        };
        let window = 0.42
            + 0.5 * (std::f64::consts::PI * normalized).cos()
            + 0.08 * (2.0 * std::f64::consts::PI * normalized).cos();
        let weight = sinc * window;
        value += f64::from(sample(sample_index as usize)) * weight;
        weight_sum += weight;
    }
    if weight_sum.abs() > f64::EPSILON {
        value / weight_sum
    } else {
        0.0
    }
}

/// Shared finite-vector and retained-ring detector. Coefficients are cached,
/// but sample multiplication, addition order and edge normalization are not
/// reassociated, so the pinned f64 interpolation and f32 PCM remain exact.
pub(crate) fn frame_peak_4x_by(length: usize, frame: usize, sample: impl Fn(usize) -> f32) -> f64 {
    if frame as u64 > EXACT_PHASE_FRAME_LIMIT {
        return (0..4)
            .map(|phase| interpolated_value_direct(length, frame, phase, &sample).abs())
            .fold(0.0_f64, f64::max);
    }
    let first = frame as isize - TRUE_PEAK_HALF_TAPS as isize + 1;
    let mut peak = 0.0_f64;
    if first >= 0
        && frame
            .checked_add(TRUE_PEAK_HALF_TAPS)
            .is_some_and(|last| last < length)
    {
        let table = interior();
        let mut values = [0.0; 4];
        for (tap, weights) in table.taps.iter().enumerate() {
            let input = f64::from(sample(first as usize + tap));
            for phase in 0..4 {
                values[phase] += input * weights[phase];
            }
        }
        for (value, sum) in values.into_iter().zip(table.sums) {
            peak = peak.max((value / sum).abs());
        }
        return peak;
    }
    for phase in 0..4 {
        let mut value = 0.0_f64;
        let mut weight_sum = 0.0_f64;
        for (tap, &weight) in phase_weights(phase).iter().enumerate() {
            let index = first + tap as isize;
            if index < 0 || index >= length as isize {
                continue;
            }
            value += f64::from(sample(index as usize)) * weight;
            weight_sum += weight;
        }
        if weight_sum.abs() > f64::EPSILON {
            peak = peak.max((value / weight_sum).abs());
        }
    }
    peak
}

pub(crate) fn frame_peak_4x(samples: &[f32], frame: usize) -> f64 {
    frame_peak_4x_by(samples.len(), frame, |index| samples[index])
}

pub(crate) fn true_peak_4x(samples: &[f32]) -> f32 {
    (0..samples.len())
        .map(|frame| frame_peak_4x(samples, frame))
        .fold(0.0_f64, f64::max) as f32
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cached_phases_match_direct_formula_bits_at_edges_and_large_cursors() {
        let mut random = 137_u32;
        let samples: Vec<f32> = (0..129)
            .map(|i| {
                random = random.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                match i % 9 {
                    0 => -0.0,
                    1 => f32::from_bits(1),
                    2 => -f32::MIN_POSITIVE,
                    _ => (random as f64 / u32::MAX as f64 * 4.0 - 2.0) as f32,
                }
            })
            .collect();
        for length in [0, 1, 2, 11, 12, 13, 23, 24, 25, 64, 129] {
            for frame in 0..length + 2 {
                let direct = (0..4)
                    .map(|phase| {
                        interpolated_value_direct(length, frame, phase, &|i| samples[i]).abs()
                    })
                    .fold(0.0_f64, f64::max);
                assert_eq!(
                    frame_peak_4x(&samples[..length], frame).to_bits(),
                    direct.to_bits(),
                    "length={length}, frame={frame}"
                );
            }
        }
        for frame in [
            12,
            65_535,
            7_329_600,
            (1usize << 50) - 1,
            1usize << 50,
            (1usize << 50) + 1,
            1usize << 51,
        ] {
            let sample = |index: usize| samples[index % samples.len()];
            for length in [frame + 1, frame + 12, frame + 13] {
                let direct = (0..4)
                    .map(|phase| interpolated_value_direct(length, frame, phase, &sample).abs())
                    .fold(0.0_f64, f64::max);
                assert_eq!(
                    frame_peak_4x_by(length, frame, sample).to_bits(),
                    direct.to_bits(),
                    "large length={length}, frame={frame}"
                );
            }
        }
    }

    #[test]
    fn true_peak_oversampling_is_finite_and_not_below_sample_peak() {
        let samples = [0.0, 0.8, -0.8, 0.8, -0.8, 0.0];
        let peak = true_peak_4x(&samples);
        assert!(peak.is_finite());
        assert!(peak >= 0.8);
    }
}
