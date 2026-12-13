//! Oscillator primitive 2: finite harmonic synthesis shared by graphs and voices.
//!
//! The fundamental retains unit Fourier gain. Higher partials are flat through
//! 0.45 cycles/sample and fade with a raised cosine to zero at 0.49. This guard
//! band permits continuous pitch motion without a hard harmonic-count switch.
//! There is no latency, history buffer, allocation, or hidden normalization.
//! At most 4096 partials bound work for sub-audio authored frequencies.

use std::f64::consts::{PI, TAU};

#[path = "bandlimited_batch.rs"]
mod batch;
pub(crate) use batch::SampleCache;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Shape {
    Saw,
    Square,
    Triangle,
}

pub(crate) fn prepare_weights(increment: f64) -> Box<[f64]> {
    let count = ((0.49 / increment).ceil() as usize).clamp(1, 4096);
    (1..=count)
        .map(|harmonic| harmonic_weight(harmonic, increment))
        .collect()
}

fn harmonic_weight(harmonic: usize, increment: f64) -> f64 {
    let frequency = harmonic as f64 * increment;
    if harmonic == 1 || frequency <= 0.45 {
        1.0
    } else if frequency >= 0.49 {
        0.0
    } else {
        0.5 + 0.5 * (PI * ((frequency - 0.45) / 0.04)).cos()
    }
}

pub(crate) fn sample(shape: Shape, phase: f64, increment: f64, width: f64, antialias: bool) -> f32 {
    sample_prepared(shape, phase, increment, width, antialias, None)
}

pub(crate) fn sample_prepared(
    shape: Shape,
    phase: f64,
    increment: f64,
    width: f64,
    antialias: bool,
    weights: Option<&[f64]>,
) -> f32 {
    if !antialias {
        return match shape {
            Shape::Saw => 2.0 * phase - 1.0,
            Shape::Square => {
                if phase < width {
                    1.0
                } else {
                    -1.0
                }
            }
            Shape::Triangle => 1.0 - 4.0 * (phase - 0.5).abs(),
        } as f32;
    }
    // Specialize outside the harmonic loop: saw/triangle do not use the
    // square wave's shifted recurrence. Arithmetic and summation order stay
    // identical, while the compiler can discard unused work for each shape.
    match shape {
        Shape::Saw => sample_antialiased::<0>(phase, increment, width, weights),
        Shape::Square => sample_antialiased::<1>(phase, increment, width, weights),
        Shape::Triangle => sample_antialiased::<2>(phase, increment, width, weights),
    }
}

