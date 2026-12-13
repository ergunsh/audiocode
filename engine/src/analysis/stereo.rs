//! Deterministic whole-buffer stereo measurements over emitted native PCM.

use super::measurements::{Metric, Stereo, UnitValue};
use crate::audio::buffer::DecodedAudio;

fn unit(value: f64, unit: &'static str) -> UnitValue {
    UnitValue { unit, value }
}

fn unavailable(reason: &'static str) -> Stereo {
    Stereo {
        correlation: Metric::unavailable(reason),
        width: Metric::unavailable(reason),
        mid_side_balance: Metric::unavailable(reason),
    }
}

pub(super) fn measure(audio: &DecodedAudio, silent: bool) -> Stereo {
    if silent {
        return unavailable("silence");
    }

    let mut left_power = 0.0_f64;
    let mut right_power = 0.0_f64;
    let mut cross_power = 0.0_f64;
    let mut mid_power = 0.0_f64;
    let mut side_power = 0.0_f64;
    for (&left, &right) in audio.data[0].iter().zip(&audio.data[1]) {
        let left = f64::from(left);
        let right = f64::from(right);
        left_power += left * left;
        right_power += right * right;
        cross_power += left * right;
        let mid = (left + right) * std::f64::consts::FRAC_1_SQRT_2;
        let side = (left - right) * std::f64::consts::FRAC_1_SQRT_2;
        mid_power += mid * mid;
        side_power += side * side;
    }

    let total_power = mid_power + side_power;
    if total_power <= 0.0 {
        return unavailable("silence");
    }
    let correlation = if left_power > 0.0 && right_power > 0.0 {
        Metric::ok((cross_power / (left_power * right_power).sqrt()).clamp(-1.0, 1.0))
    } else {
        Metric::unavailable("zero-variance")
    };
    let width = Metric::ok(unit((side_power / total_power).clamp(0.0, 1.0), "norm"));
    let mid_side_balance = if mid_power > 0.0 && side_power > 0.0 {
        Metric::ok(unit(10.0 * (side_power / mid_power).log10(), "db-gain"))
    } else {
        Metric::unavailable("zero-variance")
    };
    Stereo {
        correlation,
        width,
        mid_side_balance,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stereo(left: Vec<f32>, right: Vec<f32>) -> DecodedAudio {
        DecodedAudio {
            channels: 2,
            sample_rate: 48_000,
            data: vec![left, right],
        }
    }

    fn value(metric: &Metric<UnitValue>) -> f64 {
        metric.value.as_ref().unwrap().value
    }

    #[test]
    fn dual_mono_and_anti_phase_pin_the_correlation_and_width_endpoints() {
        let signal = vec![0.25, -0.5, 0.75, -0.125];
        let mono = measure(&stereo(signal.clone(), signal.clone()), false);
        assert_eq!(mono.correlation.value, Some(1.0));
        assert_eq!(value(&mono.width), 0.0);
        assert_eq!(mono.mid_side_balance.reason, Some("zero-variance"));

        let opposite = signal.iter().map(|sample| -*sample).collect::<Vec<_>>();
        let anti_phase = measure(&stereo(signal, opposite), false);
        assert_eq!(anti_phase.correlation.value, Some(-1.0));
        assert_eq!(value(&anti_phase.width), 1.0);
        assert_eq!(anti_phase.mid_side_balance.reason, Some("zero-variance"));
    }

    #[test]
    fn orthogonal_and_hard_panned_inputs_keep_undefined_results_typed() {
        let orthogonal = measure(
            &stereo(vec![1.0, 0.0, -1.0, 0.0], vec![0.0, 1.0, 0.0, -1.0]),
            false,
        );
        assert_eq!(orthogonal.correlation.value, Some(0.0));
        assert!((value(&orthogonal.width) - 0.5).abs() < 1.0e-15);
        assert!((value(&orthogonal.mid_side_balance)).abs() < 1.0e-15);

        let hard_left = measure(&stereo(vec![0.5, -0.5], vec![0.0, 0.0]), false);
        assert_eq!(hard_left.correlation.reason, Some("zero-variance"));
        assert!((value(&hard_left.width) - 0.5).abs() < 1.0e-15);
        assert!((value(&hard_left.mid_side_balance)).abs() < 1.0e-15);
    }

    #[test]
    fn gain_swap_and_one_channel_polarity_follow_direct_energy_identities() {
        let left = vec![0.25, -0.5, 0.75, -0.125];
        let right = left.iter().map(|sample| sample * 0.5).collect::<Vec<_>>();
        let reference = measure(&stereo(left.clone(), right.clone()), false);
        assert_eq!(reference.correlation.value, Some(1.0));
        assert!((value(&reference.width) - 0.1).abs() < 1.0e-15);
        let expected_balance = 10.0_f64 * ((1.0_f64 - 0.5) / (1.0_f64 + 0.5)).powi(2).log10();
        assert!((value(&reference.mid_side_balance) - expected_balance).abs() < 1.0e-12);
        let swapped = measure(&stereo(right.clone(), left.clone()), false);
        let quiet = measure(
            &stereo(
                left.iter().map(|sample| sample * 0.25).collect(),
                right.iter().map(|sample| sample * 0.25).collect(),
            ),
            false,
        );
        for measured in [&swapped, &quiet] {
            assert!(
                (measured.correlation.value.unwrap() - reference.correlation.value.unwrap()).abs()
                    < 1.0e-15
            );
            assert!((value(&measured.width) - value(&reference.width)).abs() < 1.0e-15);
            assert!(
                (value(&measured.mid_side_balance) - value(&reference.mid_side_balance)).abs()
                    < 1.0e-12
            );
        }

        let inverted = measure(
            &stereo(left, right.iter().map(|sample| -*sample).collect()),
            false,
        );
        assert!(
            (inverted.correlation.value.unwrap() + reference.correlation.value.unwrap()).abs()
                < 1.0e-15
        );
        assert!((value(&inverted.width) + value(&reference.width) - 1.0).abs() < 1.0e-15);
        assert!(
            (value(&inverted.mid_side_balance) + value(&reference.mid_side_balance)).abs()
                < 1.0e-12
        );
    }

    #[test]
    fn silence_is_distinct_from_non_silent_zero_variance() {
        let measured = measure(&stereo(vec![0.0; 8], vec![0.0; 8]), true);
        assert_eq!(measured.correlation.reason, Some("silence"));
        assert_eq!(measured.width.reason, Some("silence"));
        assert_eq!(measured.mid_side_balance.reason, Some("silence"));
    }
}
