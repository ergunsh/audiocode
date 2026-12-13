//! ITU-R BS.1770-4 stereo programme loudness and EBU Tech 3342 loudness
//! range. The implementation streams one K-weighted energy sample at a time
//! through bounded rolling windows, so analysis memory is independent of the
//! programme duration.

use super::measurements::{Loudness, Metric, MetricSeries, MsValue, UnitValue};
use crate::audio::buffer::DecodedAudio;
use std::f64::consts::PI;

const ABSOLUTE_GATE_LUFS: f64 = -70.0;
const INTEGRATED_RELATIVE_GATE_LU: f64 = -10.0;
const RANGE_RELATIVE_GATE_LU: f64 = -20.0;
const LOUDNESS_OFFSET: f64 = -0.691;

#[derive(Clone, Copy)]
struct Coefficients {
    b0: f64,
    b1: f64,
    b2: f64,
    a1: f64,
    a2: f64,
}

#[derive(Clone, Copy)]
struct Biquad {
    coefficients: Coefficients,
    z1: f64,
    z2: f64,
}

impl Biquad {
    fn new(coefficients: Coefficients) -> Self {
        Self {
            coefficients,
            z1: 0.0,
            z2: 0.0,
        }
    }

    fn process(&mut self, input: f64) -> f64 {
        let output = self.coefficients.b0 * input + self.z1;
        self.z1 = self.coefficients.b1 * input - self.coefficients.a1 * output + self.z2;
        self.z2 = self.coefficients.b2 * input - self.coefficients.a2 * output;
        output
    }
}

struct KWeighting {
    shelf: Biquad,
    high_pass: Biquad,
}

impl KWeighting {
    fn new(sample_rate: u32) -> Self {
        Self {
            shelf: Biquad::new(shelf_coefficients(sample_rate)),
            high_pass: Biquad::new(high_pass_coefficients(sample_rate)),
        }
    }

    fn process(&mut self, input: f64) -> f64 {
        self.high_pass.process(self.shelf.process(input))
    }
}

// These are the analogue parameters whose bilinear transforms produce the
// 48 kHz coefficients printed in BS.1770-4 Tables 1 and 2. Re-evaluating the
// transforms at the render rate provides the same response at 44.1 and 96 kHz.
fn shelf_coefficients(sample_rate: u32) -> Coefficients {
    let frequency = 1_681.974_450_955_533;
    let gain_db = 3.999_843_853_973_347;
    let q = 0.707_175_236_955_419_6;
    let k = (PI * frequency / f64::from(sample_rate)).tan();
    let vh = 10.0_f64.powf(gain_db / 20.0);
    let vb = vh.powf(0.499_666_774_154_541_6);
    let denominator = 1.0 + k / q + k * k;
    Coefficients {
        b0: (vh + vb * k / q + k * k) / denominator,
        b1: 2.0 * (k * k - vh) / denominator,
        b2: (vh - vb * k / q + k * k) / denominator,
        a1: 2.0 * (k * k - 1.0) / denominator,
        a2: (1.0 - k / q + k * k) / denominator,
    }
}

fn high_pass_coefficients(sample_rate: u32) -> Coefficients {
    let frequency = 38.135_470_876_024_44;
    let q = 0.500_327_037_323_877_3;
    let k = (PI * frequency / f64::from(sample_rate)).tan();
    let denominator = 1.0 + k / q + k * k;
    Coefficients {
        // BS.1770 fixes the numerator at [1, -2, 1] rather than normalizing
        // it by the denominator as a conventional high-pass design would.
        b0: 1.0,
        b1: -2.0,
        b2: 1.0,
        a1: 2.0 * (k * k - 1.0) / denominator,
        a2: (1.0 - k / q + k * k) / denominator,
    }
}

fn loudness_from_power(power: f64) -> Option<f64> {
    (power > 0.0).then(|| LOUDNESS_OFFSET + 10.0 * power.log10())
}

fn unit(value: f64, unit: &'static str) -> UnitValue {
    UnitValue { unit, value }
}

fn series(values: Vec<Option<f64>>, window_ms: f64) -> MetricSeries<UnitValue> {
    MetricSeries {
        values: values
            .into_iter()
            .map(|value| value.map(|value| unit(value, "lufs")))
            .collect(),
        start: MsValue {
            unit: "ms",
            value: 0.0,
        },
        window: MsValue {
            unit: "ms",
            value: window_ms,
        },
        hop: MsValue {
            unit: "ms",
            value: 100.0,
        },
    }
}

