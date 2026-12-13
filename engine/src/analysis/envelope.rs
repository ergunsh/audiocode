//! Bounded full-detail stereo-average RMS envelope over emitted native PCM.

use super::measurements::{Envelope, MetricSeries, MsValue};
use crate::audio::buffer::DecodedAudio;

const WINDOW_MS: usize = 50;
const HOP_MS: usize = 10;

fn crossing_times(values: &[f64]) -> (Option<MsValue>, Option<MsValue>) {
    let Some(&first) = values.first() else {
        return (None, None);
    };
    let mut peak_index = 0;
    let mut peak = first;
    for (index, &value) in values.iter().enumerate().skip(1) {
        if value > peak {
            peak_index = index;
            peak = value;
        }
    }
    if peak <= 0.0 {
        return (None, None);
    }
    let rising = |threshold: f64, from: usize| {
        (from.max(1)..=peak_index)
            .find(|&index| values[index - 1] < threshold && values[index] >= threshold)
    };
    let falling = |threshold: f64, from: usize| {
        (from.max(peak_index + 1)..values.len())
            .find(|&index| values[index - 1] > threshold && values[index] <= threshold)
    };
    let attack = rising(peak * 0.1, 1).and_then(|low| {
        rising(peak * 0.9, low).map(|high| MsValue {
            unit: "ms",
            value: ((high - low) * HOP_MS) as f64,
        })
    });
    let decay = falling(peak * 0.9, peak_index + 1).and_then(|high| {
        falling(peak * 0.1, high).map(|low| MsValue {
            unit: "ms",
            value: ((low - high) * HOP_MS) as f64,
        })
    });
    (attack, decay)
}

