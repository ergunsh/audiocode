//! Stereo-linked true-peak limiter. The detector uses the same pinned 4×
//! windowed-sinc interpolation as render measurements. Its fixed 12-frame
//! interpolation horizon plus authored lookahead is declared route latency.

use super::detector::time_coefficient;
use crate::analysis::true_peak::{
    TRUE_PEAK_HALF_TAPS, frame_peak_4x, frame_peak_4x_by, true_peak_4x,
};
use crate::audio::buffer::DecodedAudio;
use crate::error::{EngineError, Result};
use crate::ir::types::EffectIr;
use crate::value::round_ties_even;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::VecDeque;

struct Config {
    ceiling_linear: f64,
    release_coefficient: f64,
    latency_frames: usize,
}

fn unit(value: &Value, expected: &str) -> Result<f64> {
    if value.get("unit").and_then(Value::as_str) != Some(expected) {
        return Err(EngineError::new(
            "UNIT_MISMATCH",
            format!("limiter value requires {expected}"),
        ));
    }
    value
        .get("value")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
        .ok_or_else(|| EngineError::new("INVALID_UNIT_VALUE", "limiter value must be finite"))
}

fn config(effect: &EffectIr, sample_rate: u32) -> Result<Config> {
    let EffectIr::Limiter(effect) = effect else {
        return Err(EngineError::new("INVALID_IR", "effect is not a limiter"));
    };
    let ceiling_dbtp = unit(&effect.ceiling, "dbtp")?;
    let release_ms = unit(&effect.release, "ms")?;
    let lookahead_ms = unit(&effect.lookahead, "ms")?;
    if release_ms < 0.0 || !(0.0..=60_000.0).contains(&lookahead_ms) {
        return Err(EngineError::new(
            "INVALID_UNIT_VALUE",
            "limiter release/lookahead is outside its valid range",
        ));
    }
    let authored_frames: usize = round_ties_even(lookahead_ms * 0.001 * f64::from(sample_rate))?
        .try_into()
        .map_err(|_| EngineError::new("RESOURCE_LIMIT", "limiter lookahead is too large"))?;
    let latency_frames = TRUE_PEAK_HALF_TAPS
        .checked_add(authored_frames)
        .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "limiter latency is too large"))?;
    let ceiling_linear = 10.0_f64.powf(ceiling_dbtp / 20.0);
    if !ceiling_linear.is_finite() {
        return Err(EngineError::new(
            "INVALID_UNIT_VALUE",
            "limiter ceiling is not representable",
        ));
    }
    Ok(Config {
        ceiling_linear,
        release_coefficient: time_coefficient(release_ms, sample_rate),
        latency_frames,
    })
}

pub(crate) fn latency_frames(effect: &EffectIr, sample_rate: u32) -> Result<usize> {
    let EffectIr::Limiter(_) = effect else {
        return Ok(0);
    };
    Ok(config(effect, sample_rate)?.latency_frames)
}

pub(crate) fn process(audio: &mut DecodedAudio, effect: &EffectIr) -> Result<()> {
    let config = config(effect, audio.sample_rate)?;
    process_envelope(audio, &config)?;

    // A native-rate gain envelope can create a small new intersample peak of
    // its own. Because the render path executes the complete project whenever
    // a limiter is reachable, this deterministic final linked correction is
    // stable for full and partial requests. It only attenuates and uses the
    // exact same true-peak implementation as the published measurement.
    let valid_start = config.latency_frames.min(audio.frames());
    for _ in 0..3 {
        let measured = true_peak_4x(&audio.data[0][valid_start..])
            .max(true_peak_4x(&audio.data[1][valid_start..])) as f64;
        if measured <= config.ceiling_linear || measured == 0.0 {
            break;
        }
        let correction = (config.ceiling_linear / measured * 0.999_999).clamp(0.0, 1.0);
        for channel in &mut audio.data {
            for sample in channel.iter_mut() {
                *sample = (f64::from(*sample) * correction) as f32;
            }
        }
    }
    Ok(())
}

fn process_envelope(audio: &mut DecodedAudio, config: &Config) -> Result<()> {
    if audio.channels != 2 || audio.data.len() != 2 || audio.data[0].len() != audio.data[1].len() {
        return Err(EngineError::new(
            "INVALID_IR",
            "limiter requires aligned stereo audio",
        ));
    }
    let source = audio.data.clone();
    let mut gain = 1.0_f64;
    for frame in 0..audio.frames() {
        let detected = frame
            .checked_sub(TRUE_PEAK_HALF_TAPS)
            .map(|detector_frame| {
                frame_peak_4x(&source[0], detector_frame)
                    .max(frame_peak_4x(&source[1], detector_frame))
            })
            .unwrap_or(0.0);
        let desired = if detected > config.ceiling_linear && detected > 0.0 {
            config.ceiling_linear / detected
        } else {
            1.0
        };
        gain = if desired < gain {
            desired
        } else {
            config.release_coefficient * gain + (1.0 - config.release_coefficient) * desired
        }
        .clamp(0.0, 1.0);
        let (left, right) = frame
            .checked_sub(config.latency_frames)
            .map(|program_frame| {
                (
                    f64::from(source[0][program_frame]),
                    f64::from(source[1][program_frame]),
                )
            })
            .unwrap_or((0.0, 0.0));
        audio.data[0][frame] = (left * gain) as f32;
        audio.data[1][frame] = (right * gain) as f32;
    }

    Ok(())
}

/// Full-vector Fast-audition oracle. Unlike [`process`], this deliberately
/// omits limiter v1's whole-output correction.
#[cfg(test)]
pub(crate) fn process_audition(audio: &mut DecodedAudio, effect: &EffectIr) -> Result<()> {
    let config = config(effect, audio.sample_rate)?;
    process_envelope(audio, &config)
}

