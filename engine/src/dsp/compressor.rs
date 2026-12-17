//! Lookahead-capable stereo-linked compressor. Detector state runs on the
//! undelayed input while program audio is delayed by the declared latency.

use super::detector::{Detector, stereo_level, time_coefficient};
use crate::audio::buffer::DecodedAudio;
use crate::error::{EngineError, Result};
use crate::ir::effect_control::{EffectParameter, EffectUnit};
use crate::ir::types::EffectIr;
use crate::value::round_ties_even;
#[cfg(test)]
use serde::{Deserialize, Serialize};
use serde_json::Value;
#[cfg(test)]
use serde_json::json;
use std::collections::VecDeque;

struct Config {
    threshold_dbfs: EffectParameter,
    ratio: f64,
    attack_coefficient: f64,
    release_coefficient: f64,
    knee_db: f64,
    makeup_db: EffectParameter,
    detector: Detector,
    lookahead_frames: usize,
}

fn unit(value: &Value, expected: &str) -> Result<f64> {
    if value.get("unit").and_then(Value::as_str) != Some(expected) {
        return Err(EngineError::new(
            "UNIT_MISMATCH",
            format!("compressor value requires {expected}"),
        ));
    }
    value
        .get("value")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
        .ok_or_else(|| EngineError::new("INVALID_UNIT_VALUE", "compressor value must be finite"))
}

fn config(effect: &EffectIr, sample_rate: u32) -> Result<Config> {
    let EffectIr::Compressor(effect) = effect else {
        return Err(EngineError::new("INVALID_IR", "effect is not a compressor"));
    };
    let threshold_dbfs = EffectParameter::prepare(&effect.threshold, EffectUnit::Threshold)?;
    let ratio = unit(&effect.ratio, "ratio")?;
    let attack_ms = unit(&effect.attack, "ms")?;
    let release_ms = unit(&effect.release, "ms")?;
    let knee_db = unit(&effect.knee, "db-gain")?;
    let makeup_db = EffectParameter::prepare(&effect.makeup, EffectUnit::Gain)?;
    let lookahead_ms = unit(&effect.lookahead, "ms")?;
    if ratio < 1.0 || attack_ms < 0.0 || release_ms < 0.0 || knee_db < 0.0 {
        return Err(EngineError::new(
            "INVALID_UNIT_VALUE",
            "compressor ratio/timing/knee is outside its valid range",
        ));
    }
    if !(0.0..=60_000.0).contains(&lookahead_ms) {
        return Err(EngineError::new(
            "INVALID_UNIT_VALUE",
            "compressor lookahead must be between 0 and 60000 ms",
        ));
    }
    let detector = match effect.detector.as_str() {
        "peak" => Detector::Peak,
        "rms" => Detector::Rms,
        _ => {
            return Err(EngineError::new(
                "INVALID_EFFECT",
                "compressor detector must be peak or rms",
            ));
        }
    };
    Ok(Config {
        threshold_dbfs,
        ratio,
        attack_coefficient: time_coefficient(attack_ms, sample_rate),
        release_coefficient: time_coefficient(release_ms, sample_rate),
        knee_db,
        makeup_db,
        detector,
        lookahead_frames: round_ties_even(lookahead_ms * 0.001 * f64::from(sample_rate))?
            .try_into()
            .map_err(|_| EngineError::new("RESOURCE_LIMIT", "compressor lookahead is too large"))?,
    })
}

pub(crate) fn latency_frames(effect: &EffectIr, sample_rate: u32) -> Result<usize> {
    let EffectIr::Compressor(effect) = effect else {
        return Ok(0);
    };
    let lookahead_ms = unit(&effect.lookahead, "ms")?;
    if !(0.0..=60_000.0).contains(&lookahead_ms) {
        return Err(EngineError::new(
            "INVALID_UNIT_VALUE",
            "compressor lookahead must be between 0 and 60000 ms",
        ));
    }
    round_ties_even(lookahead_ms * 0.001 * f64::from(sample_rate))?
        .try_into()
        .map_err(|_| EngineError::new("RESOURCE_LIMIT", "compressor lookahead is too large"))
}

