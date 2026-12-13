//! Deterministic bounded-memory energy-flux transient detector.

use super::measurements::{MsValue, Transients};
use crate::audio::buffer::DecodedAudio;
use crate::error::{EngineError, Result};

const WINDOW_MS: usize = 10;
const BASELINE_WINDOWS: usize = 10;
const REFRACTORY_WINDOWS: usize = 5;
const PEAK_THRESHOLD: f64 = 0.1;
const BASELINE_MULTIPLIER: f64 = 3.0;

fn power(audio: &DecodedAudio, start: usize, frames: usize) -> f64 {
    (start..start + frames)
        .map(|frame| {
            let left = f64::from(audio.data[0][frame]);
            let right = f64::from(audio.data[1][frame]);
            (left * left + right * right) * 0.5
        })
        .sum::<f64>()
        / frames as f64
}

pub(super) fn measure(audio: &DecodedAudio) -> Transients {
    let sample_rate = audio.sample_rate as usize;
    let window_frames = sample_rate * WINDOW_MS / 1_000;
    debug_assert_eq!(sample_rate * WINDOW_MS % 1_000, 0);
    let windows = audio.frames() / window_frames;
    let peak_power = (0..windows)
        .map(|index| power(audio, index * window_frames, window_frames))
        .fold(0.0_f64, f64::max);
    if windows == 0 || peak_power <= 0.0 {
        return Transients {
            count: 0,
            density_per_second: 0.0,
            positions: Vec::new(),
        };
    }

    let mut baseline_ring = [0.0_f64; BASELINE_WINDOWS];
    let mut baseline_sum = 0.0_f64;
    let mut baseline_len = 0_usize;
    let mut previous_power = 0.0_f64;
    let mut previous_strength = 0.0_f64;
    let mut last_onset = None;
    let mut positions = Vec::new();
    for index in 0..windows {
        let current_power = power(audio, index * window_frames, window_frames);
        let strength = (current_power - previous_power).max(0.0);
        let next_strength = if index + 1 < windows {
            (power(audio, (index + 1) * window_frames, window_frames) - current_power).max(0.0)
        } else {
            0.0
        };
        let baseline = if baseline_len == 0 {
            0.0
        } else {
            baseline_sum / baseline_len as f64
        };
        let above_baseline = if baseline == 0.0 {
            strength > 0.0
        } else {
            strength > baseline * BASELINE_MULTIPLIER
        };
        let outside_refractory =
            last_onset.is_none_or(|last: usize| index >= last + REFRACTORY_WINDOWS);
        if strength >= peak_power * PEAK_THRESHOLD
            && above_baseline
            && strength > previous_strength
            && strength >= next_strength
            && outside_refractory
        {
            positions.push(MsValue {
                unit: "ms",
                value: (index * WINDOW_MS) as f64,
            });
            last_onset = Some(index);
        }

        let slot = index % BASELINE_WINDOWS;
        if baseline_len == BASELINE_WINDOWS {
            baseline_sum -= baseline_ring[slot];
        } else {
            baseline_len += 1;
        }
        baseline_ring[slot] = strength;
        baseline_sum += strength;
        previous_power = current_power;
        previous_strength = strength;
    }
    let count = positions.len() as u64;
    let duration = audio.frames() as f64 / f64::from(audio.sample_rate);
    Transients {
        count,
        density_per_second: if duration > 0.0 {
            count as f64 / duration
        } else {
            0.0
        },
        positions,
    }
}