fn integrated(powers: &[f64], block_loudness: &[Option<f64>], silent: bool) -> Metric<UnitValue> {
    if powers.is_empty() {
        return Metric::unavailable(if silent {
            "silence"
        } else {
            "insufficient-duration"
        });
    }
    let absolute = powers
        .iter()
        .zip(block_loudness)
        .filter_map(|(&power, &loudness)| {
            loudness
                .is_some_and(|value| value > ABSOLUTE_GATE_LUFS)
                .then_some(power)
        })
        .collect::<Vec<_>>();
    if absolute.is_empty() {
        return Metric::unavailable("silence");
    }
    let absolute_power = absolute.iter().sum::<f64>() / absolute.len() as f64;
    let relative_gate = loudness_from_power(absolute_power).expect("positive gated power")
        + INTEGRATED_RELATIVE_GATE_LU;
    let relative = powers
        .iter()
        .zip(block_loudness)
        .filter_map(|(&power, &loudness)| {
            loudness
                .is_some_and(|value| value > relative_gate)
                .then_some(power)
        })
        .collect::<Vec<_>>();
    if relative.is_empty() {
        return Metric::unavailable("silence");
    }
    let power = relative.iter().sum::<f64>() / relative.len() as f64;
    Metric::ok(unit(
        loudness_from_power(power).expect("positive relative-gated power"),
        "lufs",
    ))
}

fn percentile(sorted: &[f64], percent: f64) -> f64 {
    let index = (((sorted.len() - 1) as f64 * percent / 100.0) + 0.5).floor() as usize;
    sorted[index]
}

fn loudness_range(short_term: &[Option<f64>], silent: bool) -> Metric<UnitValue> {
    if short_term.is_empty() {
        return Metric::unavailable(if silent {
            "silence"
        } else {
            "insufficient-duration"
        });
    }
    let absolute = short_term
        .iter()
        .flatten()
        .copied()
        .filter(|value| *value >= ABSOLUTE_GATE_LUFS)
        .collect::<Vec<_>>();
    if absolute.is_empty() {
        return Metric::unavailable("silence");
    }
    let absolute_power = absolute
        .iter()
        .map(|value| 10.0_f64.powf(*value / 10.0))
        .sum::<f64>()
        / absolute.len() as f64;
    let relative_gate = 10.0 * absolute_power.log10() + RANGE_RELATIVE_GATE_LU;
    let mut gated = absolute
        .into_iter()
        .filter(|value| *value >= relative_gate)
        .collect::<Vec<_>>();
    gated.sort_by(f64::total_cmp);
    if gated.len() < 2 {
        return Metric::unavailable("zero-variance");
    }
    let range = percentile(&gated, 95.0) - percentile(&gated, 10.0);
    // Identical steady-state windows can differ by a handful of f64 ULPs
    // after recursive filtering. They are physically zero-variance rather
    // than a fabricated non-zero range.
    if range <= 1.0e-12 {
        return Metric::unavailable("zero-variance");
    }
    Metric::ok(unit(range, "lu"))
}