fn gain_reduction_db(level_dbfs: f64, threshold_dbfs: f64, ratio: f64, knee_db: f64) -> f64 {
    let slope = 1.0 / ratio - 1.0;
    if knee_db == 0.0 {
        return if level_dbfs <= threshold_dbfs {
            0.0
        } else {
            slope * (level_dbfs - threshold_dbfs)
        };
    }
    let lower = threshold_dbfs - knee_db * 0.5;
    let upper = threshold_dbfs + knee_db * 0.5;
    if level_dbfs <= lower {
        0.0
    } else if level_dbfs >= upper {
        slope * (level_dbfs - threshold_dbfs)
    } else {
        let distance = level_dbfs - lower;
        slope * 0.5 * distance * (distance / knee_db)
    }
}

#[cfg(test)]
pub(crate) fn process(audio: &mut DecodedAudio, effect: &EffectIr) -> Result<()> {
    process_at(0, audio, effect, 0, 0)
}

pub(crate) fn process_at(
    seed: i64,
    audio: &mut DecodedAudio,
    effect: &EffectIr,
    physical_origin: usize,
    upstream_latency: usize,
) -> Result<()> {
    let mut state = CompressorState::new(effect, audio.sample_rate)?;
    state.bind_seed(seed)?;
    state.process_at(audio, physical_origin, upstream_latency)
}

pub(crate) struct CompressorState {
    config: Config,
    program: VecDeque<[f32; 2]>,
    envelope: f64,
}

#[cfg(test)]
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CompressorCheckpoint {
    kind: String,
    version: String,
    envelope_bits: String,
    program: Vec<[String; 2]>,
}

#[cfg(test)]
fn parse_f32_bits(value: &str, message: &'static str) -> Result<f32> {
    let bits = value
        .parse::<u32>()
        .map_err(|_| EngineError::new("INVALID_CHECKPOINT", message))?;
    if bits.to_string() != value {
        return Err(EngineError::new("INVALID_CHECKPOINT", message));
    }
    let value = f32::from_bits(bits);
    if !value.is_finite() {
        return Err(EngineError::new("INVALID_CHECKPOINT", message));
    }
    Ok(value)
}

#[cfg(test)]
fn parse_f64_bits(value: &str, message: &'static str) -> Result<f64> {
    let bits = value
        .parse::<u64>()
        .map_err(|_| EngineError::new("INVALID_CHECKPOINT", message))?;
    if bits.to_string() != value {
        return Err(EngineError::new("INVALID_CHECKPOINT", message));
    }
    let value = f64::from_bits(bits);
    if !value.is_finite() {
        return Err(EngineError::new("INVALID_CHECKPOINT", message));
    }
    Ok(value)
}

impl CompressorState {
    pub(crate) fn bind_seed(&mut self, seed: i64) -> Result<()> {
        self.config.threshold_dbfs.bind_seed(seed)?;
        self.config.makeup_db.bind_seed(seed)?;
        Ok(())
    }