fn sample_antialiased<const SHAPE: u8>(
    phase: f64,
    increment: f64,
    width: f64,
    weights: Option<&[f64]>,
) -> f32 {
    if SHAPE == 1 && (width == 0.0 || width == 1.0) {
        return (2.0 * width - 1.0) as f32;
    }
    let count = weights.map_or_else(
        || ((0.49 / increment).ceil() as usize).clamp(1, 4096),
        <[f64]>::len,
    );
    let (sin_step, cos_step) = (TAU * phase).sin_cos();
    let (shift_sin_step, shift_cos_step) = (TAU * (phase - width)).sin_cos();
    let (mut sin, mut cos) = (sin_step, cos_step);
    let (mut shifted_sin, mut shifted_cos) = (shift_sin_step, shift_cos_step);
    let mut sum = if SHAPE == 1 { 2.0 * width - 1.0 } else { 0.0 };
    for harmonic in 1..=count {
        let h = harmonic as f64;
        let weight = weights.map_or_else(
            || harmonic_weight(harmonic, increment),
            |weights| weights[harmonic - 1],
        );
        sum += weight
            * match SHAPE {
                0 => -2.0 / PI * sin / h,
                1 => 2.0 / PI * (sin - shifted_sin) / h,
                2 if harmonic % 2 == 1 => -8.0 / (PI * PI) * cos / (h * h),
                _ => 0.0,
            };
        (sin, cos) = (
            sin * cos_step + cos * sin_step,
            cos * cos_step - sin * sin_step,
        );
        (shifted_sin, shifted_cos) = (
            shifted_sin * shift_cos_step + shifted_cos * shift_sin_step,
            shifted_cos * shift_cos_step - shifted_sin * shift_sin_step,
        );
    }
    sum as f32
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scalar_reference(
        shape: Shape,
        phase: f64,
        increment: f64,
        width: f64,
        weights: Option<&[f64]>,
    ) -> f32 {
        if matches!(shape, Shape::Square) && (width == 0.0 || width == 1.0) {
            return (2.0 * width - 1.0) as f32;
        }
        let count = weights.map_or_else(
            || ((0.49 / increment).ceil() as usize).clamp(1, 4096),
            <[f64]>::len,
        );
        let (sin_step, cos_step) = (TAU * phase).sin_cos();
        let (shift_sin_step, shift_cos_step) = (TAU * (phase - width)).sin_cos();
        let (mut sin, mut cos) = (sin_step, cos_step);
        let (mut shifted_sin, mut shifted_cos) = (shift_sin_step, shift_cos_step);
        let mut sum = if matches!(shape, Shape::Square) {
            2.0 * width - 1.0
        } else {
            0.0
        };
        for harmonic in 1..=count {
            let h = harmonic as f64;
            let weight = weights.map_or_else(
                || harmonic_weight(harmonic, increment),
                |weights| weights[harmonic - 1],
            );
            sum += weight
                * match shape {
                    Shape::Saw => -2.0 / PI * sin / h,
                    Shape::Square => 2.0 / PI * (sin - shifted_sin) / h,
                    Shape::Triangle if harmonic % 2 == 1 => -8.0 / (PI * PI) * cos / (h * h),
                    Shape::Triangle => 0.0,
                };
            (sin, cos) = (
                sin * cos_step + cos * sin_step,
                cos * cos_step - sin * sin_step,
            );
            (shifted_sin, shifted_cos) = (
                shifted_sin * shift_cos_step + shifted_cos * shift_sin_step,
                shifted_cos * shift_cos_step - shifted_sin * shift_sin_step,
            );
        }
        sum as f32
    }

    #[test]
    fn specialized_harmonic_loops_preserve_scalar_recurrence_bits() {
        for index in 0..256 {
            let phase = (index as f64 * 0.6180339887498948).fract();
            let increment = [0.0, 0.00011, 0.0031, 0.021, 0.25, 0.49][index % 6];
            let width = [0.0, 0.17, 0.5, 0.999999, 1.0][index % 5];
            let weights = prepare_weights(increment);
            for shape in [Shape::Saw, Shape::Square, Shape::Triangle] {
                for prepared in [None, Some(weights.as_ref())] {
                    assert_eq!(
                        sample_prepared(shape, phase, increment, width, true, prepared).to_bits(),
                        scalar_reference(shape, phase, increment, width, prepared).to_bits()
                    );
                }
            }
        }
    }

    #[test]
    fn prepared_harmonic_weights_preserve_scalar_output_bits() {
        for increment in [0.0, 0.00011, 0.0031, 0.021, 0.25, 0.49] {
            let weights = prepare_weights(increment);
            assert!(weights.len() <= 4096);
            for shape in [Shape::Saw, Shape::Square, Shape::Triangle] {
                for phase in [0.0_f64, 0.02357, 0.499999999, 0.81291, 0.99999] {
                    for width in [0.0, 0.17, 0.5, 1.0] {
                        assert_eq!(
                            sample(shape, phase, increment, width, true).to_bits(),
                            sample_prepared(shape, phase, increment, width, true, Some(&weights))
                                .to_bits()
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn width_endpoints_and_sub_audio_work_are_finite() {
        for increment in [0.0, 1e-300, 0.001, 0.49] {
            for shape in [Shape::Saw, Shape::Square, Shape::Triangle] {
                for width in [0.0, 1e-12, 0.1, 0.5, 0.9, 1.0] {
                    assert!(sample(shape, 0.123, increment, width, true).is_finite());
                }
            }
            assert_eq!(sample(Shape::Square, 0.0, increment, 0.0, true), -1.0);
            assert_eq!(sample(Shape::Square, 0.0, increment, 1.0, true), 1.0);
        }
    }
}