pub(super) fn measure(audio: &DecodedAudio) -> Envelope {
    let sample_rate = audio.sample_rate as usize;
    let window_frames = sample_rate * WINDOW_MS / 1_000;
    let hop_frames = sample_rate * HOP_MS / 1_000;
    debug_assert_eq!(sample_rate * WINDOW_MS % 1_000, 0);
    debug_assert_eq!(sample_rate * HOP_MS % 1_000, 0);

    let mut ring = vec![0.0_f64; window_frames];
    let mut sum = 0.0_f64;
    let mut rms = Vec::new();
    for frame in 0..audio.frames() {
        let slot = frame % window_frames;
        if frame >= window_frames {
            sum -= ring[slot];
        }
        let left = f64::from(audio.data[0][frame]);
        let right = f64::from(audio.data[1][frame]);
        let energy = (left * left + right * right) * 0.5;
        ring[slot] = energy;
        sum += energy;
        if frame + 1 >= window_frames && (frame + 1 - window_frames).is_multiple_of(hop_frames) {
            rms.push((sum.max(0.0) / window_frames as f64).sqrt());
        }
    }
    let (attack, decay) = crossing_times(&rms);
    Envelope {
        rms: MetricSeries {
            values: rms.into_iter().map(Some).collect(),
            start: MsValue {
                unit: "ms",
                value: 0.0,
            },
            window: MsValue {
                unit: "ms",
                value: WINDOW_MS as f64,
            },
            hop: MsValue {
                unit: "ms",
                value: HOP_MS as f64,
            },
        },
        attack,
        decay,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stereo(left: Vec<f32>, right: Vec<f32>, sample_rate: u32) -> DecodedAudio {
        DecodedAudio {
            channels: 2,
            sample_rate,
            data: vec![left, right],
        }
    }

    fn values(envelope: &Envelope) -> Vec<f64> {
        envelope
            .rms
            .values
            .iter()
            .map(|value| value.unwrap())
            .collect()
    }

    #[test]
    fn streaming_windows_match_direct_stereo_energy_at_every_rate() {
        for rate in [44_100_u32, 48_000, 96_000] {
            let window = rate as usize * WINDOW_MS / 1_000;
            let hop = rate as usize * HOP_MS / 1_000;
            let frames = window + hop * 3 + hop - 1;
            let left = (0..frames)
                .map(|index| ((index % 17) as f32 - 8.0) / 16.0)
                .collect::<Vec<_>>();
            let right = (0..frames)
                .map(|index| ((index % 11) as f32 - 5.0) / 20.0)
                .collect::<Vec<_>>();
            let measured = values(&measure(&stereo(left.clone(), right.clone(), rate)));
            assert_eq!(measured.len(), 4);
            for (window_index, actual) in measured.iter().enumerate() {
                let start = window_index * hop;
                let expected = (left[start..start + window]
                    .iter()
                    .zip(&right[start..start + window])
                    .map(|(left, right)| {
                        (f64::from(*left).powi(2) + f64::from(*right).powi(2)) * 0.5
                    })
                    .sum::<f64>()
                    / window as f64)
                    .sqrt();
                assert!((actual - expected).abs() < 1.0e-12);
            }
        }
    }

    #[test]
    fn constant_and_hard_panned_levels_pin_channel_normalization() {
        let frames = 4_800;
        let mono = values(&measure(&stereo(
            vec![0.25; frames],
            vec![0.25; frames],
            48_000,
        )));
        assert!(mono.iter().all(|value| (*value - 0.25).abs() < 1.0e-15));
        let hard_left = values(&measure(&stereo(
            vec![0.25; frames],
            vec![0.0; frames],
            48_000,
        )));
        assert!(
            hard_left
                .iter()
                .all(|value| (*value - 0.25 / 2.0_f64.sqrt()).abs() < 1.0e-15)
        );
    }

    #[test]
    fn gain_channel_swap_and_polarity_preserve_the_expected_series() {
        let frames = 4_800;
        let left = (0..frames)
            .map(|index| (index % 13) as f32 / 13.0)
            .collect::<Vec<_>>();
        let right = (0..frames)
            .map(|index| (index % 7) as f32 / 14.0)
            .collect::<Vec<_>>();
        let reference = values(&measure(&stereo(left.clone(), right.clone(), 48_000)));
        let swapped = values(&measure(&stereo(right.clone(), left.clone(), 48_000)));
        let inverted = values(&measure(&stereo(
            left.iter().map(|sample| -*sample).collect(),
            right.iter().map(|sample| -*sample).collect(),
            48_000,
        )));
        let quiet = values(&measure(&stereo(
            left.iter().map(|sample| sample * 0.25).collect(),
            right.iter().map(|sample| sample * 0.25).collect(),
            48_000,
        )));
        for index in 0..reference.len() {
            assert!((reference[index] - swapped[index]).abs() < 1.0e-15);
            assert!((reference[index] - inverted[index]).abs() < 1.0e-15);
            assert!((reference[index] * 0.25 - quiet[index]).abs() < 1.0e-12);
        }
    }

    #[test]
    fn crossing_durations_are_ordered_and_missing_shapes_are_omitted() {
        let (attack, decay) = crossing_times(&[0.0, 0.05, 0.2, 0.5, 1.0, 0.8, 0.05]);
        assert_eq!(attack.unwrap().value, 20.0);
        assert_eq!(decay.unwrap().value, 10.0);
        let (attack, decay) = crossing_times(&[1.0, 1.0, 1.0]);
        assert!(attack.is_none());
        assert!(decay.is_none());
    }

    #[test]
    fn silence_is_zero_and_sub_window_input_is_an_empty_finite_series() {
        let silent = measure(&stereo(vec![0.0; 4_800], vec![0.0; 4_800], 48_000));
        assert!(values(&silent).iter().all(|value| *value == 0.0));
        assert!(silent.attack.is_none());
        assert!(silent.decay.is_none());
        let short = measure(&stereo(vec![0.5; 2_399], vec![0.5; 2_399], 48_000));
        assert!(short.rms.values.is_empty());
        assert!(serde_json::to_string(&short).is_ok());
    }
}