    pub(crate) fn initialize(&mut self, _absolute_frame: usize) -> Result<()> {
        self.config.threshold_dbfs.initialize()?;
        self.config.makeup_db.initialize()?;

        self.program.clear();
        self.envelope = 0.0;
        Ok(())
    }
    pub(crate) fn new(effect: &EffectIr, sample_rate: u32) -> Result<Self> {
        let config = config(effect, sample_rate)?;
        let capacity = config
            .lookahead_frames
            .checked_add(1)
            .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "compressor ring is too large"))?;
        Ok(Self {
            config,
            program: VecDeque::with_capacity(capacity),
            envelope: 0.0,
        })
    }

    pub(crate) fn latency_frames(&self) -> usize {
        self.config.lookahead_frames
    }

    pub(crate) fn retained_frames(&self) -> usize {
        self.program.len()
    }

    #[cfg(test)]
    pub(crate) fn checkpoint(&self) -> Value {
        super::prepared_control::checkpoint(
            json!({
                "kind": "compressor",
                "version": "1",
                "envelopeBits": self.envelope.to_bits().to_string(),
                "program": self.program.iter().map(|frame| [
                    frame[0].to_bits().to_string(),
                    frame[1].to_bits().to_string(),
                ]).collect::<Vec<_>>(),
            }),
            [
                self.config.threshold_dbfs.control(),
                self.config.makeup_db.control(),
            ],
        )
    }

    #[cfg(test)]
    pub(crate) fn restore_checkpoint(&mut self, value: &Value) -> Result<()> {
        let value = super::prepared_control::restore(
            value,
            [
                self.config.threshold_dbfs.control_mut(),
                self.config.makeup_db.control_mut(),
            ],
        )?;
        let value = &value;
        let state: CompressorCheckpoint = serde_json::from_value(value.clone()).map_err(|_| {
            EngineError::new(
                "INVALID_CHECKPOINT",
                "compressor checkpoint state is malformed",
            )
        })?;
        if state.kind != "compressor" || state.version != "1" {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "compressor checkpoint kind or version is incompatible",
            ));
        }
        if state.program.len() > self.config.lookahead_frames {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "compressor checkpoint lookahead extent is incompatible",
            ));
        }
        let envelope = parse_f64_bits(
            &state.envelope_bits,
            "compressor checkpoint envelope bits are invalid",
        )?;
        if envelope < 0.0 {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "compressor checkpoint envelope is outside its domain",
            ));
        }
        let program = state
            .program
            .into_iter()
            .map(|frame| {
                Ok([
                    parse_f32_bits(&frame[0], "compressor checkpoint program bits are invalid")?,
                    parse_f32_bits(&frame[1], "compressor checkpoint program bits are invalid")?,
                ])
            })
            .collect::<Result<VecDeque<_>>>()?;
        self.envelope = envelope;
        self.program = program;
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn process(&mut self, audio: &mut DecodedAudio) -> Result<()> {
        self.process_at(audio, 0, 0)
    }

    pub(crate) fn process_at(
        &mut self,
        audio: &mut DecodedAudio,
        physical_origin: usize,
        upstream_latency: usize,
    ) -> Result<()> {
        if audio.channels != 2
            || audio.data.len() != 2
            || audio.data[0].len() != audio.data[1].len()
        {
            return Err(EngineError::new(
                "INVALID_IR",
                "compressor requires aligned stereo audio",
            ));
        }
        for frame in 0..audio.frames() {
            let project_frame = physical_origin
                .saturating_add(frame)
                .saturating_sub(upstream_latency)
                .saturating_sub(self.config.lookahead_frames);
            let threshold = self
                .config
                .threshold_dbfs
                .at(audio.sample_rate, project_frame)?;
            let makeup = self.config.makeup_db.at(audio.sample_rate, project_frame)?;
            let detector_left = audio.data[0][frame];
            let detector_right = audio.data[1][frame];
            self.program.push_back([detector_left, detector_right]);
            let detected = stereo_level(
                f64::from(detector_left),
                f64::from(detector_right),
                self.config.detector,
            );
            let coefficient = if detected > self.envelope {
                self.config.attack_coefficient
            } else {
                self.config.release_coefficient
            };
            self.envelope = coefficient * self.envelope + (1.0 - coefficient) * detected;
            let level_dbfs = 20.0 * self.envelope.max(1.0e-30).log10();
            let reduction_db = gain_reduction_db(
                level_dbfs,
                threshold,
                self.config.ratio,
                self.config.knee_db,
            );
            let gain = 10.0_f64.powf((reduction_db + makeup) / 20.0);
            let program = if self.program.len() > self.config.lookahead_frames {
                self.program
                    .pop_front()
                    .expect("compressor program ring is non-empty")
            } else {
                [0.0, 0.0]
            };
            let output_left = f64::from(program[0]) * gain;
            let output_right = f64::from(program[1]) * gain;
            if !output_left.is_finite() || !output_right.is_finite() {
                return Err(EngineError::new(
                    "INVALID_UNIT_VALUE",
                    "compressor output became non-finite",
                ));
            }
            audio.data[0][frame] = output_left as f32;
            audio.data[1][frame] = output_right as f32;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn moving_threshold_and_makeup_follow_delayed_program_time_and_restore_exactly() {
        for rate in [44_100_u32, 48_000, 96_000] {
            let latency = 800;
            let frames = latency + rate as usize / 4;
            let mut effect = effect_with_lookahead(0.0, 4.0, 0.0, 0.0, 0.0, 0.0, "peak", 10.0);
            let EffectIr::Compressor(ref mut spec) = effect else {
                unreachable!()
            };
            let step = |unit: &str, at: usize, after: f64| {
                json!({"kind":"control-v1", "control":crate::ir::control::control_json(
                    "curve", unit, "project", json!({"interpolation":"step", "points":[
                        {"at":{"unit":"ms","value":0}, "value":{"unit":unit,"value":0}},
                        {"at":{"unit":"ms","value":at}, "value":{"unit":unit,"value":after}}
                    ]}), vec![])
                })
            };
            spec.threshold = step("dbfs", 83, -20.0);
            spec.makeup = step("db-gain", 137, 6.0);
            let lookahead = latency_frames(&effect, rate).unwrap();
            let mut source = DecodedAudio {
                channels: 2,
                sample_rate: rate,
                data: vec![vec![0.0; frames]; 2],
            };
            source.data[0][latency..].fill(0.5);
            source.data[1][latency..].fill(0.25);
            let mut complete = source.clone();
            process_at(0, &mut complete, &effect, 0, latency).unwrap();
            for frame in 0..frames {
                let logical = frame.saturating_sub(latency + lookahead);
                let threshold = if logical * 1000 >= rate as usize * 83 {
                    -20.0
                } else {
                    0.0
                };
                let makeup = if logical * 1000 >= rate as usize * 137 {
                    6.0
                } else {
                    0.0
                };
                let reduction = -0.75 * (20.0 * 0.5_f64.log10() - threshold).max(0.0);
                let gain = 10.0_f64.powf((reduction + makeup) / 20.0);
                for channel in 0..2 {
                    let dry = if frame >= latency + lookahead {
                        if channel == 0 { 0.5 } else { 0.25 }
                    } else {
                        0.0
                    };
                    assert_eq!(
                        complete.data[channel][frame].to_bits(),
                        ((dry * gain) as f32).to_bits(),
                        "rate={rate} frame={frame}"
                    );
                }
            }
            let mut state = CompressorState::new(&effect, rate).unwrap();
            let mut offset = 0;
            while offset < frames {
                let size = (97 + offset % 521).min(frames - offset);
                let mut block = DecodedAudio {
                    channels: 2,
                    sample_rate: rate,
                    data: source
                        .data
                        .iter()
                        .map(|channel| channel[offset..offset + size].to_vec())
                        .collect(),
                };
                state.process_at(&mut block, offset, latency).unwrap();
                for channel in 0..2 {
                    assert_eq!(
                        block.data[channel],
                        complete.data[channel][offset..offset + size]
                    );
                }
                let checkpoint = state.checkpoint();
                state = CompressorState::new(&effect, rate).unwrap();
                state.restore_checkpoint(&checkpoint).unwrap();
                offset += size;
            }
        }
    }

    fn effect(
        threshold: f64,
        ratio: f64,
        attack: f64,
        release: f64,
        knee: f64,
        makeup: f64,
        detector: &str,
    ) -> EffectIr {
        effect_with_lookahead(
            threshold, ratio, attack, release, knee, makeup, detector, 0.0,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn effect_with_lookahead(
        threshold: f64,
        ratio: f64,
        attack: f64,
        release: f64,
        knee: f64,
        makeup: f64,
        detector: &str,
        lookahead: f64,
    ) -> EffectIr {
        EffectIr::Compressor(Box::new(crate::ir::types::CompressorEffectIr {
            id: "dynamics".into(),
            threshold: json!({ "unit": "dbfs", "value": threshold }),
            ratio: json!({ "unit": "ratio", "value": ratio }),
            attack: json!({ "unit": "ms", "value": attack }),
            release: json!({ "unit": "ms", "value": release }),
            knee: json!({ "unit": "db-gain", "value": knee }),
            makeup: json!({ "unit": "db-gain", "value": makeup }),
            detector: detector.into(),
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
    fn hard_knee_steady_state_matches_the_reference_ratio_curve() {
        let input = 0.5_f32;
        let input_db = 20.0 * f64::from(input).log10();
        let expected_db = -12.0 + (input_db + 12.0) / 4.0;
        let expected = 10.0_f64.powf(expected_db / 20.0);
        let mut audio = stereo(vec![input; 128], vec![input; 128]);
        process(&mut audio, &effect(-12.0, 4.0, 0.0, 0.0, 0.0, 0.0, "peak")).unwrap();
        assert!((f64::from(audio.data[0][127]) - expected).abs() < 1.0e-6);
    }

    #[test]
    fn soft_knee_is_continuous_and_half_strength_at_threshold() {
        let below = gain_reduction_db(-15.0, -12.0, 4.0, 6.0);
        let center = gain_reduction_db(-12.0, -12.0, 4.0, 6.0);
        let above = gain_reduction_db(-9.0, -12.0, 4.0, 6.0);
        assert_eq!(below, 0.0);
        assert!((center - -0.5625).abs() < 1.0e-12);
        assert!((above - -2.25).abs() < 1.0e-12);
    }

    #[test]
    fn attack_release_and_stereo_linking_are_stateful_and_image_stable() {
        let mut left = vec![0.05; 2_000];
        left.extend(vec![1.0; 4_000]);
        left.extend(vec![0.05; 8_000]);
        let right = left.iter().map(|sample| sample * 0.25).collect::<Vec<_>>();
        let mut audio = stereo(left, right);
        process(
            &mut audio,
            &effect(-18.0, 8.0, 10.0, 80.0, 0.0, 0.0, "peak"),
        )
        .unwrap();
        assert!(audio.data[0][2_000] > audio.data[0][5_999]);
        assert!(audio.data[0][6_000] < audio.data[0][13_999]);
        for frame in [0, 2_000, 5_999, 6_000, 13_999] {
            assert!((audio.data[1][frame] / audio.data[0][frame] - 0.25).abs() < 1.0e-6);
        }
    }

    #[test]
    fn peak_and_rms_detectors_have_distinct_linked_stereo_semantics() {
        let source = stereo(vec![1.0; 64], vec![0.25; 64]);
        let mut peak = source.clone();
        let mut rms = source;
        process(&mut peak, &effect(-18.0, 8.0, 0.0, 0.0, 0.0, 0.0, "peak")).unwrap();
        process(&mut rms, &effect(-18.0, 8.0, 0.0, 0.0, 0.0, 0.0, "rms")).unwrap();
        assert!(peak.data[0][63] < rms.data[0][63]);
        assert!((peak.data[1][63] / peak.data[0][63] - 0.25).abs() < 1.0e-6);
        assert!((rms.data[1][63] / rms.data[0][63] - 0.25).abs() < 1.0e-6);
    }

    #[test]
    fn lookahead_uses_the_future_detector_and_reports_half_even_latency() {
        let lookahead = effect_with_lookahead(-12.0, 4.0, 0.0, 0.0, 0.0, 0.0, "peak", 0.03125);
        // 0.03125 ms is exactly 1.5 frames at 48 kHz and therefore rounds to
        // the even frame 2. The program sample at frame zero is emitted at
        // frame two, where the undelayed detector observes the louder future
        // sample at frame two.
        assert_eq!(latency_frames(&lookahead, 48_000).unwrap(), 2);
        let mut audio = stereo(vec![0.5, 0.0, 1.0, 0.0], vec![0.25, 0.0, 0.5, 0.0]);
        process(&mut audio, &lookahead).unwrap();
        assert_eq!(&audio.data[0][..2], &[0.0, 0.0]);
        let expected_gain = 10.0_f64.powf(gain_reduction_db(0.0, -12.0, 4.0, 0.0) / 20.0);
        assert!((f64::from(audio.data[0][2]) - 0.5 * expected_gain).abs() < 1.0e-6);
        assert!((audio.data[1][2] / audio.data[0][2] - 0.5).abs() < 1.0e-6);

        let half_down =
            effect_with_lookahead(-12.0, 4.0, 0.0, 0.0, 0.0, 0.0, "peak", 0.010416666666666666);
        assert_eq!(latency_frames(&half_down, 48_000).unwrap(), 0);
    }

    #[test]
    fn retained_state_is_byte_exact_under_nonuniform_partitions() {
        let limiter = effect_with_lookahead(-18.0, 3.0, 4.0, 45.0, 2.0, 0.0, "rms", 3.0);
        let source = (0..4_000)
            .map(|frame| (frame as f32 * 0.071).sin() * if frame % 311 < 17 { 1.2 } else { 0.4 })
            .collect::<Vec<_>>();
        let mut oracle = DecodedAudio {
            channels: 2,
            sample_rate: 44_100,
            data: vec![
                source.clone(),
                source.iter().map(|sample| sample * 0.7).collect(),
            ],
        };
        process(&mut oracle, &limiter).unwrap();
        let mut state = CompressorState::new(&limiter, 44_100).unwrap();
        let mut actual: [Vec<f32>; 2] = [Vec::new(), Vec::new()];
        let sizes = [1, 511, 73, 257, 19, 512];
        let mut cursor = 0;
        let mut index = 0;
        while cursor < source.len() {
            let end = (cursor + sizes[index % sizes.len()]).min(source.len());
            let mut block = DecodedAudio {
                channels: 2,
                sample_rate: 44_100,
                data: vec![
                    source[cursor..end].to_vec(),
                    source[cursor..end]
                        .iter()
                        .map(|sample| sample * 0.7)
                        .collect(),
                ],
            };
            state.process(&mut block).unwrap();
            actual[0].extend(block.data[0].iter());
            actual[1].extend(block.data[1].iter());
            cursor = end;
            index += 1;
        }
        assert_eq!(actual, [oracle.data[0].clone(), oracle.data[1].clone()]);
        assert!(state.retained_frames() <= state.latency_frames());
    }
}