pub(super) fn measure(audio: &DecodedAudio, silent: bool) -> Loudness {
    let sample_rate = audio.sample_rate as usize;
    let momentary_frames = sample_rate * 4 / 10;
    let short_term_frames = sample_rate * 3;
    let hop_frames = sample_rate / 10;
    let mut filters = [
        KWeighting::new(audio.sample_rate),
        KWeighting::new(audio.sample_rate),
    ];
    let mut ring = vec![0.0_f64; short_term_frames];
    let mut momentary_sum = 0.0_f64;
    let mut short_term_sum = 0.0_f64;
    let mut momentary_powers = Vec::new();
    let mut momentary_values = Vec::new();
    let mut short_term_values = Vec::new();

    for frame in 0..audio.frames() {
        let ring_index = frame % short_term_frames;
        if frame >= short_term_frames {
            short_term_sum -= ring[ring_index];
        }
        if frame >= momentary_frames {
            momentary_sum -= ring[(frame - momentary_frames) % short_term_frames];
        }
        let left = filters[0].process(f64::from(audio.data[0][frame]));
        let right = filters[1].process(f64::from(audio.data[1][frame]));
        let energy = left * left + right * right;
        ring[ring_index] = energy;
        momentary_sum += energy;
        short_term_sum += energy;
        let completed = frame + 1;
        if completed >= momentary_frames
            && (completed - momentary_frames).is_multiple_of(hop_frames)
        {
            let power = momentary_sum / momentary_frames as f64;
            momentary_powers.push(power);
            momentary_values.push(loudness_from_power(power));
        }
        if completed >= short_term_frames
            && (completed - short_term_frames).is_multiple_of(hop_frames)
        {
            short_term_values.push(loudness_from_power(
                short_term_sum / short_term_frames as f64,
            ));
        }
    }

    Loudness {
        integrated: integrated(&momentary_powers, &momentary_values, silent),
        short_term: series(short_term_values.clone(), 3_000.0),
        momentary: series(momentary_values, 400.0),
        range: loudness_range(&short_term_values, silent),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stereo_sine(sample_rate: u32, segments: &[(f64, f64)]) -> DecodedAudio {
        let mut data = Vec::new();
        let mut frame = 0_usize;
        for &(seconds, peak_dbfs) in segments {
            let frames = (seconds * f64::from(sample_rate)).round() as usize;
            let amplitude = 10.0_f64.powf(peak_dbfs / 20.0);
            data.extend((0..frames).map(|_| {
                let value =
                    amplitude * (2.0 * PI * 1_000.0 * frame as f64 / f64::from(sample_rate)).sin();
                frame += 1;
                value as f32
            }));
        }
        DecodedAudio {
            channels: 2,
            sample_rate,
            data: vec![data.clone(), data],
        }
    }

    fn channel_sine(sample_rate: u32, seconds: f64, peak_dbfs: f64) -> Vec<f32> {
        let amplitude = 10.0_f64.powf(peak_dbfs / 20.0);
        (0..(seconds * f64::from(sample_rate)).round() as usize)
            .map(|frame| {
                (amplitude * (2.0 * PI * 1_000.0 * frame as f64 / f64::from(sample_rate)).sin())
                    as f32
            })
            .collect()
    }

    fn metric_value(metric: &Metric<UnitValue>) -> f64 {
        metric.value.as_ref().unwrap().value
    }

    #[test]
    fn the_48khz_filter_matches_the_bs1770_tables() {
        let shelf = shelf_coefficients(48_000);
        assert!((shelf.b0 - 1.535_124_859_586_97).abs() < 1.0e-12);
        assert!((shelf.b1 - -2.691_696_189_406_38).abs() < 1.0e-12);
        assert!((shelf.b2 - 1.198_392_810_852_85).abs() < 1.0e-12);
        assert!((shelf.a1 - -1.690_659_293_182_41).abs() < 1.0e-12);
        assert!((shelf.a2 - 0.732_480_774_215_85).abs() < 1.0e-12);
        let high_pass = high_pass_coefficients(48_000);
        assert!((high_pass.a1 - -1.990_047_454_833_98).abs() < 1.0e-12);
        assert!((high_pass.a2 - 0.990_072_250_366_21).abs() < 1.0e-12);
    }

    #[test]
    fn official_stereo_tone_level_is_rate_independent() {
        for sample_rate in [44_100, 48_000, 96_000] {
            let measured = measure(&stereo_sine(sample_rate, &[(4.0, -20.0)]), false);
            assert!((metric_value(&measured.integrated) - -20.0).abs() < 0.1);
            assert_eq!(measured.momentary.values.len(), 37);
            assert_eq!(measured.short_term.values.len(), 11);
            assert_eq!(
                measured.range.reason,
                Some("zero-variance"),
                "unexpected range: {:?}",
                measured.range.value.as_ref().map(|value| value.value)
            );
        }
    }

    #[test]
    fn tech3342_two_level_compliance_tone_has_ten_lu_range() {
        let measured = measure(&stereo_sine(48_000, &[(20.0, -20.0), (20.0, -30.0)]), false);
        assert!((metric_value(&measured.range) - 10.0).abs() <= 1.0);
    }

    #[test]
    fn stereo_weighting_polarity_gain_and_window_boundaries_are_explicit() {
        let sample_rate = 48_000;
        let left = channel_sine(sample_rate, 3.0, -20.0);
        let silence = vec![0.0; left.len()];
        let opposite = left.iter().map(|sample| -*sample).collect::<Vec<_>>();
        let one_channel = DecodedAudio {
            channels: 2,
            sample_rate,
            data: vec![left.clone(), silence],
        };
        let in_phase = DecodedAudio {
            channels: 2,
            sample_rate,
            data: vec![left.clone(), left.clone()],
        };
        let opposite_phase = DecodedAudio {
            channels: 2,
            sample_rate,
            data: vec![left, opposite],
        };
        let one = measure(&one_channel, false);
        let two = measure(&in_phase, false);
        let opposite = measure(&opposite_phase, false);
        assert!(
            (metric_value(&two.integrated) - metric_value(&one.integrated) - 3.0103).abs() < 0.001
        );
        assert!(
            (metric_value(&opposite.integrated) - metric_value(&two.integrated)).abs() < 1.0e-12
        );
        assert_eq!(two.momentary.values.len(), 27);
        assert_eq!(two.short_term.values.len(), 1);

        let quieter = measure(&stereo_sine(sample_rate, &[(3.0, -26.0)]), false);
        assert!(
            (metric_value(&two.integrated) - metric_value(&quieter.integrated) - 6.0).abs() < 0.001
        );
    }

    #[test]
    fn silence_and_short_material_never_create_non_finite_metrics() {
        let silent = DecodedAudio {
            channels: 2,
            sample_rate: 48_000,
            data: vec![vec![0.0; 48_000]; 2],
        };
        let measured = measure(&silent, true);
        assert_eq!(measured.integrated.reason, Some("silence"));
        assert!(measured.momentary.values.iter().all(Option::is_none));
        assert_eq!(measured.range.reason, Some("silence"));

        let short = stereo_sine(48_000, &[(0.2, -20.0)]);
        let measured = measure(&short, false);
        assert_eq!(measured.integrated.reason, Some("insufficient-duration"));
        assert_eq!(measured.range.reason, Some("insufficient-duration"));
        assert!(measured.momentary.values.is_empty());
        assert!(measured.short_term.values.is_empty());
    }
}