/// Source-domain slicing uses the same energy-flux decisions as the fixed
/// measurement, with explicit sensitivity/gap and an exact 100 Hz frame grid.
/// The existing renderer measurement and its version remain unchanged.
pub(crate) fn source_positions(
    audio: &DecodedAudio,
    sensitivity: f64,
    min_gap_ms: f64,
) -> Result<Vec<usize>> {
    if !sensitivity.is_finite()
        || !(0.0..=1.0).contains(&sensitivity)
        || !min_gap_ms.is_finite()
        || min_gap_ms < 0.0
        || audio.sample_rate == 0
        || !(1..=2).contains(&audio.channels)
        || audio.data.len() != audio.channels
        || audio
            .data
            .iter()
            .any(|channel| channel.len() != audio.frames())
    {
        return Err(EngineError::new(
            "INVALID_ANALYSIS_OPTIONS",
            "source transient options or PCM shape are invalid",
        ));
    }
    let gap = (min_gap_ms / 1000.0 * f64::from(audio.sample_rate)).ceil();
    if !gap.is_finite() || gap >= usize::MAX as f64 {
        return Err(EngineError::new(
            "RESOURCE_LIMIT",
            "source transient gap exceeds addressable frames",
        ));
    }
    if audio.data.iter().flatten().any(|value| !value.is_finite()) {
        return Err(EngineError::new(
            "INVALID_ASSET",
            "source transient PCM must be finite",
        ));
    }
    let gap = gap as usize;
    let rate = audio.sample_rate as u128;
    let windows = if rate < 100 {
        audio.frames()
    } else {
        (((audio.frames() as u128 + 1) * 100 - 1) / rate) as usize
    };
    let boundary = |index: usize| {
        if rate < 100 {
            index
        } else {
            ((index as u128 * rate) / 100) as usize
        }
    };
    let window_power = |index: usize| {
        let start = boundary(index);
        let frames = boundary(index + 1) - start;
        if audio.channels == 2 {
            power(audio, start, frames)
        } else {
            audio.data[0][start..start + frames]
                .iter()
                .map(|&value| f64::from(value).powi(2))
                .sum::<f64>()
                / frames as f64
        }
    };
    let peak = (0..windows).map(window_power).fold(0.0_f64, f64::max);
    if !peak.is_finite() {
        return Err(EngineError::new(
            "INVALID_ASSET",
            "source transient PCM must be finite",
        ));
    }
    if peak == 0.0 {
        return Ok(Vec::new());
    }
    let threshold = 0.2 * (1.0 - sensitivity);
    let multiplier = 1.0 + 4.0 * (1.0 - sensitivity);
    let mut ring = [0.0; BASELINE_WINDOWS];
    let (mut sum, mut count) = (0.0, 0);
    let (mut previous_power, mut previous_strength) = (0.0, 0.0);
    let mut positions = Vec::new();
    for index in 0..windows {
        let current = window_power(index);
        let strength = (current - previous_power).max(0.0);
        let next = if index + 1 < windows {
            (window_power(index + 1) - current).max(0.0)
        } else {
            0.0
        };
        let baseline = if count == 0 { 0.0 } else { sum / count as f64 };
        let frame = boundary(index);
        if strength >= peak * threshold
            && (if baseline == 0.0 {
                strength > 0.0
            } else {
                strength > baseline * multiplier
            })
            && strength > previous_strength
            && strength >= next
            && positions
                .last()
                .is_none_or(|last: &usize| frame.saturating_sub(*last) >= gap)
        {
            if positions.len() == 4096 {
                return Err(EngineError::new(
                    "RESOURCE_LIMIT",
                    "source transient slicing exceeds 4096 slices",
                ));
            }
            positions.push(frame);
        }
        let slot = index % BASELINE_WINDOWS;
        if count == BASELINE_WINDOWS {
            sum -= ring[slot];
        } else {
            count += 1;
        }
        ring[slot] = strength;
        sum += strength;
        previous_power = current;
        previous_strength = strength;
    }
    Ok(positions)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn source_slices_preserve_default_measurement_positions_and_mono_polarity() {
        for rate in [44_100, 48_000, 96_000] {
            let source = impulses(rate, 250, &[20, 100, 180]);
            let expected = vec![
                rate as usize / 50,
                rate as usize / 10,
                rate as usize * 18 / 100,
            ];
            assert_eq!(source_positions(&source, 0.5, 50.0).unwrap(), expected);
            let mono = DecodedAudio {
                channels: 1,
                sample_rate: rate,
                data: vec![
                    source.data[0]
                        .iter()
                        .map(|sample| -sample * 0.125)
                        .collect(),
                ],
            };
            assert_eq!(source_positions(&mono, 0.5, 50.0).unwrap(), expected);
            assert_eq!(
                measure(&source)
                    .positions
                    .iter()
                    .map(|value| (value.value / 1000.0 * f64::from(rate)).round() as usize)
                    .collect::<Vec<_>>(),
                expected
            );
        }
    }

    #[test]
    fn source_slices_handle_rational_windows_gap_sensitivity_and_short_pcm() {
        // A complete rational window may end one frame before exact 10 ms.
        let edge = DecodedAudio {
            channels: 1,
            sample_rate: 44_117,
            data: vec![vec![1.0; 441]],
        };
        assert_eq!(source_positions(&edge, 0.5, 50.0).unwrap(), vec![0]);
        let rate = 44_117;
        let mut source = impulses(rate, 250, &[20, 100, 180]);
        assert_eq!(
            source_positions(&source, 0.5, 50.0).unwrap(),
            vec![882, 4411, 7941]
        );
        assert_eq!(
            source_positions(&source, 0.5, 100.0).unwrap(),
            vec![882, 7941]
        );
        source
            .data
            .iter_mut()
            .for_each(|channel| channel[4411] = 0.4);
        assert_eq!(
            source_positions(&source, 0.0, 0.0).unwrap(),
            vec![882, 7941]
        );
        assert_eq!(
            source_positions(&source, 1.0, 0.0).unwrap(),
            vec![882, 4411, 7941]
        );
        assert!(
            source_positions(&impulses(48000, 9, &[0]), 0.5, 50.0)
                .unwrap()
                .is_empty()
        );
        assert!(
            source_positions(&stereo(vec![], vec![], 48000), 0.5, 50.0)
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn source_slices_reject_invalid_pcm_options_and_excessive_output() {
        let source = impulses(48000, 100, &[0]);
        for (sensitivity, gap) in [(f64::NAN, 50.0), (-0.1, 50.0), (1.1, 50.0), (0.5, -1.0)] {
            assert_eq!(
                source_positions(&source, sensitivity, gap)
                    .unwrap_err()
                    .code,
                "INVALID_ANALYSIS_OPTIONS"
            );
        }
        assert_eq!(
            source_positions(&source, 0.5, f64::MAX).unwrap_err().code,
            "RESOURCE_LIMIT"
        );
        assert_eq!(
            source_positions(
                &stereo(vec![f32::NAN; 480], vec![0.0; 480], 48000),
                0.5,
                50.0
            )
            .unwrap_err()
            .code,
            "INVALID_ASSET"
        );
        let source = DecodedAudio {
            channels: 1,
            sample_rate: 100,
            data: vec![
                (0..4097 * 20)
                    .map(|frame| if frame % 20 == 0 { 1.0 } else { 0.0 })
                    .collect(),
            ],
        };
        assert_eq!(
            source_positions(&source, 0.5, 0.0).unwrap_err().code,
            "RESOURCE_LIMIT"
        );
    }

    fn stereo(left: Vec<f32>, right: Vec<f32>, rate: u32) -> DecodedAudio {
        DecodedAudio {
            channels: 2,
            sample_rate: rate,
            data: vec![left, right],
        }
    }

    fn impulses(rate: u32, duration_ms: usize, at_ms: &[usize]) -> DecodedAudio {
        let frames = rate as usize * duration_ms / 1_000;
        let mut signal = vec![0.0; frames];
        for &at in at_ms {
            signal[rate as usize * at / 1_000] = 1.0;
        }
        stereo(signal.clone(), signal, rate)
    }

    fn positions(measured: &Transients) -> Vec<f64> {
        measured.positions.iter().map(|value| value.value).collect()
    }

    #[test]
    fn impulse_windows_map_to_exact_positions_at_every_rate() {
        for rate in [44_100, 48_000, 96_000] {
            let measured = measure(&impulses(rate, 250, &[20, 100, 180]));
            assert_eq!(positions(&measured), vec![20.0, 100.0, 180.0]);
            assert_eq!(measured.count, 3);
            assert!((measured.density_per_second - 12.0).abs() < 1.0e-12);
        }
    }

    #[test]
    fn refractory_boundary_and_incomplete_trailing_window_are_exact() {
        let measured = measure(&impulses(48_000, 149, &[10, 60, 140]));
        assert_eq!(positions(&measured), vec![10.0, 60.0]);
        let clustered = measure(&impulses(48_000, 100, &[10, 40]));
        assert_eq!(positions(&clustered), vec![10.0]);
    }

    #[test]
    fn gain_channel_swap_and_polarity_do_not_move_decisions() {
        let source = impulses(48_000, 200, &[20, 100]);
        let expected = positions(&measure(&source));
        let left = source.data[0].iter().map(|sample| sample * -0.1).collect();
        let right = source.data[1].iter().map(|sample| sample * 0.1).collect();
        assert_eq!(positions(&measure(&stereo(left, right, 48_000))), expected);
        assert_eq!(
            positions(&measure(&stereo(
                source.data[1].clone(),
                source.data[0].clone(),
                48_000
            ))),
            expected
        );
    }

    #[test]
    fn steady_inputs_have_only_the_documented_leading_edge_and_ramps_have_none() {
        let frames = 9_600;
        let steady = stereo(vec![0.25; frames], vec![0.25; frames], 48_000);
        assert_eq!(positions(&measure(&steady)), vec![0.0]);
        let ramp = (0..frames)
            .map(|index| index as f32 / frames as f32)
            .collect::<Vec<_>>();
        assert!(
            measure(&stereo(ramp.clone(), ramp, 48_000))
                .positions
                .is_empty()
        );

        let mut state = 0x1234_5678_u32;
        let noise = (0..frames)
            .map(|_| {
                state ^= state << 13;
                state ^= state >> 17;
                state ^= state << 5;
                (state as f64 / u32::MAX as f64 * 2.0 - 1.0) as f32 * 0.25
            })
            .collect::<Vec<_>>();
        assert_eq!(
            positions(&measure(&stereo(noise.clone(), noise, 48_000))),
            vec![0.0]
        );
    }

    #[test]
    fn silence_and_sub_window_material_are_empty_and_finite() {
        for audio in [
            stereo(vec![0.0; 4_800], vec![0.0; 4_800], 48_000),
            stereo(vec![1.0; 479], vec![1.0; 479], 48_000),
        ] {
            let measured = measure(&audio);
            assert_eq!(measured.count, 0);
            assert_eq!(measured.density_per_second, 0.0);
            assert!(measured.positions.is_empty());
            assert!(serde_json::to_string(&measured).is_ok());
        }
    }
}