/// Retained implementation of the limiter v1 envelope used only by the
/// explicitly approximate Fast-audition profile.
pub(crate) struct LimiterEnvelopeState {
    config: Config,
    sample_rate: u32,
    input_frame: usize,
    initialized_frame: usize,
    raw_start: usize,
    raw: VecDeque<[f32; 2]>,
    gain: f64,
    max_retained_frames: usize,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LimiterEnvelopeCheckpoint {
    kind: String,
    version: String,
    sample_rate: u32,
    input_frame: usize,
    raw_start: usize,
    raw: Vec<[String; 2]>,
    gain_bits: String,
    max_retained_frames: usize,
}

fn checkpoint_f32(value: &str) -> Result<f32> {
    let bits = value.parse::<u32>().map_err(|_| {
        EngineError::new(
            "INVALID_CHECKPOINT",
            "limiter checkpoint sample bits are malformed",
        )
    })?;
    if bits.to_string() != value {
        return Err(EngineError::new(
            "INVALID_CHECKPOINT",
            "limiter checkpoint sample bits are not canonical",
        ));
    }
    let value = f32::from_bits(bits);
    if !value.is_finite() {
        return Err(EngineError::new(
            "INVALID_CHECKPOINT",
            "limiter checkpoint samples must be finite",
        ));
    }
    Ok(value)
}

impl LimiterEnvelopeState {
    pub(crate) fn initialize(&mut self, absolute_frame: usize) -> Result<()> {
        self.input_frame = absolute_frame;
        self.initialized_frame = absolute_frame;
        self.raw_start = absolute_frame;
        self.raw.clear();
        self.gain = 1.0;
        self.max_retained_frames = 0;
        Ok(())
    }
    pub(crate) fn new(effect: &EffectIr, sample_rate: u32) -> Result<Self> {
        let config = config(effect, sample_rate)?;
        let capacity = config
            .latency_frames
            .max(TRUE_PEAK_HALF_TAPS * 2)
            .checked_add(1)
            .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "limiter ring is too large"))?;
        Ok(Self {
            config,
            sample_rate,
            input_frame: 0,
            initialized_frame: 0,
            raw_start: 0,
            raw: VecDeque::with_capacity(capacity),
            gain: 1.0,
            max_retained_frames: 0,
        })
    }

    pub(crate) fn latency_frames(&self) -> usize {
        self.config.latency_frames
    }

    pub(crate) fn retained_frames(&self) -> usize {
        self.raw.len()
    }

    pub(crate) fn checkpoint(&self) -> Value {
        json!({
            "kind": "limiter-envelope",
            "version": "1",
            "sampleRate": self.sample_rate,
            "inputFrame": self.input_frame,
            "rawStart": self.raw_start,
            "raw": self.raw.iter().map(|frame| [
                frame[0].to_bits().to_string(),
                frame[1].to_bits().to_string(),
            ]).collect::<Vec<_>>(),
            "gainBits": self.gain.to_bits().to_string(),
            "maxRetainedFrames": self.max_retained_frames,
        })
    }

    pub(crate) fn restore_checkpoint(
        &mut self,
        value: &Value,
        expected_input_frame: usize,
    ) -> Result<()> {
        let state: LimiterEnvelopeCheckpoint =
            serde_json::from_value(value.clone()).map_err(|_| {
                EngineError::new(
                    "INVALID_CHECKPOINT",
                    "limiter checkpoint state is malformed",
                )
            })?;
        if state.kind != "limiter-envelope"
            || state.version != "1"
            || state.sample_rate != self.sample_rate
            || state.input_frame != expected_input_frame
            || state.raw_start > state.input_frame
            || state.raw_start.checked_add(state.raw.len()) != Some(state.input_frame)
            || state.raw.len() > self.config.latency_frames.max(TRUE_PEAK_HALF_TAPS * 2)
            || state.max_retained_frames < state.raw.len()
        {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "limiter checkpoint identity or retained extent is incompatible",
            ));
        }
        let gain_bits = state.gain_bits.parse::<u64>().map_err(|_| {
            EngineError::new(
                "INVALID_CHECKPOINT",
                "limiter checkpoint gain bits are malformed",
            )
        })?;
        if gain_bits.to_string() != state.gain_bits {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "limiter checkpoint gain bits are not canonical",
            ));
        }
        let gain = f64::from_bits(gain_bits);
        if !gain.is_finite() || !(0.0..=1.0).contains(&gain) {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "limiter checkpoint gain is outside its domain",
            ));
        }
        let raw = state
            .raw
            .into_iter()
            .map(|frame| Ok([checkpoint_f32(&frame[0])?, checkpoint_f32(&frame[1])?]))
            .collect::<Result<VecDeque<_>>>()?;
        self.input_frame = state.input_frame;
        self.initialized_frame = 0;
        self.raw_start = state.raw_start;
        self.raw = raw;
        self.gain = gain;
        self.max_retained_frames = state.max_retained_frames;
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn max_retained_frames(&self) -> usize {
        self.max_retained_frames
    }

    fn sample(&self, channel: usize, frame: usize) -> f32 {
        // An initialized take has deterministic silence before its anchor.
        // Historical Fast execution always has anchor zero and keeps the same
        // checked ring accesses for every real retained frame.
        if frame < self.initialized_frame {
            return 0.0;
        }
        let value = self
            .raw
            .get(
                frame
                    .checked_sub(self.raw_start)
                    .expect("retained frame precedes ring"),
            )
            .expect("retained limiter frame is missing");
        value[channel]
    }

    fn frame_peak(&self, channel: usize, frame: usize) -> f64 {
        frame_peak_4x_by(self.input_frame + 1, frame, |index| {
            self.sample(channel, index)
        })
    }

    #[cfg(test)]
    pub(crate) fn process(&mut self, input: &DecodedAudio) -> Result<DecodedAudio> {
        self.process_detected(input, None, &|| false)
    }

    pub(crate) fn process_prepared(
        &mut self,
        input: &DecodedAudio,
        cancelled: &(impl Fn() -> bool + Sync),
    ) -> Result<DecodedAudio> {
        static THREADS: std::sync::OnceLock<usize> = std::sync::OnceLock::new();
        let available = *THREADS.get_or_init(|| {
            std::thread::available_parallelism()
                .map_or(1, usize::from)
                .min(16)
        });
        self.process_prepared_with_workers(input, cancelled, available)
    }

    fn process_prepared_with_workers(
        &mut self,
        input: &DecodedAudio,
        cancelled: &(impl Fn() -> bool + Sync),
        available: usize,
    ) -> Result<DecodedAudio> {
        self.validate_input(input)?;
        let workers = available.min(input.frames() / 1024).max(1);
        if workers == 1 {
            return self.process_detected(input, None, cancelled);
        }
        let origin = self.input_frame;
        origin
            .checked_add(input.frames())
            .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "limiter cursor is too large"))?;
        let mut peaks = vec![0.0; input.frames()];
        let chunk = peaks.len().div_ceil(workers);
        let previous: &Self = self;
        let run = |peaks: &mut [f64], offset: usize| -> Result<()> {
            for (index, peak) in peaks.iter_mut().enumerate() {
                if index % 512 == 0 && cancelled() {
                    return Err(EngineError::new(
                        "CANCELLED",
                        "limiter detection was cancelled",
                    ));
                }
                let frame = origin + offset + index;
                if let Some(center) = frame.checked_sub(TRUE_PEAK_HALF_TAPS) {
                    let channel_peak = |channel| {
                        // The original detector at input frame t only reads
                        // through t. Later input in this prepared buffer is
                        // excluded by the same finite-domain length and center.
                        frame_peak_4x_by(frame + 1, center, |source| {
                            if source < origin {
                                previous.sample(channel, source)
                            } else {
                                input.data[channel][source - origin]
                            }
                        })
                    };
                    *peak = channel_peak(0).max(channel_peak(1));
                }
            }
            Ok(())
        };
        std::thread::scope(|scope| {
            let mut chunks = peaks.chunks_mut(chunk).enumerate();
            let (_, first) = chunks.next().expect("nonempty parallel detector");
            let mut handles = Vec::with_capacity(workers - 1);
            for (index, peaks) in chunks {
                let run = &run;
                handles.push(
                    std::thread::Builder::new()
                        .name("audio-peak".into())
                        .spawn_scoped(scope, move || run(peaks, index * chunk))
                        .map_err(|_| {
                            EngineError::new("RESOURCE_LIMIT", "cannot start detector worker")
                        })?,
                );
            }
            let mut result = run(first, 0);
            for handle in handles {
                let next = handle.join().unwrap_or_else(|_| {
                    Err(EngineError::new("INTERNAL_ERROR", "detector worker failed"))
                });
                if result.is_ok() {
                    result = next;
                }
            }
            result
        })?;
        // Only the independent finite detector was parallelized. Raw history,
        // release/attack recurrence and output conversion advance once, in the
        // original sample order, using the exact same detector values.
        self.process_detected(input, Some(&peaks), cancelled)
    }

    fn validate_input(&self, input: &DecodedAudio) -> Result<()> {
        if input.channels != 2
            || input.data.len() != 2
            || input.data[0].len() != input.data[1].len()
            || input.sample_rate != self.sample_rate
        {
            return Err(EngineError::new(
                "INVALID_IR",
                "retained limiter input must be aligned stereo at the session rate",
            ));
        }
        Ok(())
    }

    /// Small retained blocks reuse their input storage. Both paths call the
    /// same ordered detector/envelope owner; no DSP formula is duplicated.
    pub(crate) fn process_in_place(&mut self, audio: &mut DecodedAudio) -> Result<()> {
        self.validate_input(audio)?;
        for offset in 0..audio.frames() {
            let sample = self.process_sample([audio.data[0][offset], audio.data[1][offset]], None);
            audio.data[0][offset] = sample[0];
            audio.data[1][offset] = sample[1];
        }
        Ok(())
    }

    fn process_sample(&mut self, input: [f32; 2], peak: Option<f64>) -> [f32; 2] {
        let frame = self.input_frame;
        self.raw.push_back(input);
        self.max_retained_frames = self.max_retained_frames.max(self.raw.len());
        let detected = if let Some(peak) = peak {
            peak
        } else {
            frame
                .checked_sub(TRUE_PEAK_HALF_TAPS)
                .map(|detector_frame| {
                    self.frame_peak(0, detector_frame)
                        .max(self.frame_peak(1, detector_frame))
                })
                .unwrap_or(0.0)
        };
        let desired = if detected > self.config.ceiling_linear && detected > 0.0 {
            self.config.ceiling_linear / detected
        } else {
            1.0
        };
        self.gain = if desired < self.gain {
            desired
        } else {
            self.config.release_coefficient * self.gain
                + (1.0 - self.config.release_coefficient) * desired
        }
        .clamp(0.0, 1.0);
        let (left, right) = frame
            .checked_sub(self.config.latency_frames)
            .map(|program_frame| {
                (
                    f64::from(self.sample(0, program_frame)),
                    f64::from(self.sample(1, program_frame)),
                )
            })
            .unwrap_or((0.0, 0.0));
        let output = [(left * self.gain) as f32, (right * self.gain) as f32];
        self.input_frame += 1;

        let detector_need = self.input_frame.saturating_sub(TRUE_PEAK_HALF_TAPS * 2 - 1);
        let program_need = self.input_frame.saturating_sub(self.config.latency_frames);
        let retain_from = detector_need.min(program_need);
        while self.raw_start < retain_from {
            self.raw.pop_front();
            self.raw_start += 1;
        }
        output
    }

    fn process_detected(
        &mut self,
        input: &DecodedAudio,
        peaks: Option<&[f64]>,
        cancelled: &impl Fn() -> bool,
    ) -> Result<DecodedAudio> {
        self.validate_input(input)?;
        debug_assert!(peaks.is_none_or(|peaks| peaks.len() == input.frames()));
        let mut output = DecodedAudio {
            channels: 2,
            sample_rate: self.sample_rate,
            data: vec![
                Vec::with_capacity(input.frames()),
                Vec::with_capacity(input.frames()),
            ],
        };
        for offset in 0..input.frames() {
            if offset % 512 == 0 && cancelled() {
                return Err(EngineError::new(
                    "CANCELLED",
                    "limiter replay was cancelled",
                ));
            }
            let output_sample = self.process_sample(
                [input.data[0][offset], input.data[1][offset]],
                peaks.map(|peaks| peaks[offset]),
            );
            output.data[0].push(output_sample[0]);
            output.data[1].push(output_sample[1]);
        }
        Ok(output)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ir::types::LimiterEffectIr;
    use serde_json::json;

    fn effect(ceiling: f64, release: f64, lookahead: f64) -> EffectIr {
        EffectIr::Limiter(Box::new(LimiterEffectIr {
            id: "limit".into(),
            ceiling: json!({ "unit": "dbtp", "value": ceiling }),
            release: json!({ "unit": "ms", "value": release }),
            lookahead: json!({ "unit": "ms", "value": lookahead }),
            structural_hash: "unused".into(),
        }))
    }

    fn stereo(left: Vec<f32>, right: Vec<f32>) -> DecodedAudio {
        DecodedAudio {
            channels: 2,
            sample_rate: 48_000,
            data: vec![left, right],
        }
    }

    #[test]
    fn prepared_detector_preserves_serial_limiter_pcm_and_complete_state() {
        let frames = 16_389;
        for rate in [44_100, 48_000, 96_000] {
            for lookahead in [0.0, 2.5, 17.0] {
                let effect = effect(-12.0, 31.0, lookahead);
                let source = DecodedAudio {
                    channels: 2,
                    sample_rate: rate,
                    data: (0..2)
                        .map(|channel| {
                            (0..frames)
                                .map(|frame| {
                                    let amplitude = if (frame / 997 + channel) % 3 == 0 {
                                        2.4
                                    } else {
                                        0.001
                                    };
                                    ((frame as f64 * (0.217 + channel as f64 * 0.214)).sin()
                                        * amplitude) as f32
                                })
                                .collect()
                        })
                        .collect(),
                };
                let mut serial = LimiterEnvelopeState::new(&effect, rate).unwrap();
                let expected = serial.process(&source).unwrap();
                assert!(serial.gain < 1.0, "exercise actual gain recurrence");
                let mut prepared = LimiterEnvelopeState::new(&effect, rate).unwrap();
                let mut cursor = 0;
                for end in [1, 7, 511, 1023, 3073, frames] {
                    let input = DecodedAudio {
                        channels: 2,
                        sample_rate: rate,
                        data: source
                            .data
                            .iter()
                            .map(|samples| samples[cursor..end].to_vec())
                            .collect(),
                    };
                    let actual = prepared
                        .process_prepared_with_workers(&input, &|| false, 3)
                        .unwrap();
                    for channel in 0..2 {
                        assert!(
                            actual.data[channel]
                                .iter()
                                .zip(&expected.data[channel][cursor..end])
                                .all(|(a, b)| a.to_bits() == b.to_bits()),
                            "rate={rate}, lookahead={lookahead}, cursor={cursor}"
                        );
                    }
                    let state = prepared.checkpoint();
                    prepared = LimiterEnvelopeState::new(&effect, rate).unwrap();
                    prepared.restore_checkpoint(&state, end).unwrap();
                    cursor = end;
                }
                assert_eq!(prepared.checkpoint(), serial.checkpoint());
                let mut cancelled = LimiterEnvelopeState::new(&effect, rate).unwrap();
                let before = cancelled.checkpoint();
                assert_eq!(
                    cancelled
                        .process_prepared_with_workers(&source, &|| true, 3)
                        .err()
                        .expect("prepared detector must cancel")
                        .code,
                    "CANCELLED"
                );
                assert_eq!(cancelled.checkpoint(), before);
            }
        }
    }

    const CANDIDATE_HORIZON: usize = TRUE_PEAK_HALF_TAPS * 2;
    const CANDIDATE_PASS_CAP: usize = 8;
    const PROJECTION_HORIZON: usize = TRUE_PEAK_HALF_TAPS * 3;
    const PROJECTION_PASS_CAP: usize = 256;

    fn independent_true_peak(samples: &[f32]) -> f64 {
        let mut peak = 0.0_f64;
        for quarter_frame in 0..samples.len().saturating_mul(4) {
            let position = quarter_frame as f64 / 4.0;
            let center = position.floor() as isize;
            let mut sum = 0.0_f64;
            let mut normalization = 0.0_f64;
            for index in center - 11..=center + 12 {
                if index < 0 || index >= samples.len() as isize {
                    continue;
                }
                let distance = position - index as f64;
                let normalized = distance / 12.0;
                if normalized.abs() >= 1.0 {
                    continue;
                }
                let sinc = if distance == 0.0 {
                    1.0
                } else {
                    (std::f64::consts::PI * distance).sin() / (std::f64::consts::PI * distance)
                };
                let window = 0.42
                    + 0.5 * (std::f64::consts::PI * normalized).cos()
                    + 0.08 * (2.0 * std::f64::consts::PI * normalized).cos();
                let coefficient = sinc * window;
                sum += f64::from(samples[index as usize]) * coefficient;
                normalization += coefficient;
            }
            if normalization.abs() > f64::EPSILON {
                peak = peak.max((sum / normalization).abs());
            }
        }
        peak
    }

    fn settle_candidate_window(
        audio: &mut DecodedAudio,
        ceiling: f64,
        committed: usize,
        closed_frame: usize,
        available: usize,
    ) -> Result<()> {
        let first = closed_frame.saturating_sub(CANDIDATE_HORIZON - 1);
        for _ in 0..CANDIDATE_PASS_CAP {
            let mut worst = (0.0_f64, first);
            for frame in first..=closed_frame {
                let peak = if frame < available {
                    frame_peak_4x(&audio.data[0][..available], frame)
                        .max(frame_peak_4x(&audio.data[1][..available], frame))
                } else {
                    0.0
                };
                if peak > worst.0 {
                    worst = (peak, frame);
                }
            }
            if worst.0 <= ceiling || worst.0 == 0.0 {
                return Ok(());
            }
            let start = committed;
            let end = available;
            if start >= end {
                return Err(EngineError::new(
                    "LIMITER_CANDIDATE_DID_NOT_CONVERGE",
                    "bounded correction requires an already committed sample",
                ));
            }
            let correction = (ceiling / worst.0 * 0.999_999).clamp(0.0, 1.0);
            for channel in &mut audio.data {
                for sample in &mut channel[start..end] {
                    *sample = (f64::from(*sample) * correction) as f32;
                }
            }
        }
        Err(EngineError::new(
            "LIMITER_CANDIDATE_DID_NOT_CONVERGE",
            "bounded correction exceeded its pass cap",
        ))
    }

    fn bounded_candidate(
        source: &DecodedAudio,
        limiter: &EffectIr,
        partitions: &[usize],
    ) -> Result<DecodedAudio> {
        let config = config(limiter, source.sample_rate)?;
        let mut audio = source.clone();
        process_envelope(&mut audio, &config)?;
        for channel in &mut audio.data {
            let frames = channel.len();
            channel.copy_within(
                ..frames.saturating_sub(CANDIDATE_HORIZON),
                CANDIDATE_HORIZON,
            );
            channel[..CANDIDATE_HORIZON.min(frames)].fill(0.0);
        }
        let mut frontier = 0_usize;
        let mut partition = 0_usize;
        while frontier < audio.frames() {
            let next = (frontier + partitions[partition % partitions.len()]).min(audio.frames());
            while frontier < next {
                let available = frontier + 1;
                if frontier >= TRUE_PEAK_HALF_TAPS {
                    let closed = frontier - TRUE_PEAK_HALF_TAPS;
                    let committed = frontier.saturating_sub(CANDIDATE_HORIZON);
                    settle_candidate_window(
                        &mut audio,
                        config.ceiling_linear,
                        committed,
                        closed,
                        available,
                    )?;
                }
                frontier += 1;
            }
            partition += 1;
        }
        let total_frames = audio.frames();
        let first_tail = total_frames.saturating_sub(TRUE_PEAK_HALF_TAPS);
        for closed in first_tail..total_frames {
            let committed = closed.saturating_sub(TRUE_PEAK_HALF_TAPS);
            settle_candidate_window(
                &mut audio,
                config.ceiling_linear,
                committed,
                closed,
                total_frames,
            )?;
        }
        Ok(audio)
    }

    fn margin_candidate(
        source: &DecodedAudio,
        limiter: &EffectIr,
        safety_db: f64,
    ) -> Result<DecodedAudio> {
        let config = config(limiter, source.sample_rate)?;
        let safety = 10.0_f64.powf(-safety_db / 20.0);
        let mut output = source.clone();
        let mut gain = 1.0_f64;
        for frame in 0..source.frames() {
            let detected = frame
                .checked_sub(TRUE_PEAK_HALF_TAPS)
                .map(|detector_frame| {
                    frame_peak_4x(&source.data[0], detector_frame)
                        .max(frame_peak_4x(&source.data[1], detector_frame))
                })
                .unwrap_or(0.0);
            let desired = if detected > config.ceiling_linear && detected > 0.0 {
                config.ceiling_linear * safety / detected
            } else {
                1.0
            };
            gain = if desired < gain {
                desired
            } else {
                config.release_coefficient * gain + (1.0 - config.release_coefficient) * desired
            }
            .clamp(0.0, 1.0);
            let (left, right) = frame
                .checked_sub(config.latency_frames)
                .map(|program_frame| {
                    (
                        f64::from(source.data[0][program_frame]),
                        f64::from(source.data[1][program_frame]),
                    )
                })
                .unwrap_or((0.0, 0.0));
            output.data[0][frame] = (left * gain) as f32;
            output.data[1][frame] = (right * gain) as f32;
        }
        Ok(output)
    }

    struct ProjectionConstraint {
        fixed: f64,
        coefficients: Vec<f64>,
    }

    const LP_EPSILON: f64 = 1.0e-7;
    const LP_PIVOT_CAP: usize = 100_000;

    enum LpOutcome {
        Optimal(Vec<f64>, usize),
        Infeasible,
        Unbounded,
        PivotLimit,
    }

    struct LpTableau {
        rows: usize,
        variables: usize,
        basis: Vec<isize>,
        nonbasis: Vec<isize>,
        values: Vec<Vec<f64>>,
        pivots: usize,
    }

    impl LpTableau {
        fn new(a: &[Vec<f64>], b: &[f64], objective: &[f64]) -> Self {
            let rows = b.len();
            let variables = objective.len();
            let mut basis = vec![0_isize; rows];
            let mut nonbasis = vec![0_isize; variables + 1];
            let mut values = vec![vec![0.0_f64; variables + 2]; rows + 2];
            for row in 0..rows {
                for column in 0..variables {
                    values[row][column] = a[row][column];
                }
                basis[row] = (variables + row) as isize;
                values[row][variables] = -1.0;
                values[row][variables + 1] = b[row];
            }
            for column in 0..variables {
                nonbasis[column] = column as isize;
                values[rows][column] = -objective[column];
            }
            nonbasis[variables] = -1;
            values[rows + 1][variables] = 1.0;
            Self {
                rows,
                variables,
                basis,
                nonbasis,
                values,
                pivots: 0,
            }
        }

        fn pivot(&mut self, row: usize, column: usize) -> bool {
            self.pivots += 1;
            if self.pivots > LP_PIVOT_CAP {
                return false;
            }
            let inverse = 1.0 / self.values[row][column];
            for other_row in 0..self.rows + 2 {
                if other_row == row {
                    continue;
                }
                for other_column in 0..self.variables + 2 {
                    if other_column == column {
                        continue;
                    }
                    self.values[other_row][other_column] -=
                        self.values[row][other_column] * self.values[other_row][column] * inverse;
                }
            }
            for other_column in 0..self.variables + 2 {
                if other_column != column {
                    self.values[row][other_column] *= inverse;
                }
            }
            for other_row in 0..self.rows + 2 {
                if other_row != row {
                    self.values[other_row][column] *= -inverse;
                }
            }
            self.values[row][column] = inverse;
            std::mem::swap(&mut self.basis[row], &mut self.nonbasis[column]);
            true
        }

        fn simplex(&mut self, phase: usize) -> Option<bool> {
            let objective_row = if phase == 1 { self.rows + 1 } else { self.rows };
            loop {
                let mut entering = None;
                for column in 0..=self.variables {
                    if phase == 2 && self.nonbasis[column] == -1 {
                        continue;
                    }
                    entering = match entering {
                        None => Some(column),
                        Some(current)
                            if self.values[objective_row][column]
                                < self.values[objective_row][current] - LP_EPSILON
                                || ((self.values[objective_row][column]
                                    - self.values[objective_row][current])
                                    .abs()
                                    <= LP_EPSILON
                                    && self.nonbasis[column] < self.nonbasis[current]) =>
                        {
                            Some(column)
                        }
                        Some(current) => Some(current),
                    };
                }
                let entering = entering.expect("simplex has an entering column");
                if self.values[objective_row][entering] >= -LP_EPSILON {
                    return Some(true);
                }
                let mut leaving = None;
                for row in 0..self.rows {
                    if self.values[row][entering] <= LP_EPSILON {
                        continue;
                    }
                    leaving = match leaving {
                        None => Some(row),
                        Some(current) => {
                            let ratio =
                                self.values[row][self.variables + 1] / self.values[row][entering];
                            let current_ratio = self.values[current][self.variables + 1]
                                / self.values[current][entering];
                            if ratio < current_ratio - LP_EPSILON
                                || ((ratio - current_ratio).abs() <= LP_EPSILON
                                    && self.basis[row] < self.basis[current])
                            {
                                Some(row)
                            } else {
                                Some(current)
                            }
                        }
                    };
                }
                let leaving = leaving?;
                if !self.pivot(leaving, entering) {
                    return Some(false);
                }
            }
        }

        fn solve(mut self) -> LpOutcome {
            let mut most_negative = 0_usize;
            for row in 1..self.rows {
                if self.values[row][self.variables + 1]
                    < self.values[most_negative][self.variables + 1]
                {
                    most_negative = row;
                }
            }
            if self.values[most_negative][self.variables + 1] < -LP_EPSILON {
                if !self.pivot(most_negative, self.variables) {
                    return LpOutcome::PivotLimit;
                }
                match self.simplex(1) {
                    None => return LpOutcome::Infeasible,
                    Some(false) => return LpOutcome::PivotLimit,
                    Some(true) => {}
                }
                if self.values[self.rows + 1][self.variables + 1] < -LP_EPSILON {
                    return LpOutcome::Infeasible;
                }
                if let Some(row) = self.basis.iter().position(|basis| *basis == -1) {
                    let mut entering = 0_usize;
                    for column in 1..=self.variables {
                        if self.values[row][column] < self.values[row][entering] - LP_EPSILON
                            || ((self.values[row][column] - self.values[row][entering]).abs()
                                <= LP_EPSILON
                                && self.nonbasis[column] < self.nonbasis[entering])
                        {
                            entering = column;
                        }
                    }
                    if self.values[row][entering].abs() > LP_EPSILON && !self.pivot(row, entering) {
                        return LpOutcome::PivotLimit;
                    }
                }
            }
            match self.simplex(2) {
                None => LpOutcome::Unbounded,
                Some(false) => LpOutcome::PivotLimit,
                Some(true) => {
                    let mut solution = vec![0.0_f64; self.variables];
                    for row in 0..self.rows {
                        if self.basis[row] >= 0 && (self.basis[row] as usize) < self.variables {
                            solution[self.basis[row] as usize] =
                                self.values[row][self.variables + 1];
                        }
                    }
                    LpOutcome::Optimal(solution, self.pivots)
                }
            }
        }
    }

    fn interpolation_weights(frames: usize, frame: usize, phase: usize) -> Vec<(usize, f64)> {
        let position = frame as f64 + phase as f64 / 4.0;
        let center = position.floor() as isize;
        let mut weights = Vec::new();
        let mut normalization = 0.0_f64;
        for sample_index in center - 11..=center + 12 {
            if sample_index < 0 || sample_index >= frames as isize {
                continue;
            }
            let distance = position - sample_index as f64;
            let normalized = distance / 12.0;
            if normalized.abs() >= 1.0 {
                continue;
            }
            let sinc = if distance.abs() < f64::EPSILON {
                1.0
            } else {
                (std::f64::consts::PI * distance).sin() / (std::f64::consts::PI * distance)
            };
            let weight = sinc
                * (0.42
                    + 0.5 * (std::f64::consts::PI * normalized).cos()
                    + 0.08 * (2.0 * std::f64::consts::PI * normalized).cos());
            normalization += weight;
            weights.push((sample_index as usize, weight));
        }
        if normalization.abs() > f64::EPSILON {
            for (_, weight) in &mut weights {
                *weight /= normalization;
            }
        }
        weights
    }

    fn settle_scalar_interval(
        output: &mut DecodedAudio,
        ceiling: f64,
        mutable_start: usize,
        closed_frame: usize,
        available: usize,
    ) -> Result<()> {
        let measured = frame_peak_4x(&output.data[0][..available], closed_frame)
            .max(frame_peak_4x(&output.data[1][..available], closed_frame));
        if measured <= ceiling {
            return Ok(());
        }
        let first = mutable_start.saturating_sub(TRUE_PEAK_HALF_TAPS);
        let target = ceiling * 0.999_99;
        let mut lower = 0.0_f64;
        let mut upper = 1.0_f64;
        for frame in first..=closed_frame {
            for phase in 0..4 {
                let weights = interpolation_weights(available, frame, phase);
                for channel in 0..2 {
                    let mut fixed = 0.0_f64;
                    let mut mutable = 0.0_f64;
                    for (sample, weight) in &weights {
                        let contribution = weight * f64::from(output.data[channel][*sample]);
                        if *sample < mutable_start {
                            fixed += contribution;
                        } else {
                            mutable += contribution;
                        }
                    }
                    if mutable.abs() <= f64::EPSILON {
                        if fixed.abs() > ceiling {
                            return Err(EngineError::new(
                                "LIMITER_SCALAR_INTERVAL_INFEASIBLE",
                                "a committed contribution exceeds the true-peak ceiling",
                            ));
                        }
                        continue;
                    }
                    let endpoint_a = (-target - fixed) / mutable;
                    let endpoint_b = (target - fixed) / mutable;
                    lower = lower.max(endpoint_a.min(endpoint_b));
                    upper = upper.min(endpoint_a.max(endpoint_b));
                    if lower > upper || upper < 0.0 || lower > 1.0 {
                        return Err(EngineError::new(
                            "LIMITER_SCALAR_INTERVAL_INFEASIBLE",
                            format!(
                                "the linked scalar interval is empty; mutable start {mutable_start}, closed frame {closed_frame}, available {available}"
                            ),
                        ));
                    }
                }
            }
        }
        let correction = upper.clamp(0.0, 1.0);
        for channel in &mut output.data {
            for sample in &mut channel[mutable_start..available] {
                *sample = (f64::from(*sample) * correction) as f32;
            }
        }
        let measured = (first..=closed_frame)
            .map(|frame| {
                frame_peak_4x(&output.data[0][..available], frame)
                    .max(frame_peak_4x(&output.data[1][..available], frame))
            })
            .fold(0.0_f64, f64::max);
        if measured > ceiling {
            return Err(EngineError::new(
                "LIMITER_SCALAR_INTERVAL_ROUNDING",
                "the solved linked scalar interval exceeded the f32 ceiling",
            ));
        }
        Ok(())
    }

    fn scalar_interval_candidate(
        source: &DecodedAudio,
        limiter: &EffectIr,
        horizon: usize,
    ) -> Result<DecodedAudio> {
        let config = config(limiter, source.sample_rate)?;
        let mut output = source.clone();
        process_envelope(&mut output, &config)?;
        for channel in &mut output.data {
            let frames = channel.len();
            channel.copy_within(..frames.saturating_sub(horizon), horizon);
            channel[..horizon.min(frames)].fill(0.0);
        }
        for frontier in 0..output.frames() {
            if frontier >= TRUE_PEAK_HALF_TAPS {
                settle_scalar_interval(
                    &mut output,
                    config.ceiling_linear,
                    frontier.saturating_sub(horizon),
                    frontier - TRUE_PEAK_HALF_TAPS,
                    frontier + 1,
                )?;
            }
        }
        let total_frames = output.frames();
        let mutable_start = total_frames.saturating_sub(horizon);
        for closed in total_frames.saturating_sub(TRUE_PEAK_HALF_TAPS)..total_frames {
            settle_scalar_interval(
                &mut output,
                config.ceiling_linear,
                mutable_start,
                closed,
                total_frames,
            )?;
        }
        Ok(output)
    }

    fn conservative_sample_bound_candidate(
        source: &DecodedAudio,
        ceiling: f64,
    ) -> (DecodedAudio, f64) {
        let interpolation_l1 = (0..source.frames())
            .flat_map(|frame| {
                (0..4).map(move |phase| {
                    interpolation_weights(source.frames(), frame, phase)
                        .iter()
                        .map(|(_, weight)| weight.abs())
                        .sum::<f64>()
                })
            })
            .fold(1.0_f64, f64::max);
        let sample_ceiling = ceiling / interpolation_l1;
        let mut output = source.clone();
        for frame in 0..source.frames() {
            let frame_peak =
                f64::from(source.data[0][frame].abs().max(source.data[1][frame].abs()));
            let gain = if frame_peak > sample_ceiling {
                sample_ceiling / frame_peak
            } else {
                1.0
            };
            output.data[0][frame] = (f64::from(source.data[0][frame]) * gain) as f32;
            output.data[1][frame] = (f64::from(source.data[1][frame]) * gain) as f32;
        }
        (output, interpolation_l1)
    }

    fn settle_projection_window(
        base: &DecodedAudio,
        output: &mut DecodedAudio,
        gains: &mut [f64],
        ceiling: f64,
        mutable_start: usize,
        closed_frame: usize,
        available: usize,
    ) -> Result<usize> {
        let first = mutable_start.saturating_sub(TRUE_PEAK_HALF_TAPS);
        let measured = frame_peak_4x(&output.data[0][..available], closed_frame)
            .max(frame_peak_4x(&output.data[1][..available], closed_frame));
        if measured <= ceiling {
            return Ok(0);
        }
        let variables = available - mutable_start;
        let mut constraints = Vec::new();
        for frame in first..=closed_frame {
            for phase in 0..4 {
                let weights = interpolation_weights(available, frame, phase);
                for channel in 0..2 {
                    let mut constraint = ProjectionConstraint {
                        fixed: 0.0,
                        coefficients: vec![0.0; variables],
                    };
                    for (sample, weight) in &weights {
                        if *sample < mutable_start {
                            constraint.fixed += weight * f64::from(output.data[channel][*sample]);
                        } else {
                            constraint.coefficients[*sample - mutable_start] =
                                weight * f64::from(base.data[channel][*sample]);
                        }
                    }
                    constraints.push(constraint);
                }
            }
        }

        let target = ceiling * 0.999_99;
        for pass in 0..PROJECTION_PASS_CAP {
            let mut worst = 0.0_f64;
            for constraint in &constraints {
                let value = constraint.fixed
                    + constraint
                        .coefficients
                        .iter()
                        .enumerate()
                        .map(|(offset, coefficient)| coefficient * gains[mutable_start + offset])
                        .sum::<f64>();
                let violation = value.abs() - target;
                if violation <= 0.0 {
                    continue;
                }
                let norm = constraint
                    .coefficients
                    .iter()
                    .map(|coefficient| coefficient * coefficient)
                    .sum::<f64>();
                if norm <= f64::EPSILON {
                    if value.abs() <= ceiling {
                        continue;
                    }
                    return Err(EngineError::new(
                        "LIMITER_PROJECTION_INFEASIBLE",
                        format!(
                            "a committed contribution {value} exceeds ceiling {ceiling}; mutable start {mutable_start}, closed frame {closed_frame}, available {available}"
                        ),
                    ));
                }
                worst = worst.max(violation);
                let direction = value.signum() * violation / norm;
                for (offset, coefficient) in constraint.coefficients.iter().enumerate() {
                    let gain = &mut gains[mutable_start + offset];
                    *gain = (*gain - direction * coefficient).clamp(0.0, 1.0);
                }
            }
            for channel in 0..2 {
                for (offset, gain) in gains[mutable_start..available].iter().enumerate() {
                    let frame = mutable_start + offset;
                    output.data[channel][frame] =
                        (f64::from(base.data[channel][frame]) * gain) as f32;
                }
            }
            if worst <= ceiling * 1.0e-10 {
                let measured = (first..=closed_frame)
                    .map(|frame| {
                        frame_peak_4x(&output.data[0][..available], frame)
                            .max(frame_peak_4x(&output.data[1][..available], frame))
                    })
                    .fold(0.0_f64, f64::max);
                if measured <= ceiling {
                    return Ok(pass + 1);
                }
            }
        }
        Err(EngineError::new(
            "LIMITER_PROJECTION_DID_NOT_CONVERGE",
            format!(
                "bounded gain projection exceeded its pass cap; mutable start {mutable_start}, closed frame {closed_frame}, available {available}"
            ),
        ))
    }

    fn settle_simplex_window(
        base: &DecodedAudio,
        output: &mut DecodedAudio,
        gains: &mut [f64],
        ceiling: f64,
        mutable_start: usize,
        closed_frame: usize,
        available: usize,
    ) -> Result<usize> {
        let measured = frame_peak_4x(&output.data[0][..available], closed_frame)
            .max(frame_peak_4x(&output.data[1][..available], closed_frame));
        if measured <= ceiling {
            return Ok(0);
        }
        let first = mutable_start.saturating_sub(TRUE_PEAK_HALF_TAPS);
        let gain_count = available - mutable_start;
        let variables = gain_count * 2;
        let guarded_target = ceiling * 0.999_999_9;
        let mut matrix = Vec::new();
        let mut bounds = Vec::new();
        for frame in first..=closed_frame {
            for phase in 0..4 {
                let weights = interpolation_weights(available, frame, phase);
                for channel in 0..2 {
                    let mut fixed = 0.0_f64;
                    let mut coefficients = vec![0.0_f64; gain_count];
                    for (sample, weight) in &weights {
                        if *sample < mutable_start {
                            fixed += weight * f64::from(output.data[channel][*sample]);
                        } else {
                            coefficients[*sample - mutable_start] =
                                weight * f64::from(base.data[channel][*sample]);
                        }
                    }
                    let current = coefficients
                        .iter()
                        .enumerate()
                        .map(|(offset, coefficient)| coefficient * gains[mutable_start + offset])
                        .sum::<f64>();
                    let current_value = fixed + current;
                    let mut positive = vec![0.0_f64; variables];
                    let mut negative = vec![0.0_f64; variables];
                    for (offset, coefficient) in coefficients.iter().enumerate() {
                        positive[offset] = *coefficient;
                        positive[gain_count + offset] = -*coefficient;
                        negative[offset] = -*coefficient;
                        negative[gain_count + offset] = *coefficient;
                    }
                    matrix.push(positive);
                    bounds.push(
                        if current_value > ceiling {
                            guarded_target
                        } else {
                            ceiling
                        } - current_value,
                    );
                    matrix.push(negative);
                    bounds.push(
                        if current_value < -ceiling {
                            guarded_target
                        } else {
                            ceiling
                        } + current_value,
                    );
                }
            }
        }
        for offset in 0..gain_count {
            let mut upper = vec![0.0_f64; variables];
            upper[offset] = 1.0;
            upper[gain_count + offset] = -1.0;
            matrix.push(upper);
            bounds.push(1.0 - gains[mutable_start + offset]);

            let mut lower = vec![0.0_f64; variables];
            lower[offset] = -1.0;
            lower[gain_count + offset] = 1.0;
            matrix.push(lower);
            bounds.push(gains[mutable_start + offset]);
        }
        let objective = vec![-1.0_f64; variables];
        let (solution, pivots) = match LpTableau::new(&matrix, &bounds, &objective).solve() {
            LpOutcome::Optimal(solution, pivots) => (solution, pivots),
            LpOutcome::Infeasible => {
                return Err(EngineError::new(
                    "LIMITER_SIMPLEX_INFEASIBLE",
                    format!(
                        "the bounded linked-gain polytope is empty; mutable start {mutable_start}, closed frame {closed_frame}, available {available}"
                    ),
                ));
            }
            LpOutcome::Unbounded => {
                return Err(EngineError::new(
                    "LIMITER_SIMPLEX_UNBOUNDED",
                    "the bounded linked-gain polytope was unexpectedly unbounded",
                ));
            }
            LpOutcome::PivotLimit => {
                return Err(EngineError::new(
                    "LIMITER_SIMPLEX_PIVOT_LIMIT",
                    "the bounded linked-gain simplex exceeded its pivot cap",
                ));
            }
        };
        for offset in 0..gain_count {
            gains[mutable_start + offset] = (gains[mutable_start + offset] + solution[offset]
                - solution[gain_count + offset])
                .clamp(0.0, 1.0);
        }
        for channel in 0..2 {
            for (offset, gain) in gains[mutable_start..available].iter().enumerate() {
                let frame = mutable_start + offset;
                output.data[channel][frame] = (f64::from(base.data[channel][frame]) * gain) as f32;
            }
        }
        let measured = (first..=closed_frame)
            .map(|frame| {
                frame_peak_4x(&output.data[0][..available], frame)
                    .max(frame_peak_4x(&output.data[1][..available], frame))
            })
            .fold(0.0_f64, f64::max);
        if measured > ceiling {
            settle_projection_window(
                base,
                output,
                gains,
                ceiling,
                mutable_start,
                closed_frame,
                available,
            )?;
        }
        Ok(pivots)
    }

    fn simplex_candidate(
        source: &DecodedAudio,
        limiter: &EffectIr,
        partitions: &[usize],
    ) -> Result<(DecodedAudio, usize)> {
        let config = config(limiter, source.sample_rate)?;
        let mut base = source.clone();
        process_envelope(&mut base, &config)?;
        for channel in &mut base.data {
            let frames = channel.len();
            channel.copy_within(
                ..frames.saturating_sub(PROJECTION_HORIZON),
                PROJECTION_HORIZON,
            );
            channel[..PROJECTION_HORIZON.min(frames)].fill(0.0);
        }
        let mut output = base.clone();
        let mut gains = vec![1.0_f64; output.frames()];
        let mut frontier = 0_usize;
        let mut partition = 0_usize;
        let mut max_pivots = 0_usize;
        while frontier < output.frames() {
            let next = (frontier + partitions[partition % partitions.len()]).min(output.frames());
            while frontier < next {
                if frontier >= TRUE_PEAK_HALF_TAPS {
                    max_pivots = max_pivots.max(settle_simplex_window(
                        &base,
                        &mut output,
                        &mut gains,
                        config.ceiling_linear,
                        frontier.saturating_sub(PROJECTION_HORIZON),
                        frontier - TRUE_PEAK_HALF_TAPS,
                        frontier + 1,
                    )?);
                }
                frontier += 1;
            }
            partition += 1;
        }
        let total_frames = output.frames();
        let mutable_start = total_frames.saturating_sub(PROJECTION_HORIZON);
        for closed in total_frames.saturating_sub(TRUE_PEAK_HALF_TAPS)..total_frames {
            max_pivots = max_pivots.max(settle_simplex_window(
                &base,
                &mut output,
                &mut gains,
                config.ceiling_linear,
                mutable_start,
                closed,
                total_frames,
            )?);
        }
        Ok((output, max_pivots))
    }

    fn projection_candidate(
        source: &DecodedAudio,
        limiter: &EffectIr,
        partitions: &[usize],
    ) -> Result<(DecodedAudio, usize)> {
        let config = config(limiter, source.sample_rate)?;
        let mut base = source.clone();
        process_envelope(&mut base, &config)?;
        for channel in &mut base.data {
            let frames = channel.len();
            channel.copy_within(
                ..frames.saturating_sub(PROJECTION_HORIZON),
                PROJECTION_HORIZON,
            );
            channel[..PROJECTION_HORIZON.min(frames)].fill(0.0);
        }
        let mut output = base.clone();
        let mut gains = vec![1.0_f64; output.frames()];
        let mut frontier = 0_usize;
        let mut partition = 0_usize;
        let mut max_passes = 0_usize;
        while frontier < output.frames() {
            let next = (frontier + partitions[partition % partitions.len()]).min(output.frames());
            while frontier < next {
                if frontier >= TRUE_PEAK_HALF_TAPS {
                    let closed = frontier - TRUE_PEAK_HALF_TAPS;
                    let mutable_start = frontier.saturating_sub(PROJECTION_HORIZON);
                    max_passes = max_passes.max(settle_projection_window(
                        &base,
                        &mut output,
                        &mut gains,
                        config.ceiling_linear,
                        mutable_start,
                        closed,
                        frontier + 1,
                    )?);
                }
                frontier += 1;
            }
            partition += 1;
        }
        let total_frames = output.frames();
        for closed in total_frames.saturating_sub(TRUE_PEAK_HALF_TAPS)..total_frames {
            let mutable_start = total_frames.saturating_sub(PROJECTION_HORIZON);
            max_passes = max_passes.max(settle_projection_window(
                &base,
                &mut output,
                &mut gains,
                config.ceiling_linear,
                mutable_start,
                closed,
                total_frames,
            )?);
        }
        Ok((output, max_passes))
    }

    struct TestWindow {
        start: usize,
        channels: [VecDeque<f32>; 2],
        max_frames: usize,
    }

    impl TestWindow {
        fn new() -> Self {
            Self {
                start: 0,
                channels: [VecDeque::new(), VecDeque::new()],
                max_frames: 0,
            }
        }

        fn end(&self) -> usize {
            self.start + self.channels[0].len()
        }

        fn push(&mut self, left: f32, right: f32) {
            self.channels[0].push_back(left);
            self.channels[1].push_back(right);
            self.max_frames = self.max_frames.max(self.channels[0].len());
        }

        fn get(&self, channel: usize, frame: usize) -> f32 {
            self.channels[channel][frame - self.start]
        }

        fn set(&mut self, channel: usize, frame: usize, sample: f32) {
            self.channels[channel][frame - self.start] = sample;
        }

        fn discard_before(&mut self, frame: usize) {
            let count = frame.saturating_sub(self.start).min(self.channels[0].len());
            for channel in &mut self.channels {
                channel.drain(..count);
            }
            self.start += count;
        }
    }

    struct GainWindow {
        start: usize,
        values: VecDeque<f64>,
        max_frames: usize,
    }

    impl GainWindow {
        fn new() -> Self {
            Self {
                start: 0,
                values: VecDeque::new(),
                max_frames: 0,
            }
        }

        fn push(&mut self, gain: f64) {
            self.values.push_back(gain);
            self.max_frames = self.max_frames.max(self.values.len());
        }

        fn get(&self, frame: usize) -> f64 {
            self.values[frame - self.start]
        }

        fn set(&mut self, frame: usize, gain: f64) {
            self.values[frame - self.start] = gain;
        }

        fn discard_before(&mut self, frame: usize) {
            let count = frame.saturating_sub(self.start).min(self.values.len());
            self.values.drain(..count);
            self.start += count;
        }
    }

    fn settle_projection_ring(
        base: &TestWindow,
        output: &mut TestWindow,
        gains: &mut GainWindow,
        ceiling: f64,
        mutable_start: usize,
        closed_frame: usize,
        available: usize,
    ) -> Result<usize> {
        let measured = window_frame_peak(output, 0, closed_frame, available)
            .max(window_frame_peak(output, 1, closed_frame, available));
        if measured <= ceiling {
            return Ok(0);
        }
        let first = mutable_start.saturating_sub(TRUE_PEAK_HALF_TAPS);
        let variables = available - mutable_start;
        let mut constraints = Vec::new();
        for frame in first..=closed_frame {
            for phase in 0..4 {
                let weights = interpolation_weights(available, frame, phase);
                for channel in 0..2 {
                    let mut constraint = ProjectionConstraint {
                        fixed: 0.0,
                        coefficients: vec![0.0; variables],
                    };
                    for (sample, weight) in &weights {
                        if *sample < mutable_start {
                            constraint.fixed += weight * f64::from(output.get(channel, *sample));
                        } else {
                            constraint.coefficients[*sample - mutable_start] =
                                weight * f64::from(base.get(channel, *sample));
                        }
                    }
                    constraints.push(constraint);
                }
            }
        }

        let target = ceiling * 0.999_99;
        for pass in 0..PROJECTION_PASS_CAP {
            let mut worst = 0.0_f64;
            for constraint in &constraints {
                let value = constraint.fixed
                    + constraint
                        .coefficients
                        .iter()
                        .enumerate()
                        .map(|(offset, coefficient)| {
                            coefficient * gains.get(mutable_start + offset)
                        })
                        .sum::<f64>();
                let violation = value.abs() - target;
                if violation <= 0.0 {
                    continue;
                }
                let norm = constraint
                    .coefficients
                    .iter()
                    .map(|coefficient| coefficient * coefficient)
                    .sum::<f64>();
                if norm <= f64::EPSILON {
                    if value.abs() <= ceiling {
                        continue;
                    }
                    return Err(EngineError::new(
                        "LIMITER_PROJECTION_INFEASIBLE",
                        "a retained-ring committed contribution exceeds the true-peak ceiling",
                    ));
                }
                worst = worst.max(violation);
                let direction = value.signum() * violation / norm;
                for (offset, coefficient) in constraint.coefficients.iter().enumerate() {
                    let frame = mutable_start + offset;
                    gains.set(
                        frame,
                        (gains.get(frame) - direction * coefficient).clamp(0.0, 1.0),
                    );
                }
            }
            for channel in 0..2 {
                for frame in mutable_start..available {
                    output.set(
                        channel,
                        frame,
                        (f64::from(base.get(channel, frame)) * gains.get(frame)) as f32,
                    );
                }
            }
            if worst <= ceiling * 1.0e-10 {
                let measured = (first..=closed_frame)
                    .map(|frame| {
                        window_frame_peak(output, 0, frame, available)
                            .max(window_frame_peak(output, 1, frame, available))
                    })
                    .fold(0.0_f64, f64::max);
                if measured <= ceiling {
                    return Ok(pass + 1);
                }
            }
        }
        Err(EngineError::new(
            "LIMITER_PROJECTION_DID_NOT_CONVERGE",
            "retained-ring gain projection exceeded its pass cap",
        ))
    }

    fn settle_simplex_ring(
        base: &TestWindow,
        output: &mut TestWindow,
        gains: &mut GainWindow,
        ceiling: f64,
        mutable_start: usize,
        closed_frame: usize,
        available: usize,
    ) -> Result<usize> {
        let measured = window_frame_peak(output, 0, closed_frame, available)
            .max(window_frame_peak(output, 1, closed_frame, available));
        if measured <= ceiling {
            return Ok(0);
        }
        let first = mutable_start.saturating_sub(TRUE_PEAK_HALF_TAPS);
        let gain_count = available - mutable_start;
        let variables = gain_count * 2;
        let guarded_target = ceiling * 0.999_999_9;
        let mut matrix = Vec::new();
        let mut bounds = Vec::new();
        for frame in first..=closed_frame {
            for phase in 0..4 {
                let weights = interpolation_weights(available, frame, phase);
                for channel in 0..2 {
                    let mut fixed = 0.0_f64;
                    let mut coefficients = vec![0.0_f64; gain_count];
                    for (sample, weight) in &weights {
                        if *sample < mutable_start {
                            fixed += weight * f64::from(output.get(channel, *sample));
                        } else {
                            coefficients[*sample - mutable_start] =
                                weight * f64::from(base.get(channel, *sample));
                        }
                    }
                    let current = coefficients
                        .iter()
                        .enumerate()
                        .map(|(offset, coefficient)| {
                            coefficient * gains.get(mutable_start + offset)
                        })
                        .sum::<f64>();
                    let current_value = fixed + current;
                    let mut positive = vec![0.0_f64; variables];
                    let mut negative = vec![0.0_f64; variables];
                    for (offset, coefficient) in coefficients.iter().enumerate() {
                        positive[offset] = *coefficient;
                        positive[gain_count + offset] = -*coefficient;
                        negative[offset] = -*coefficient;
                        negative[gain_count + offset] = *coefficient;
                    }
                    matrix.push(positive);
                    bounds.push(
                        if current_value > ceiling {
                            guarded_target
                        } else {
                            ceiling
                        } - current_value,
                    );
                    matrix.push(negative);
                    bounds.push(
                        if current_value < -ceiling {
                            guarded_target
                        } else {
                            ceiling
                        } + current_value,
                    );
                }
            }
        }
        for offset in 0..gain_count {
            let current = gains.get(mutable_start + offset);
            let mut upper = vec![0.0_f64; variables];
            upper[offset] = 1.0;
            upper[gain_count + offset] = -1.0;
            matrix.push(upper);
            bounds.push(1.0 - current);

            let mut lower = vec![0.0_f64; variables];
            lower[offset] = -1.0;
            lower[gain_count + offset] = 1.0;
            matrix.push(lower);
            bounds.push(current);
        }
        let objective = vec![-1.0_f64; variables];
        let (solution, pivots) = match LpTableau::new(&matrix, &bounds, &objective).solve() {
            LpOutcome::Optimal(solution, pivots) => (solution, pivots),
            LpOutcome::Infeasible => {
                return Err(EngineError::new(
                    "LIMITER_SIMPLEX_INFEASIBLE",
                    "the retained linked-gain polytope is empty",
                ));
            }
            LpOutcome::Unbounded => {
                return Err(EngineError::new(
                    "LIMITER_SIMPLEX_UNBOUNDED",
                    "the retained linked-gain polytope was unexpectedly unbounded",
                ));
            }
            LpOutcome::PivotLimit => {
                return Err(EngineError::new(
                    "LIMITER_SIMPLEX_PIVOT_LIMIT",
                    "the retained linked-gain simplex exceeded its pivot cap",
                ));
            }
        };
        for offset in 0..gain_count {
            let frame = mutable_start + offset;
            gains.set(
                frame,
                (gains.get(frame) + solution[offset] - solution[gain_count + offset])
                    .clamp(0.0, 1.0),
            );
        }
        for channel in 0..2 {
            for frame in mutable_start..available {
                output.set(
                    channel,
                    frame,
                    (f64::from(base.get(channel, frame)) * gains.get(frame)) as f32,
                );
            }
        }
        let measured = (first..=closed_frame)
            .map(|frame| {
                window_frame_peak(output, 0, frame, available)
                    .max(window_frame_peak(output, 1, frame, available))
            })
            .fold(0.0_f64, f64::max);
        if measured > ceiling {
            settle_projection_ring(
                base,
                output,
                gains,
                ceiling,
                mutable_start,
                closed_frame,
                available,
            )?;
        }
        Ok(pivots)
    }

    #[derive(Clone, Copy)]
    enum RingCorrection {
        Projection,
        Simplex,
    }

    struct ProjectionRing {
        config: Config,
        correction: RingCorrection,
        total_frames: usize,
        raw: TestWindow,
        base: TestWindow,
        output: TestWindow,
        gains: GainWindow,
        input_cursor: usize,
        candidate_cursor: usize,
        emit_cursor: usize,
        envelope_gain: f64,
        max_correction_steps: usize,
    }

    impl ProjectionRing {
        fn new(
            effect: &EffectIr,
            sample_rate: u32,
            total_frames: usize,
            correction: RingCorrection,
        ) -> Result<Self> {
            let mut state = Self {
                config: config(effect, sample_rate)?,
                correction,
                total_frames,
                raw: TestWindow::new(),
                base: TestWindow::new(),
                output: TestWindow::new(),
                gains: GainWindow::new(),
                input_cursor: 0,
                candidate_cursor: 0,
                emit_cursor: 0,
                envelope_gain: 1.0,
                max_correction_steps: 0,
            };
            for _ in 0..PROJECTION_HORIZON.min(total_frames) {
                state.append_candidate(0.0, 0.0)?;
            }
            Ok(state)
        }

        fn append_candidate(&mut self, left: f32, right: f32) -> Result<()> {
            assert_eq!(self.base.end(), self.candidate_cursor);
            assert_eq!(self.output.end(), self.candidate_cursor);
            self.base.push(left, right);
            self.output.push(left, right);
            self.gains.push(1.0);
            let frontier = self.candidate_cursor;
            self.candidate_cursor += 1;
            if frontier >= TRUE_PEAK_HALF_TAPS {
                let correction_steps = match self.correction {
                    RingCorrection::Projection => settle_projection_ring(
                        &self.base,
                        &mut self.output,
                        &mut self.gains,
                        self.config.ceiling_linear,
                        frontier.saturating_sub(PROJECTION_HORIZON),
                        frontier - TRUE_PEAK_HALF_TAPS,
                        frontier + 1,
                    )?,
                    RingCorrection::Simplex => settle_simplex_ring(
                        &self.base,
                        &mut self.output,
                        &mut self.gains,
                        self.config.ceiling_linear,
                        frontier.saturating_sub(PROJECTION_HORIZON),
                        frontier - TRUE_PEAK_HALF_TAPS,
                        frontier + 1,
                    )?,
                };
                self.max_correction_steps = self.max_correction_steps.max(correction_steps);
            }
            Ok(())
        }

        fn drain_fixed(&mut self, emitted: &mut [Vec<f32>; 2]) {
            let fixed_end = self.candidate_cursor.saturating_sub(PROJECTION_HORIZON);
            while self.emit_cursor < fixed_end {
                emitted[0].push(self.output.get(0, self.emit_cursor));
                emitted[1].push(self.output.get(1, self.emit_cursor));
                self.emit_cursor += 1;
            }
            let retain = self.emit_cursor.saturating_sub(TRUE_PEAK_HALF_TAPS * 2);
            self.base.discard_before(retain);
            self.output.discard_before(retain);
            self.gains.discard_before(retain);
        }

        fn push(&mut self, left: f32, right: f32, emitted: &mut [Vec<f32>; 2]) -> Result<()> {
            assert!(self.input_cursor < self.total_frames);
            self.raw.push(left, right);
            let frame = self.input_cursor;
            let detected = frame
                .checked_sub(TRUE_PEAK_HALF_TAPS)
                .map(|detector_frame| {
                    window_frame_peak(&self.raw, 0, detector_frame, frame + 1)
                        .max(window_frame_peak(&self.raw, 1, detector_frame, frame + 1))
                })
                .unwrap_or(0.0);
            let desired = if detected > self.config.ceiling_linear && detected > 0.0 {
                self.config.ceiling_linear / detected
            } else {
                1.0
            };
            self.envelope_gain = if desired < self.envelope_gain {
                desired
            } else {
                self.config.release_coefficient * self.envelope_gain
                    + (1.0 - self.config.release_coefficient) * desired
            }
            .clamp(0.0, 1.0);
            let program = frame
                .checked_sub(self.config.latency_frames)
                .map(|program_frame| {
                    (
                        self.raw.get(0, program_frame),
                        self.raw.get(1, program_frame),
                    )
                })
                .unwrap_or((0.0, 0.0));
            if frame + PROJECTION_HORIZON < self.total_frames {
                self.append_candidate(
                    (f64::from(program.0) * self.envelope_gain) as f32,
                    (f64::from(program.1) * self.envelope_gain) as f32,
                )?;
                self.drain_fixed(emitted);
            }
            self.input_cursor += 1;
            let next = self.input_cursor;
            let detector_need = next.saturating_sub(TRUE_PEAK_HALF_TAPS * 2 - 1);
            let program_need = next.saturating_sub(self.config.latency_frames);
            self.raw.discard_before(detector_need.min(program_need));
            Ok(())
        }

        fn finish(mut self, emitted: &mut [Vec<f32>; 2]) -> Result<(usize, usize, usize, usize)> {
            assert_eq!(self.input_cursor, self.total_frames);
            assert_eq!(self.candidate_cursor, self.total_frames);
            let mutable_start = self.total_frames.saturating_sub(PROJECTION_HORIZON);
            for closed in self.total_frames.saturating_sub(TRUE_PEAK_HALF_TAPS)..self.total_frames {
                let correction_steps = match self.correction {
                    RingCorrection::Projection => settle_projection_ring(
                        &self.base,
                        &mut self.output,
                        &mut self.gains,
                        self.config.ceiling_linear,
                        mutable_start,
                        closed,
                        self.total_frames,
                    )?,
                    RingCorrection::Simplex => settle_simplex_ring(
                        &self.base,
                        &mut self.output,
                        &mut self.gains,
                        self.config.ceiling_linear,
                        mutable_start,
                        closed,
                        self.total_frames,
                    )?,
                };
                self.max_correction_steps = self.max_correction_steps.max(correction_steps);
            }
            while self.emit_cursor < self.total_frames {
                emitted[0].push(self.output.get(0, self.emit_cursor));
                emitted[1].push(self.output.get(1, self.emit_cursor));
                self.emit_cursor += 1;
            }
            Ok((
                self.raw.max_frames,
                self.output.max_frames,
                self.gains.max_frames,
                self.max_correction_steps,
            ))
        }
    }

    fn projection_ring_candidate(
        source: &DecodedAudio,
        limiter: &EffectIr,
        partitions: &[usize],
    ) -> Result<(DecodedAudio, usize, usize, usize, usize)> {
        correction_ring_candidate(source, limiter, partitions, RingCorrection::Projection)
    }

    fn simplex_ring_candidate(
        source: &DecodedAudio,
        limiter: &EffectIr,
        partitions: &[usize],
    ) -> Result<(DecodedAudio, usize, usize, usize, usize)> {
        correction_ring_candidate(source, limiter, partitions, RingCorrection::Simplex)
    }

    fn correction_ring_candidate(
        source: &DecodedAudio,
        limiter: &EffectIr,
        partitions: &[usize],
        correction: RingCorrection,
    ) -> Result<(DecodedAudio, usize, usize, usize, usize)> {
        let mut state =
            ProjectionRing::new(limiter, source.sample_rate, source.frames(), correction)?;
        let mut emitted = [
            Vec::with_capacity(source.frames()),
            Vec::with_capacity(source.frames()),
        ];
        let mut cursor = 0_usize;
        let mut partition = 0_usize;
        while cursor < source.frames() {
            let end = (cursor + partitions[partition % partitions.len()]).min(source.frames());
            while cursor < end {
                state.push(source.data[0][cursor], source.data[1][cursor], &mut emitted)?;
                cursor += 1;
            }
            partition += 1;
        }
        let (raw_frames, output_frames, gain_frames, max_passes) = state.finish(&mut emitted)?;
        Ok((
            DecodedAudio {
                channels: 2,
                sample_rate: source.sample_rate,
                data: emitted.into(),
            },
            raw_frames,
            output_frames,
            gain_frames,
            max_passes,
        ))
    }

    fn window_frame_peak(
        window: &TestWindow,
        channel: usize,
        frame: usize,
        available: usize,
    ) -> f64 {
        let mut peak = 0.0_f64;
        for phase in 0..4 {
            let position = frame as f64 + phase as f64 / 4.0;
            let center = position.floor() as isize;
            let mut value = 0.0_f64;
            let mut weight_sum = 0.0_f64;
            for sample_index in center - 11..=center + 12 {
                if sample_index < 0 || sample_index >= available as isize {
                    continue;
                }
                let index = sample_index as usize;
                assert!(index >= window.start && index < window.end());
                let distance = position - sample_index as f64;
                let normalized = distance / 12.0;
                if normalized.abs() >= 1.0 {
                    continue;
                }
                let sinc = if distance.abs() < f64::EPSILON {
                    1.0
                } else {
                    (std::f64::consts::PI * distance).sin() / (std::f64::consts::PI * distance)
                };
                let weight = sinc
                    * (0.42
                        + 0.5 * (std::f64::consts::PI * normalized).cos()
                        + 0.08 * (2.0 * std::f64::consts::PI * normalized).cos());
                value += f64::from(window.get(channel, index)) * weight;
                weight_sum += weight;
            }
            if weight_sum.abs() > f64::EPSILON {
                peak = peak.max((value / weight_sum).abs());
            }
        }
        peak
    }

    fn settle_ring(
        window: &mut TestWindow,
        ceiling: f64,
        committed: usize,
        closed_frame: usize,
        available: usize,
    ) -> Result<()> {
        let first = closed_frame.saturating_sub(CANDIDATE_HORIZON - 1);
        for _ in 0..CANDIDATE_PASS_CAP {
            let mut worst = (0.0_f64, first);
            for frame in first..=closed_frame {
                let peak = window_frame_peak(window, 0, frame, available)
                    .max(window_frame_peak(window, 1, frame, available));
                if peak > worst.0 {
                    worst = (peak, frame);
                }
            }
            if worst.0 <= ceiling || worst.0 == 0.0 {
                return Ok(());
            }
            let start = committed;
            let end = available;
            if start >= end {
                return Err(EngineError::new(
                    "LIMITER_CANDIDATE_DID_NOT_CONVERGE",
                    "ring correction requires an already committed sample",
                ));
            }
            let correction = (ceiling / worst.0 * 0.999_999).clamp(0.0, 1.0);
            for channel in 0..2 {
                for frame in start..end {
                    let sample = window.get(channel, frame);
                    window.set(channel, frame, (f64::from(sample) * correction) as f32);
                }
            }
        }
        Err(EngineError::new(
            "LIMITER_CANDIDATE_DID_NOT_CONVERGE",
            "ring correction exceeded its pass cap",
        ))
    }

    struct CandidateRing {
        config: Config,
        total_frames: usize,
        raw: TestWindow,
        output: TestWindow,
        input_cursor: usize,
        candidate_cursor: usize,
        emit_cursor: usize,
        gain: f64,
    }

    impl CandidateRing {
        fn new(effect: &EffectIr, sample_rate: u32, total_frames: usize) -> Result<Self> {
            let mut state = Self {
                config: config(effect, sample_rate)?,
                total_frames,
                raw: TestWindow::new(),
                output: TestWindow::new(),
                input_cursor: 0,
                candidate_cursor: 0,
                emit_cursor: 0,
                gain: 1.0,
            };
            for _ in 0..CANDIDATE_HORIZON.min(total_frames) {
                state.append_candidate(0.0, 0.0)?;
            }
            Ok(state)
        }

        fn append_candidate(&mut self, left: f32, right: f32) -> Result<()> {
            assert_eq!(self.output.end(), self.candidate_cursor);
            self.output.push(left, right);
            let frontier = self.candidate_cursor;
            self.candidate_cursor += 1;
            if frontier >= TRUE_PEAK_HALF_TAPS {
                let closed = frontier - TRUE_PEAK_HALF_TAPS;
                let committed = frontier.saturating_sub(CANDIDATE_HORIZON);
                settle_ring(
                    &mut self.output,
                    self.config.ceiling_linear,
                    committed,
                    closed,
                    frontier + 1,
                )?;
            }
            Ok(())
        }

        fn drain_through(&mut self, inclusive: usize, emitted: &mut [Vec<f32>; 2]) {
            while self.emit_cursor <= inclusive && self.emit_cursor < self.candidate_cursor {
                emitted[0].push(self.output.get(0, self.emit_cursor));
                emitted[1].push(self.output.get(1, self.emit_cursor));
                self.emit_cursor += 1;
            }
            self.output
                .discard_before(self.emit_cursor.saturating_sub(CANDIDATE_HORIZON));
        }

        fn push(&mut self, left: f32, right: f32, emitted: &mut [Vec<f32>; 2]) -> Result<()> {
            assert!(self.input_cursor < self.total_frames);
            self.raw.push(left, right);
            let frame = self.input_cursor;
            let detected = frame
                .checked_sub(TRUE_PEAK_HALF_TAPS)
                .map(|detector_frame| {
                    window_frame_peak(&self.raw, 0, detector_frame, frame + 1)
                        .max(window_frame_peak(&self.raw, 1, detector_frame, frame + 1))
                })
                .unwrap_or(0.0);
            let desired = if detected > self.config.ceiling_linear && detected > 0.0 {
                self.config.ceiling_linear / detected
            } else {
                1.0
            };
            self.gain = if desired < self.gain {
                desired
            } else {
                self.config.release_coefficient * self.gain
                    + (1.0 - self.config.release_coefficient) * desired
            }
            .clamp(0.0, 1.0);
            let program = frame
                .checked_sub(self.config.latency_frames)
                .map(|program_frame| {
                    (
                        self.raw.get(0, program_frame),
                        self.raw.get(1, program_frame),
                    )
                })
                .unwrap_or((0.0, 0.0));
            if frame + CANDIDATE_HORIZON < self.total_frames {
                self.append_candidate(
                    (f64::from(program.0) * self.gain) as f32,
                    (f64::from(program.1) * self.gain) as f32,
                )?;
                let safe = self.candidate_cursor.saturating_sub(CANDIDATE_HORIZON + 1);
                self.drain_through(safe, emitted);
            }
            self.input_cursor += 1;
            let next = self.input_cursor;
            let detector_need = next.saturating_sub(TRUE_PEAK_HALF_TAPS * 2 - 1);
            let program_need = next.saturating_sub(self.config.latency_frames);
            self.raw.discard_before(detector_need.min(program_need));
            Ok(())
        }

        fn finish(mut self, emitted: &mut [Vec<f32>; 2]) -> Result<(usize, usize)> {
            assert_eq!(self.input_cursor, self.total_frames);
            assert_eq!(self.candidate_cursor, self.total_frames);
            let first_tail = self.total_frames.saturating_sub(TRUE_PEAK_HALF_TAPS);
            for closed in first_tail..self.total_frames {
                let committed = closed.saturating_sub(TRUE_PEAK_HALF_TAPS);
                settle_ring(
                    &mut self.output,
                    self.config.ceiling_linear,
                    committed,
                    closed,
                    self.total_frames,
                )?;
                self.drain_through(committed, emitted);
            }
            self.drain_through(self.total_frames.saturating_sub(1), emitted);
            Ok((self.raw.max_frames, self.output.max_frames))
        }
    }

    fn ring_candidate(
        source: &DecodedAudio,
        limiter: &EffectIr,
        partitions: &[usize],
    ) -> Result<(DecodedAudio, usize, usize)> {
        let mut state = CandidateRing::new(limiter, source.sample_rate, source.frames())?;
        let mut emitted = [
            Vec::with_capacity(source.frames()),
            Vec::with_capacity(source.frames()),
        ];
        let mut cursor = 0_usize;
        let mut partition = 0_usize;
        while cursor < source.frames() {
            let end = (cursor + partitions[partition % partitions.len()]).min(source.frames());
            while cursor < end {
                state.push(source.data[0][cursor], source.data[1][cursor], &mut emitted)?;
                cursor += 1;
            }
            partition += 1;
        }
        let (raw_frames, output_frames) = state.finish(&mut emitted)?;
        Ok((
            DecodedAudio {
                channels: 2,
                sample_rate: source.sample_rate,
                data: emitted.into(),
            },
            raw_frames,
            output_frames,
        ))
    }

    #[test]
    fn latency_includes_the_fixed_interpolator_horizon_and_half_even_lookahead() {
        assert_eq!(
            latency_frames(&effect(-1.0, 50.0, 1.0), 48_000).unwrap(),
            60
        );
        assert_eq!(
            latency_frames(&effect(-1.0, 50.0, 0.03125), 48_000).unwrap(),
            14
        );
    }

    #[test]
    fn below_ceiling_audio_is_an_exact_delayed_identity() {
        let source = (0..256)
            .map(|frame| (frame as f32 * 0.07).sin() * 0.25)
            .collect::<Vec<_>>();
        let mut audio = stereo(
            source.clone(),
            source.iter().map(|sample| sample * 0.5).collect(),
        );
        let limiter = effect(-6.0, 50.0, 0.0);
        process(&mut audio, &limiter).unwrap();
        assert_eq!(
            &audio.data[0][..TRUE_PEAK_HALF_TAPS],
            vec![0.0; TRUE_PEAK_HALF_TAPS]
        );
        assert_eq!(
            &audio.data[0][TRUE_PEAK_HALF_TAPS..],
            &source[..source.len() - TRUE_PEAK_HALF_TAPS]
        );
    }

    #[test]
    fn retained_audition_envelope_matches_full_vector_for_every_partition_and_rate() {
        for sample_rate in [44_100_u32, 48_000, 96_000] {
            let limiter = effect(-1.0, 40.0, 0.03125);
            let frames = 640_usize;
            let left = (0..frames)
                .map(|frame| {
                    let burst = if (97..173).contains(&frame) {
                        if frame % 2 == 0 { 1.2 } else { -1.2 }
                    } else {
                        0.24
                    };
                    burst + (frame as f32 * 0.037).sin() * 0.13
                })
                .collect::<Vec<_>>();
            let right = left
                .iter()
                .enumerate()
                .map(|(frame, sample)| sample * if frame % 7 == 0 { -0.41 } else { 0.73 })
                .collect::<Vec<_>>();
            let latency = latency_frames(&limiter, sample_rate).unwrap();
            let total = frames + latency;
            let mut oracle = DecodedAudio {
                channels: 2,
                sample_rate,
                data: vec![
                    left.iter()
                        .copied()
                        .chain(std::iter::repeat_n(0.0, latency))
                        .collect(),
                    right
                        .iter()
                        .copied()
                        .chain(std::iter::repeat_n(0.0, latency))
                        .collect(),
                ],
            };
            process_audition(&mut oracle, &limiter).unwrap();
            let expected = [
                oracle.data[0][latency..latency + frames].to_vec(),
                oracle.data[1][latency..latency + frames].to_vec(),
            ];

            for partition in 1..=512_usize {
                let mut state = LimiterEnvelopeState::new(&limiter, sample_rate).unwrap();
                let mut actual = [Vec::with_capacity(frames), Vec::with_capacity(frames)];
                let mut cursor = 0_usize;
                while cursor < total {
                    let end = (cursor + partition).min(total);
                    let mut input = DecodedAudio {
                        channels: 2,
                        sample_rate,
                        data: vec![
                            Vec::with_capacity(end - cursor),
                            Vec::with_capacity(end - cursor),
                        ],
                    };
                    for frame in cursor..end {
                        input.data[0].push(left.get(frame).copied().unwrap_or(0.0));
                        input.data[1].push(right.get(frame).copied().unwrap_or(0.0));
                    }
                    let output = state.process(&input).unwrap();
                    for (offset, frame) in (cursor..end).enumerate() {
                        if (latency..latency + frames).contains(&frame) {
                            actual[0].push(output.data[0][offset]);
                            actual[1].push(output.data[1][offset]);
                        }
                    }
                    cursor = end;
                }
                assert_eq!(actual, expected, "{sample_rate} Hz partition {partition}");
                assert!(
                    state.max_retained_frames() <= (latency + 1).max(TRUE_PEAK_HALF_TAPS * 2),
                    "{sample_rate} Hz partition {partition} retained {} frames",
                    state.max_retained_frames()
                );
                assert!(state.retained_frames() <= (latency + 1).max(TRUE_PEAK_HALF_TAPS * 2));
            }
        }
    }

    #[test]
    fn fast_and_exact_mastering_differences_are_measured_not_hidden() {
        fn rendered(mut source: DecodedAudio, limiter: &EffectIr, exact: bool) -> DecodedAudio {
            let latency = latency_frames(limiter, source.sample_rate).unwrap();
            let frames = source.frames();
            source.data[0].resize(frames + latency, 0.0);
            source.data[1].resize(frames + latency, 0.0);
            if exact {
                process(&mut source, limiter).unwrap();
            } else {
                process_audition(&mut source, limiter).unwrap();
            }
            source.data[0] = source.data[0][latency..].to_vec();
            source.data[1] = source.data[1][latency..].to_vec();
            source
        }

        let sample_rate = 48_000_u32;
        let frames = sample_rate as usize * 4;
        let musical_left = (0..frames)
            .map(|frame| {
                let time = frame as f32 / sample_rate as f32;
                let body = (time * 440.0 * std::f32::consts::TAU).sin() * 0.62
                    + (time * 659.255 * std::f32::consts::TAU).sin() * 0.31;
                let transient = if frame % 12_000 < 48 {
                    if frame % 2 == 0 { 0.75 } else { -0.75 }
                } else {
                    0.0
                };
                body + transient
            })
            .collect::<Vec<_>>();
        let adversarial_left = (0..frames)
            .map(|frame| {
                if frame % 4_800 < 192 {
                    if frame % 2 == 0 { 1.1 } else { -1.1 }
                } else {
                    0.22
                }
            })
            .collect::<Vec<_>>();
        let limiter = effect(-6.0, 80.0, 0.0);
        let ceiling = 10.0_f32.powf(-6.0 / 20.0);

        for (name, left) in [("musical", musical_left), ("adversarial", adversarial_left)] {
            let source = DecodedAudio {
                channels: 2,
                sample_rate,
                data: vec![
                    left.clone(),
                    left.iter().map(|sample| sample * 0.61).collect(),
                ],
            };
            let fast = rendered(source.clone(), &limiter, false);
            let exact = rendered(source, &limiter, true);
            let fast_measurements = crate::analysis::measurements::measure(&fast, true);
            let exact_measurements = crate::analysis::measurements::measure(&exact, true);
            let fast_true_peak = fast_measurements
                .peak
                .true_peak
                .value
                .as_ref()
                .unwrap()
                .value;
            let exact_true_peak = exact_measurements
                .peak
                .true_peak
                .value
                .as_ref()
                .unwrap()
                .value;
            let fast_loudness = fast_measurements
                .loudness
                .as_ref()
                .and_then(|value| value.integrated.value.as_ref())
                .unwrap()
                .value;
            let exact_loudness = exact_measurements
                .loudness
                .as_ref()
                .and_then(|value| value.integrated.value.as_ref())
                .unwrap()
                .value;
            assert_ne!(
                fast.data, exact.data,
                "{name} Fast and Exact PCM must remain distinct"
            );
            assert!(true_peak_4x(&exact.data[0]) <= ceiling * 1.000_001);
            assert!(fast_true_peak > exact_true_peak);
            assert!(fast_loudness > exact_loudness);
            eprintln!(
                "DL4_MODE_METRICS case={name} fast_true_peak_dbtp={fast_true_peak:.6} exact_true_peak_dbtp={exact_true_peak:.6} fast_lufs={fast_loudness:.6} exact_lufs={exact_loudness:.6} fast_clips={} exact_clips={}",
                fast_measurements.clipping.samples, exact_measurements.clipping.samples,
            );
        }
    }

    #[test]
    fn adversarial_intersample_peaks_are_bounded_with_linked_gain_and_release() {
        let mut left = vec![0.2; 512];
        for (frame, sample) in left.iter_mut().enumerate().take(160).skip(96) {
            *sample = if frame % 2 == 0 { 1.0 } else { -1.0 };
        }
        for (frame, sample) in left.iter_mut().enumerate().take(320).skip(160) {
            *sample = if frame % 2 == 0 { 0.2 } else { -0.2 };
        }
        let right = left.iter().map(|sample| sample * 0.25).collect::<Vec<_>>();
        let mut audio = stereo(left, right);
        process(&mut audio, &effect(-3.0, 40.0, 2.0)).unwrap();
        let ceiling = 10.0_f32.powf(-3.0 / 20.0);
        assert!(true_peak_4x(&audio.data[0]) <= ceiling * 1.000_001);
        for frame in 0..audio.frames() {
            if audio.data[0][frame] != 0.0 {
                assert!((audio.data[1][frame] / audio.data[0][frame] - 0.25).abs() < 1.0e-6);
            }
        }
        let latency = latency_frames(&effect(-3.0, 40.0, 2.0), 48_000).unwrap();
        let anticipated_gain = audio.data[0][latency].abs() / 0.2;
        let transient_gain = audio.data[0][96 + latency].abs();
        let recovered_gain = audio.data[0][300 + latency].abs() / 0.2;
        assert!(
            anticipated_gain < 1.0,
            "authored lookahead must anticipate the transient"
        );
        assert!(
            recovered_gain > transient_gain,
            "release must recover toward unity after the transient"
        );
        assert!(recovered_gain <= 1.0, "the limiter must never add gain");
    }

    #[test]
    fn bounded_candidate_is_partition_invariant_and_ceiling_safe_at_every_rate() {
        let limiter = effect(-3.0, 40.0, 2.0);
        let ceiling = 10.0_f32.powf(-3.0 / 20.0);
        for sample_rate in [44_100, 48_000, 96_000] {
            let frames = sample_rate / 5;
            let left = (0..frames)
                .map(|frame| {
                    if (frames / 5..frames / 3).contains(&frame)
                        || (frames / 2..frames * 3 / 5).contains(&frame)
                    {
                        if frame % 2 == 0 { 1.0 } else { -1.0 }
                    } else {
                        (frame as f32 * 0.071).sin() * 0.2
                    }
                })
                .collect::<Vec<_>>();
            let source = DecodedAudio {
                channels: 2,
                sample_rate: sample_rate as u32,
                data: vec![
                    left.clone(),
                    left.iter().map(|sample| sample * 0.25).collect(),
                ],
            };
            let scalar = bounded_candidate(&source, &limiter, &[1]).unwrap();
            let partitioned = bounded_candidate(&source, &limiter, &[7, 31, 127, 512]).unwrap();
            assert_eq!(
                partitioned.data, scalar.data,
                "{sample_rate} Hz partitions differ"
            );
            let (ring, raw_frames, output_frames) =
                ring_candidate(&source, &limiter, &[7, 31, 127, 512]).unwrap();
            assert_eq!(
                ring.data, scalar.data,
                "{sample_rate} Hz retained ring differs from the whole-vector oracle"
            );
            let envelope_latency = config(&limiter, sample_rate as u32).unwrap().latency_frames;
            assert!(
                raw_frames <= (envelope_latency + 1).max(TRUE_PEAK_HALF_TAPS * 2),
                "raw ring retained {raw_frames} frames"
            );
            assert!(
                output_frames <= CANDIDATE_HORIZON * 2 + 1,
                "correction ring retained {output_frames} frames"
            );
            assert!(
                independent_true_peak(&scalar.data[0]) <= f64::from(ceiling) * 1.000_001,
                "{sample_rate} Hz candidate exceeds its ceiling"
            );
            for frame in 0..frames {
                if scalar.data[0][frame] != 0.0 {
                    assert!(
                        (scalar.data[1][frame] / scalar.data[0][frame] - 0.25).abs() < 1.0e-6,
                        "linked ratio changed at {sample_rate} Hz frame {frame}"
                    );
                }
            }
        }
    }

    #[test]
    fn bounded_candidate_keeps_below_ceiling_audio_as_one_exact_delayed_identity() {
        let limiter = effect(-3.0, 40.0, 2.0);
        let sample_rate = 48_000;
        let source_values = (0..4096)
            .map(|frame| (frame as f32 * 0.031).sin() * 0.15)
            .collect::<Vec<_>>();
        let source = DecodedAudio {
            channels: 2,
            sample_rate,
            data: vec![source_values.clone(), source_values.clone()],
        };
        let output = bounded_candidate(&source, &limiter, &[13, 257]).unwrap();
        let latency = config(&limiter, sample_rate).unwrap().latency_frames + CANDIDATE_HORIZON;
        assert_eq!(
            &output.data[0][latency..],
            &source_values[..source_values.len() - latency],
        );
        let (projected, projected_passes) =
            projection_candidate(&source, &limiter, &[13, 257]).unwrap();
        let projection_latency =
            config(&limiter, sample_rate).unwrap().latency_frames + PROJECTION_HORIZON;
        assert_eq!(
            &projected.data[0][projection_latency..],
            &source_values[..source_values.len() - projection_latency],
        );
        let (ring, raw_frames, output_frames, gain_frames, ring_passes) =
            projection_ring_candidate(&source, &limiter, &[1, 17, 512]).unwrap();
        assert_eq!(ring.data, projected.data);
        assert_eq!(ring_passes, projected_passes);
        let (simplex, simplex_pivots) =
            simplex_candidate(&source, &limiter, &[1, 17, 512]).unwrap();
        assert_eq!(simplex.data, projected.data);
        assert_eq!(simplex_pivots, 0);
        let (simplex_ring, simplex_raw, simplex_output, simplex_gains, simplex_ring_pivots) =
            simplex_ring_candidate(&source, &limiter, &[1, 17, 512]).unwrap();
        assert_eq!(simplex_ring.data, simplex.data);
        assert_eq!(simplex_ring_pivots, simplex_pivots);
        assert!(
            raw_frames
                <= (config(&limiter, sample_rate).unwrap().latency_frames + 1)
                    .max(TRUE_PEAK_HALF_TAPS * 2)
        );
        assert!(output_frames <= PROJECTION_HORIZON + TRUE_PEAK_HALF_TAPS * 2 + 1);
        assert!(gain_frames <= PROJECTION_HORIZON + TRUE_PEAK_HALF_TAPS * 2 + 1);
        assert_eq!(simplex_raw, raw_frames);
        assert_eq!(simplex_output, output_frames);
        assert_eq!(simplex_gains, gain_frames);
    }

    #[test]
    fn projection_candidate_preserves_linked_monotonic_release_and_never_adds_gain() {
        let mut left = vec![0.2_f32; 1024];
        for (frame, sample) in left.iter_mut().enumerate().take(192).skip(96) {
            *sample = if frame % 2 == 0 { 1.1 } else { -1.1 };
        }
        let source = DecodedAudio {
            channels: 2,
            sample_rate: 48_000,
            data: vec![
                left.clone(),
                left.iter().map(|sample| sample * 0.25).collect(),
            ],
        };
        let limiter = effect(-3.0, 40.0, 2.0);
        let (output, max_passes) = projection_candidate(&source, &limiter, &[1, 31, 512]).unwrap();
        assert!(max_passes < PROJECTION_PASS_CAP);
        let (simplex, max_pivots) = simplex_candidate(&source, &limiter, &[1, 31, 512]).unwrap();
        assert!(max_pivots < LP_PIVOT_CAP);
        let latency =
            config(&limiter, source.sample_rate).unwrap().latency_frames + PROJECTION_HORIZON;
        let mut prior_release_gain = 0.0_f32;
        for output_frame in latency..source.frames() {
            let program_frame = output_frame - latency;
            let input = source.data[0][program_frame];
            if input != 0.0 {
                let gain = (output.data[0][output_frame] / input).abs();
                assert!(gain <= 1.0, "candidate added gain at frame {output_frame}");
                assert!(
                    (output.data[1][output_frame] / output.data[0][output_frame] - 0.25).abs()
                        < 1.0e-6,
                    "candidate unlinked stereo at frame {output_frame}"
                );
                if program_frame >= 192 {
                    assert!(
                        gain + 1.0e-7 >= prior_release_gain,
                        "release fell from {prior_release_gain} to {gain} at frame {output_frame}"
                    );
                    prior_release_gain = gain;
                }
            }
        }
        let mut prior_release_gain = 0.0_f32;
        for output_frame in latency..source.frames() {
            let program_frame = output_frame - latency;
            let input = source.data[0][program_frame];
            if input != 0.0 {
                let gain = (simplex.data[0][output_frame] / input).abs();
                assert!(gain <= 1.0, "simplex added gain at frame {output_frame}");
                assert!(
                    (simplex.data[1][output_frame] / simplex.data[0][output_frame] - 0.25).abs()
                        < 1.0e-6,
                    "simplex unlinked stereo at frame {output_frame}"
                );
                if program_frame >= 192 {
                    assert!(
                        gain + 1.0e-7 >= prior_release_gain,
                        "simplex release fell from {prior_release_gain} to {gain} at frame {output_frame}"
                    );
                    prior_release_gain = gain;
                }
            }
        }
    }

    #[test]
    fn conservative_sample_bound_proves_ceiling_by_sacrificing_exact_unity() {
        let frames = 512;
        let source = DecodedAudio {
            channels: 2,
            sample_rate: 48_000,
            data: vec![vec![0.8; frames], vec![0.4; frames]],
        };
        let ceiling = 10.0_f64.powf(-1.0 / 20.0);
        assert!(independent_true_peak(&source.data[0]) < ceiling);
        let (output, interpolation_l1) = conservative_sample_bound_candidate(&source, ceiling);
        assert!(independent_true_peak(&output.data[0]) <= ceiling * 1.000_001);
        assert_ne!(output.data, source.data);
        assert!(output.data[0].iter().all(|sample| *sample < 0.8));
        eprintln!(
            "DL4_CONSERVATIVE_L1={interpolation_l1:.9} headroom_db={:.6}",
            20.0 * interpolation_l1.log10()
        );
    }

    #[test]
    fn finite_commitment_cannot_combine_exact_unity_with_attenuation_only() {
        let ceiling = 0.5_f32;
        let committed = 63_usize;
        for horizon in [1_usize, PROJECTION_HORIZON, 512] {
            let divergence = committed + 1 + horizon;
            let frames = divergence + 64;
            let safe = vec![ceiling; frames];
            let mut cutoff = safe.clone();
            cutoff[divergence..].fill(0.0);
            assert!(independent_true_peak(&safe) <= f64::from(ceiling) * 1.000_000_1);
            assert!(independent_true_peak(&cutoff) > f64::from(ceiling));

            // Both inputs are identical through the complete finite lookahead,
            // so exact unity on `safe` commits the prefix at the ceiling. Any
            // attenuation-only rendering of `cutoff` has a first reduced
            // sample no later than the first source zero. At phase 2 of frame
            // `first - 12`, that sample is the only reduction in support and
            // the published interpolator gives it a negative coefficient.
            // Reducing it therefore raises the reconstructed output above the
            // ceiling, regardless of where the first reduction is chosen.
            for first_reduced in committed + 1..=divergence {
                let weights = interpolation_weights(frames, first_reduced - 12, 2);
                assert_eq!(weights.last().map(|(index, _)| *index), Some(first_reduced));
                let first_coefficient = weights
                    .iter()
                    .find(|(index, _)| *index == first_reduced)
                    .expect("first reduced sample is in interpolation support")
                    .1;
                assert!((first_coefficient - -4.294_621_735_726_609_5e-5).abs() < 1.0e-15);
                let reconstructed = weights
                    .iter()
                    .map(|(index, weight)| {
                        weight
                            * if *index == first_reduced {
                                f64::from(ceiling) * 0.5
                            } else {
                                f64::from(ceiling)
                            }
                    })
                    .sum::<f64>();
                assert!(reconstructed > f64::from(ceiling));
            }
        }
    }

    #[test]
    fn experimental_simplex_solves_a_bounded_phase_one_problem() {
        let outcome = LpTableau::new(&[vec![1.0], vec![-1.0]], &[1.0, -0.5], &[1.0]).solve();
        let LpOutcome::Optimal(solution, _) = outcome else {
            panic!("simplex did not find the feasible interval");
        };
        assert!((solution[0] - 1.0).abs() < 1.0e-8);
    }

    #[test]
    #[ignore = "measured DL-4 150-second throughput corpus"]
    fn simplex_ring_processes_the_long_corpus_with_bounded_state() {
        let sample_rate = 48_000_u32;
        let frames = sample_rate as usize * 150;
        let left = (0..frames)
            .map(|frame| {
                if frame % (sample_rate as usize) < 256 {
                    if frame % 2 == 0 { 1.1 } else { -1.1 }
                } else {
                    (frame as f32 * 0.017).sin() * 0.2
                }
            })
            .collect::<Vec<_>>();
        let source = DecodedAudio {
            channels: 2,
            sample_rate,
            data: vec![
                left.clone(),
                left.iter().map(|sample| sample * 0.25).collect(),
            ],
        };
        let limiter = effect(-3.0, 40.0, 2.0);
        let started = std::time::Instant::now();
        let (output, raw_frames, output_frames, gain_frames, max_pivots) =
            simplex_ring_candidate(&source, &limiter, &[512]).unwrap();
        let elapsed = started.elapsed().as_secs_f64();
        let ceiling = 10.0_f32.powf(-3.0 / 20.0);
        assert!(true_peak_4x(&output.data[0]) <= ceiling * 1.000_001);
        assert!(
            raw_frames
                <= (config(&limiter, sample_rate).unwrap().latency_frames + 1)
                    .max(TRUE_PEAK_HALF_TAPS * 2)
        );
        assert!(output_frames <= PROJECTION_HORIZON + TRUE_PEAK_HALF_TAPS * 2 + 1);
        assert!(gain_frames <= PROJECTION_HORIZON + TRUE_PEAK_HALF_TAPS * 2 + 1);
        eprintln!(
            "DL4_SIMPLEX frames={frames} elapsed={elapsed:.6} fps={:.0} raw_frames={raw_frames} output_frames={output_frames} gain_frames={gain_frames} max_pivots={max_pivots} peak_rss_bytes={:?}",
            frames as f64 / elapsed,
            crate::render::audit::peak_rss_bytes()
        );
    }

    #[test]
    #[ignore = "measured DL-4 adversarial feasibility search"]
    fn candidates_c_d_and_f_seed_search_preserves_the_counterexamples() {
        let mut observed_max_passes = 0_usize;
        let mut observed_max_pivots = 0_usize;
        let mut first_projection_failure = None;
        let mut first_scalar_failure = None;
        let mut first_simplex_failure = None;
        for seed in 0..256_u32 {
            let sample_rate = [44_100_u32, 48_000, 96_000][seed as usize % 3];
            let limiter = effect(
                -0.1 - f64::from(seed % 4),
                [0.0, 1.0, 40.0, 500.0][seed as usize % 4],
                [0.0, 0.03125, 2.0, 7.0][seed as usize % 4],
            );
            let mut random = seed.wrapping_add(1).wrapping_mul(0x9e37_79b9);
            let left = (0..512)
                .map(|frame| {
                    random ^= random << 13;
                    random ^= random >> 17;
                    random ^= random << 5;
                    let noise = random as f32 / u32::MAX as f32 * 2.0 - 1.0;
                    match seed % 4 {
                        0 => noise * 1.8,
                        1 => (if frame % 2 == 0 { 1.4 } else { -1.4 }) + noise * 0.2,
                        2 => {
                            if frame % 13 == 0 {
                                noise * 2.0
                            } else {
                                noise * 0.05
                            }
                        }
                        _ => {
                            ((frame as f32 * 0.371).sin()
                                + (frame as f32 * 0.073).sin()
                                + noise * 0.5)
                                * 0.9
                        }
                    }
                })
                .collect::<Vec<_>>();
            let source = DecodedAudio {
                channels: 2,
                sample_rate,
                data: vec![
                    left.clone(),
                    left.iter()
                        .enumerate()
                        .map(|(frame, sample)| sample * if frame % 5 == 0 { -0.83 } else { 0.37 })
                        .collect(),
                ],
            };
            let ceiling = 10.0_f64.powf((-0.1 - f64::from(seed % 4)) / 20.0);
            if first_scalar_failure.is_none() {
                match scalar_interval_candidate(&source, &limiter, PROJECTION_HORIZON) {
                    Ok(scalar) => {
                        assert!(
                            independent_true_peak(&scalar.data[0]) <= ceiling * 1.000_01,
                            "scalar seed {seed}, rate {sample_rate} exceeded the left ceiling"
                        );
                        assert!(
                            independent_true_peak(&scalar.data[1]) <= ceiling * 1.000_01,
                            "scalar seed {seed}, rate {sample_rate} exceeded the right ceiling"
                        );
                    }
                    Err(error) => first_scalar_failure = Some((seed, sample_rate, error)),
                }
            }
            if first_simplex_failure.is_none() {
                match simplex_candidate(&source, &limiter, &[1]) {
                    Ok((simplex, max_pivots)) => {
                        observed_max_pivots = observed_max_pivots.max(max_pivots);
                        assert!(
                            independent_true_peak(&simplex.data[0]) <= ceiling * 1.000_01,
                            "simplex seed {seed}, rate {sample_rate} exceeded the left ceiling"
                        );
                        assert!(
                            independent_true_peak(&simplex.data[1]) <= ceiling * 1.000_01,
                            "simplex seed {seed}, rate {sample_rate} exceeded the right ceiling"
                        );
                        if matches!(seed, 0 | 8 | 92) {
                            let (ring, raw_frames, output_frames, gain_frames, ring_pivots) =
                                simplex_ring_candidate(&source, &limiter, &[3, 29, 512])
                                    .unwrap_or_else(|error| {
                                        panic!(
                                            "simplex ring seed {seed}, rate {sample_rate}: {error:?}"
                                        )
                                    });
                            assert_eq!(ring.data, simplex.data, "simplex ring seed {seed} differs");
                            assert_eq!(ring_pivots, max_pivots);
                            assert!(
                                raw_frames
                                    <= (config(&limiter, sample_rate).unwrap().latency_frames + 1)
                                        .max(TRUE_PEAK_HALF_TAPS * 2)
                            );
                            assert!(
                                output_frames <= PROJECTION_HORIZON + TRUE_PEAK_HALF_TAPS * 2 + 1
                            );
                            assert!(
                                gain_frames <= PROJECTION_HORIZON + TRUE_PEAK_HALF_TAPS * 2 + 1
                            );
                        }
                    }
                    Err(error) => first_simplex_failure = Some((seed, sample_rate, error)),
                }
            }
            if first_projection_failure.is_none() {
                match projection_candidate(&source, &limiter, &[1]) {
                    Ok((output, max_passes)) => {
                        observed_max_passes = observed_max_passes.max(max_passes);
                        assert!(
                            independent_true_peak(&output.data[0]) <= ceiling * 1.000_01,
                            "seed {seed}, rate {sample_rate} exceeded the left ceiling"
                        );
                        assert!(
                            independent_true_peak(&output.data[1]) <= ceiling * 1.000_01,
                            "seed {seed}, rate {sample_rate} exceeded the right ceiling"
                        );
                    }
                    Err(error) => {
                        first_projection_failure = Some((seed, sample_rate, error));
                    }
                }
            }
        }
        eprintln!("DL4_SEARCH_MAX_PROJECTION_PASSES={observed_max_passes}");
        eprintln!("DL4_SEARCH_MAX_SIMPLEX_PIVOTS={observed_max_pivots}");
        let (seed, sample_rate, error) =
            first_scalar_failure.expect("candidate D unexpectedly passed");
        assert_eq!(seed, 8);
        assert_eq!(sample_rate, 96_000);
        assert_eq!(error.code, "LIMITER_SCALAR_INTERVAL_INFEASIBLE");
        let (seed, sample_rate, error) =
            first_projection_failure.expect("candidate C unexpectedly passed");
        assert_eq!(seed, 92);
        assert_eq!(sample_rate, 96_000);
        assert_eq!(error.code, "LIMITER_PROJECTION_DID_NOT_CONVERGE");
        let (seed, sample_rate, error) =
            first_simplex_failure.expect("candidate F unexpectedly passed");
        assert_eq!(seed, 116);
        assert_eq!(sample_rate, 96_000);
        assert_eq!(error.code, "LIMITER_SIMPLEX_INFEASIBLE");
    }

    #[test]
    fn candidate_a_and_fixed_margin_reject_dense_boundary_stress() {
        let mut random = 0x9e37_79b9_u32;
        let mut observed_max_passes = 0_usize;
        let mut draw = || {
            random ^= random << 13;
            random ^= random >> 17;
            random ^= random << 5;
            random as f32 / u32::MAX as f32
        };
        for sample_rate in [44_100_u32, 48_000, 96_000] {
            for case in 0..8 {
                let limiter = effect(
                    -1.0 - (case % 3) as f64,
                    [0.0, 40.0, 500.0][case % 3],
                    [0.0, 0.03125, 7.0][case % 3],
                );
                let ceiling = 10.0_f64.powf((-1.0 - (case % 3) as f64) / 20.0);
                let left = (0..1024)
                    .map(|frame| match case % 4 {
                        0 => (draw() * 2.0 - 1.0) * 1.2,
                        1 => {
                            if frame % 2 == 0 {
                                1.1
                            } else {
                                -1.1
                            }
                        }
                        2 => {
                            if frame % (17 + case) == 0 {
                                1.3
                            } else {
                                0.0
                            }
                        }
                        _ => ((frame as f32 * 0.37).sin() + (frame as f32 * 0.071).sin()) * 0.7,
                    })
                    .collect::<Vec<_>>();
                let source = DecodedAudio {
                    channels: 2,
                    sample_rate,
                    data: vec![
                        left.clone(),
                        left.iter().map(|sample| sample * -0.37).collect(),
                    ],
                };
                if sample_rate == 44_100 && case == 0 {
                    let failure = match bounded_candidate(&source, &limiter, &[1]) {
                        Ok(_) => {
                            panic!("candidate A unexpectedly accepted its dense counterexample")
                        }
                        Err(error) => error,
                    };
                    assert_eq!(failure.code, "LIMITER_CANDIDATE_DID_NOT_CONVERGE");
                }
                let margin = margin_candidate(&source, &limiter, 3.0).unwrap();
                if sample_rate == 44_100 && case == 0 {
                    assert!(
                        independent_true_peak(&margin.data[0]) > ceiling * 1.000_01,
                        "candidate B unexpectedly accepted its dense counterexample"
                    );
                }
                let (output, scalar_passes) =
                    projection_candidate(&source, &limiter, &[1]).unwrap();
                observed_max_passes = observed_max_passes.max(scalar_passes);
                let (partitioned, partitioned_passes) =
                    projection_candidate(&source, &limiter, &[7, 31, 127, 512]).unwrap();
                assert_eq!(
                    partitioned.data, output.data,
                    "rate {sample_rate}, case {case} partitions differ"
                );
                assert_eq!(partitioned_passes, scalar_passes);
                assert!(
                    independent_true_peak(&output.data[0]) <= ceiling * 1.000_01,
                    "rate {sample_rate}, case {case} projection exceeded ceiling"
                );
                let (simplex, max_pivots) =
                    simplex_candidate(&source, &limiter, &[7, 31, 127, 512]).unwrap_or_else(
                        |error| panic!("rate {sample_rate}, case {case}: {error:?}"),
                    );
                assert!(max_pivots < LP_PIVOT_CAP);
                assert!(
                    independent_true_peak(&simplex.data[0]) <= ceiling * 1.000_01,
                    "rate {sample_rate}, case {case} simplex exceeded left ceiling"
                );
                assert!(
                    independent_true_peak(&simplex.data[1]) <= ceiling * 1.000_01,
                    "rate {sample_rate}, case {case} simplex exceeded right ceiling"
                );
                if case == 0 {
                    let (ring, raw_frames, output_frames, gain_frames, ring_passes) =
                        projection_ring_candidate(&source, &limiter, &[3, 29, 512]).unwrap();
                    assert_eq!(
                        ring.data, output.data,
                        "rate {sample_rate} retained projection differs"
                    );
                    assert!(
                        raw_frames
                            <= (config(&limiter, sample_rate).unwrap().latency_frames + 1)
                                .max(TRUE_PEAK_HALF_TAPS * 2)
                    );
                    assert!(output_frames <= PROJECTION_HORIZON + TRUE_PEAK_HALF_TAPS * 2 + 1);
                    assert!(gain_frames <= PROJECTION_HORIZON + TRUE_PEAK_HALF_TAPS * 2 + 1);
                    assert_eq!(ring_passes, scalar_passes);
                    let (simplex_ring, raw_frames, output_frames, gain_frames, ring_pivots) =
                        simplex_ring_candidate(&source, &limiter, &[3, 29, 512]).unwrap();
                    assert_eq!(
                        simplex_ring.data, simplex.data,
                        "rate {sample_rate} retained simplex differs"
                    );
                    assert_eq!(ring_pivots, max_pivots);
                    assert!(
                        raw_frames
                            <= (config(&limiter, sample_rate).unwrap().latency_frames + 1)
                                .max(TRUE_PEAK_HALF_TAPS * 2)
                    );
                    assert!(output_frames <= PROJECTION_HORIZON + TRUE_PEAK_HALF_TAPS * 2 + 1);
                    assert!(gain_frames <= PROJECTION_HORIZON + TRUE_PEAK_HALF_TAPS * 2 + 1);
                }
                for frame in 0..source.frames() {
                    if output.data[0][frame] != 0.0 {
                        assert!(
                            (output.data[1][frame] / output.data[0][frame] + 0.37).abs() < 1.0e-6,
                            "rate {sample_rate}, case {case} unlinked frame {frame}"
                        );
                    }
                }
            }
        }
        eprintln!("DL4_DENSE_MAX_PROJECTION_PASSES={observed_max_passes}");
    }
}
