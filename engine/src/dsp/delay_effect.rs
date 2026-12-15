//! Authored stereo feedback delay effect. Unlike the older graph-level
//! fully-wet delay node, this processor owns dry/wet mixing, ping-pong routing,
//! and a finite tail contract while contributing no processor latency.

use crate::audio::buffer::DecodedAudio;
use crate::dsp::processor::{EffectProcessor, HistoryStorage, state_reservation};
use crate::error::{EngineError, Result};
use crate::ir::canonical::{canonical_json, sha256_prefixed};
use crate::ir::clock::MusicalClock;
use crate::ir::effect_control::{EffectParameter, EffectUnit};
use crate::ir::types::EffectIr;
use crate::value::round_ties_even;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::sync::Arc;

#[cfg(test)]
use std::sync::Mutex;

#[cfg(test)]
thread_local! {
    pub(crate) static EXECUTED_FRAMES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
pub(crate) static EXECUTED_FRAMES_TEST_LOCK: Mutex<()> = Mutex::new(());

const AUTO_TAIL_LINEAR: f64 = 1.0e-6; // -120 dB relative to the first repeat.
const MAX_DELAY_SECONDS: usize = 60;
const CHECKPOINT_FIXED_BYTES_BOUND: usize = 4 * 1024;
// Checkpoints promote f32 samples into JSON f64 numbers. Reserve the full
// canonical numeric width plus punctuation, not the shorter f32 display width.
const CHECKPOINT_SAMPLE_BYTES_BOUND: usize = 32;

#[derive(Clone)]
struct Config {
    delay_frames: usize,
    mapped: Option<Arc<MappedDelay>>,
    feedback: EffectParameter,
    time: Option<EffectParameter>,
    motion_hash: Option<String>,
    damping: f32,
    mix: EffectParameter,
    ping_pong: bool,
    tail_frames: usize,
}

#[derive(Clone)]
struct MappedDelay {
    clock: MusicalClock,
    beats: f64,
    hash: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CheckpointState {
    kind: String,
    version: String,
    #[serde(default)]
    clock_hash: Option<String>,
    #[serde(default)]
    motion_hash: Option<String>,
    delay_frames: usize,
    index: usize,
    damp_left: f32,
    damp_right: f32,
    left: Vec<f32>,
    right: Vec<f32>,
}

pub(crate) struct DelayEffectProcessor {
    config: Config,
    left: Vec<f32>,
    right: Vec<f32>,
    index: usize,
    damp_left: f32,
    damp_right: f32,
}

fn unit(value: &Value, expected: &str) -> Result<f64> {
    if value.get("unit").and_then(Value::as_str) != Some(expected) {
        return Err(EngineError::new(
            "UNIT_MISMATCH",
            format!("delay effect value requires {expected}"),
        ));
    }
    value
        .get("value")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
        .ok_or_else(|| EngineError::new("INVALID_UNIT_VALUE", "delay effect value must be finite"))
}

fn rounded_frames(seconds: f64, sample_rate: u32, label: &str) -> Result<usize> {
    let frames: usize = round_ties_even(seconds * f64::from(sample_rate))?
        .try_into()
        .map_err(|_| EngineError::new("RESOURCE_LIMIT", format!("{label} is too large")))?;
    Ok(frames.max(1))
}

fn config(effect: &EffectIr, sample_rate: u32, tempo_bpm: Option<f64>) -> Result<Config> {
    let EffectIr::Delay(effect) = effect else {
        return Err(EngineError::new("INVALID_IR", "effect is not a delay"));
    };
    if tempo_bpm.is_some_and(|bpm| !bpm.is_finite() || bpm <= 0.0) {
        return Err(EngineError::new(
            "INVALID_TEMPO",
            "delay effect requires a positive static tempo",
        ));
    }
    let time_unit = effect
        .time
        .get("unit")
        .and_then(Value::as_str)
        .or_else(|| effect.time.pointer("/control/unit").and_then(Value::as_str))
        .ok_or_else(|| EngineError::new("UNIT_MISMATCH", "delay time requires ms or beats"))?;
    let time_parameter = EffectParameter::prepare(
        &effect.time,
        match time_unit {
            "ms" => EffectUnit::Milliseconds,
            "beats" => EffectUnit::Beats,
            _ => {
                return Err(EngineError::new(
                    "UNIT_MISMATCH",
                    "delay time requires ms or beats",
                ));
            }
        },
    )?;
    let time_bounds = crate::ir::control_bounds::parameter(&effect.time, time_unit, false)?
        .within(0.0, f64::MAX, true)?;
    let time_value = time_bounds.max;
    let moving_time = time_parameter.static_value().is_none();
    let moving_feedback = crate::ir::control::is_modulated(&effect.feedback)
        && EffectParameter::prepare(&effect.feedback, EffectUnit::Normalized)?
            .static_value()
            .is_none();
    let motion_hash = if moving_time || moving_feedback {
        Some(sha256_prefixed(
        canonical_json(&json!({"time":effect.time,"feedback":effect.feedback,"sampleRate":sample_rate,"interpolation":"linear-causal-v1"}))?.as_bytes()))
    } else {
        None
    };
    if moving_time && time_unit == "beats" && effect.clock.is_none() {
        return Err(EngineError::new(
            "INVALID_EFFECT",
            "moving beat delay requires its project clock",
        ));
    }
    let mapped = effect
        .clock
        .as_ref()
        .map(|value| -> Result<Arc<MappedDelay>> {
            if time_unit != "beats" {
                return Err(EngineError::new(
                    "INVALID_EFFECT",
                    "only beat delay accepts a musical clock",
                ));
            }
            Ok(Arc::new(MappedDelay {
                clock: MusicalClock::from_value(value)?,
                beats: time_value,
                hash: sha256_prefixed(
                    canonical_json(&json!({"clock":value,"time":effect.time}))?.as_bytes(),
                ),
            }))
        })
        .transpose()?;
    let time_seconds = match Some(time_unit) {
        Some("ms") => time_value * 0.001,
        Some("beats") => {
            if let Some(mapped) = &mapped {
                time_value * mapped.clock.maximum_beat_seconds()
            } else {
                time_value * 60.0
                    / tempo_bpm.ok_or_else(|| {
                        EngineError::new(
                            "INVALID_TEMPO_MAP",
                            "mapped beat delay requires its bound musical clock",
                        )
                    })?
            }
        }
        _ => {
            return Err(EngineError::new(
                "UNIT_MISMATCH",
                "delay effect time requires ms or beats",
            ));
        }
    };
    let delay_frames = if mapped.is_some() || moving_time {
        rounded_frames(
            (time_seconds * f64::from(sample_rate)).ceil() / f64::from(sample_rate),
            sample_rate,
            "delay effect time",
        )?
    } else {
        rounded_frames(time_seconds, sample_rate, "delay effect time")?
    };
    if delay_frames > sample_rate as usize * MAX_DELAY_SECONDS {
        return Err(EngineError::new(
            "RESOURCE_LIMIT",
            "delay effect time is limited to one minute",
        ));
    }
    let feedback_parameter = EffectParameter::prepare(&effect.feedback, EffectUnit::Normalized)?;
    let feedback = crate::ir::control_bounds::parameter(&effect.feedback, "norm", false)?
        .within(0.0, 1.0, false)?
        .max;
    let damping = unit(&effect.damping, "norm")?;
    let mix = EffectParameter::prepare(&effect.mix, EffectUnit::Normalized)?;
    if !(0.0..=1.0).contains(&feedback) || !(0.0..=1.0).contains(&damping) {
        return Err(EngineError::new(
            "INVALID_UNIT_VALUE",
            "delay effect feedback, damping, and mix must be normalized",
        ));
    }
    let explicit_tail = if effect.max_tail.is_null() {
        None
    } else {
        let milliseconds = unit(&effect.max_tail, "ms")?;
        if !(0.0..=3_600_000.0).contains(&milliseconds) || milliseconds == 0.0 {
            return Err(EngineError::new(
                "INVALID_UNIT_VALUE",
                "delay effect maxTail must be positive and no greater than one hour",
            ));
        }
        Some(rounded_frames(
            milliseconds * 0.001,
            sample_rate,
            "delay effect maxTail",
        )?)
    };
    if feedback == 1.0 && mix.static_value() != Some(0.0) && explicit_tail.is_none() {
        return Err(EngineError::new(
            "UNBOUNDED_EFFECT_TAIL",
            "delay effect feedback of 1 requires maxTail",
        ));
    }
    let tail_frames = if mix.static_value() == Some(0.0) {
        0
    } else if let Some(frames) = explicit_tail {
        frames
    } else if feedback == 0.0 {
        delay_frames
    } else {
        let repeats = (AUTO_TAIL_LINEAR.ln() / feedback.ln()).ceil().max(1.0) as usize;
        delay_frames
            .checked_mul(repeats)
            .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "delay effect tail is too large"))?
    };
    Ok(Config {
        delay_frames: delay_frames
            + if mapped.is_some() || moving_time {
                2
            } else {
                0
            },
        mapped,
        feedback: feedback_parameter,
        time: moving_time.then_some(time_parameter),
        motion_hash,
        damping: damping as f32,
        mix,
        ping_pong: effect.stereo == "ping-pong",
        tail_frames,
    })
}

pub(crate) fn tail_frames(
    effect: &EffectIr,
    sample_rate: u32,
    tempo_bpm: impl Into<Option<f64>>,
) -> Result<usize> {
    let EffectIr::Delay(_) = effect else {
        return Ok(0);
    };
    Ok(config(effect, sample_rate, tempo_bpm.into())?.tail_frames)
}

pub(crate) fn checkpoint_state_bytes_bound(
    effect: &EffectIr,
    sample_rate: u32,
    tempo_bpm: impl Into<Option<f64>>,
) -> Result<usize> {
    let controls = super::prepared_control::parameters_bytes(&serde_json::to_value(effect)?)?;
    state_bytes_bound(
        &config(effect, sample_rate, tempo_bpm.into())?,
        HistoryStorage::Checkpoint,
        controls,
    )
}

fn state_bytes_bound(config: &Config, storage: HistoryStorage, controls: usize) -> Result<usize> {
    // The allocated length includes interpolation guard frames for moving taps.
    let overhead = match storage {
        HistoryStorage::Live => size_of::<DelayEffectProcessor>(),
        HistoryStorage::Checkpoint => CHECKPOINT_FIXED_BYTES_BOUND,
    };
    state_reservation(
        config.delay_frames,
        storage.stereo_frame_bytes(2 * CHECKPOINT_SAMPLE_BYTES_BOUND),
        overhead,
    )?
    .checked_add(controls)
    .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "delay state is too large"))
}

impl DelayEffectProcessor {
    pub(crate) fn new(
        effect: &EffectIr,
        sample_rate: u32,
        tempo_bpm: impl Into<Option<f64>>,
    ) -> Result<Self> {
        Ok(Self::from_config(config(
            effect,
            sample_rate,
            tempo_bpm.into(),
        )?))
    }

    pub(crate) fn for_audition(
        effect: &EffectIr,
        sample_rate: u32,
        tempo_bpm: Option<f64>,
        storage: HistoryStorage,
        controls: usize,
    ) -> Result<(Self, usize)> {
        let config = config(effect, sample_rate, tempo_bpm)?;
        let bytes = state_bytes_bound(&config, storage, controls)?;
        if bytes > super::processor::MAX_CHECKPOINT_STATE_BYTES {
            return Err(EngineError::new(
                "RESOURCE_LIMIT",
                "audition effect state exceeds 16 MiB",
            ));
        }
        Ok((Self::from_config(config), bytes))
    }

    fn from_config(config: Config) -> Self {
        Self {
            left: vec![0.0; config.delay_frames],
            right: vec![0.0; config.delay_frames],
            config,
            index: 0,
            damp_left: 0.0,
            damp_right: 0.0,
        }
    }

    pub(crate) fn delay_frames(&self) -> usize {
        self.config.delay_frames
            - if self.config.mapped.is_some() || self.config.time.is_some() {
                2
            } else {
                0
            }
    }
}

impl EffectProcessor for DelayEffectProcessor {
    fn bind_seed(&mut self, seed: i64) -> Result<()> {
        self.config.mix.bind_seed(seed)?;
        self.config.feedback.bind_seed(seed)?;
        if let Some(time) = &mut self.config.time {
            time.bind_seed(seed)?;
        }
        Ok(())
    }

    fn initialize(&mut self, _absolute_frame: usize) -> Result<()> {
        self.config.mix.initialize()?;
        self.config.feedback.initialize()?;
        if let Some(time) = &mut self.config.time {
            time.initialize()?;
        }

        self.left.fill(0.0);
        self.right.fill(0.0);
        self.index = 0;
        self.damp_left = 0.0;
        self.damp_right = 0.0;
        Ok(())
    }
    fn kind(&self) -> &'static str {
        "delay-effect"
    }

    fn tail_frames(&self) -> usize {
        self.config.tail_frames
    }

    fn process_range(&mut self, audio: &mut DecodedAudio, start: usize, end: usize) -> Result<()> {
        self.process_range_at(audio, start, end, 0, 0)
    }

    fn process_range_at(
        &mut self,
        audio: &mut DecodedAudio,
        start: usize,
        end: usize,
        physical_origin: usize,
        upstream_latency: usize,
    ) -> Result<()> {
        if audio.channels != 2
            || audio.data.len() != 2
            || audio.data[0].len() != audio.data[1].len()
        {
            return Err(EngineError::new(
                "INVALID_IR",
                "delay effect requires aligned stereo audio",
            ));
        }
        if start > end || end > audio.frames() {
            return Err(EngineError::new(
                "INVALID_IR",
                "delay effect range is outside the audio extent",
            ));
        }
        #[cfg(test)]
        EXECUTED_FRAMES.set(EXECUTED_FRAMES.get() + end - start);
        let damping_alpha = 1.0 - self.config.damping * 0.98;
        for frame in start..end {
            let project_frame = physical_origin
                .saturating_add(frame)
                .saturating_sub(upstream_latency);
            let mix = self.config.mix.at(audio.sample_rate, project_frame)? as f32;
            let feedback = self.config.feedback.at(audio.sample_rate, project_frame)? as f32;
            let source_left = audio.data[0][frame];
            let source_right = audio.data[1][frame];
            let (wet_left, wet_right) =
                if self.config.mapped.is_some() || self.config.time.is_some() {
                    let moving = self
                        .config
                        .time
                        .as_ref()
                        .map(|time| time.at(audio.sample_rate, project_frame))
                        .transpose()?;
                    let distance = match &self.config.mapped {
                        Some(mapped) => mapped.clock.delayed_frames(
                            project_frame,
                            audio.sample_rate,
                            moving.unwrap_or(mapped.beats),
                        ),
                        None => moving.expect("moving ms delay") * 0.001 * audio.sample_rate as f64,
                    }
                    .clamp(1.0, (self.config.delay_frames - 2) as f64);
                    let read =
                        (self.index as f64 - distance).rem_euclid(self.config.delay_frames as f64);
                    let first = read.floor() as usize;
                    let next = (first + 1) % self.config.delay_frames;
                    let fraction = (read - first as f64) as f32;
                    (
                        self.left[first] + (self.left[next] - self.left[first]) * fraction,
                        self.right[first] + (self.right[next] - self.right[first]) * fraction,
                    )
                } else {
                    (self.left[self.index], self.right[self.index])
                };
            self.damp_left += (wet_left - self.damp_left) * damping_alpha;
            self.damp_right += (wet_right - self.damp_right) * damping_alpha;
            if self.config.ping_pong {
                self.left[self.index] = source_left + self.damp_right * feedback;
                self.right[self.index] = source_right + self.damp_left * feedback;
            } else {
                self.left[self.index] = source_left + self.damp_left * feedback;
                self.right[self.index] = source_right + self.damp_right * feedback;
            }
            if mix == 1.0 {
                audio.data[0][frame] = wet_left;
                audio.data[1][frame] = wet_right;
            } else if mix != 0.0 {
                let dry = 1.0 - mix;
                audio.data[0][frame] = source_left * dry + wet_left * mix;
                audio.data[1][frame] = source_right * dry + wet_right * mix;
            }
            self.index = (self.index + 1) % self.config.delay_frames;
        }
        Ok(())
    }

    fn checkpoint(&self) -> Value {
        let mut value = json!({
            "kind": "delay-effect",
            "version": if self.config.motion_hash.is_some() {"3"} else if self.config.mapped.is_some() {"2"} else {"1"},
            "delayFrames": self.config.delay_frames,
            "index": self.index,
            "dampLeft": self.damp_left,
            "dampRight": self.damp_right,
            "left": self.left,
            "right": self.right,
        });
        if let Some(mapped) = &self.config.mapped {
            value["clockHash"] = json!(mapped.hash);
        }
        if let Some(hash) = &self.config.motion_hash {
            value["motionHash"] = json!(hash);
        }
        if self.config.motion_hash.is_some() {
            super::prepared_control::checkpoint(
                value,
                [
                    self.config.mix.control(),
                    self.config.feedback.control(),
                    self.config.time.as_ref().and_then(EffectParameter::control),
                ],
            )
        } else {
            super::prepared_control::checkpoint(value, [self.config.mix.control()])
        }
    }

    fn restore_checkpoint(&mut self, value: &Value) -> Result<()> {
        let value = if self.config.motion_hash.is_some() {
            super::prepared_control::restore(
                value,
                [
                    self.config.mix.control_mut(),
                    self.config.feedback.control_mut(),
                    self.config
                        .time
                        .as_mut()
                        .and_then(EffectParameter::control_mut),
                ],
            )?
        } else {
            super::prepared_control::restore(value, [self.config.mix.control_mut()])?
        };
        let value = &value;
        let state: CheckpointState = serde_json::from_value(value.clone()).map_err(|_| {
            EngineError::new(
                "INVALID_CHECKPOINT",
                "delay-effect checkpoint state is malformed",
            )
        })?;
        if state.kind != "delay-effect"
            || state.version
                != if self.config.motion_hash.is_some() {
                    "3"
                } else if self.config.mapped.is_some() {
                    "2"
                } else {
                    "1"
                }
            || state.motion_hash != self.config.motion_hash
            || (self.config.motion_hash.is_none() && value.get("motionHash").is_some())
            || state.clock_hash.as_deref() != self.config.mapped.as_ref().map(|m| m.hash.as_str())
            || (self.config.mapped.is_none() && value.get("clockHash").is_some())
        {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "delay-effect checkpoint kind or version is incompatible",
            ));
        }
        if state.delay_frames != self.config.delay_frames
            || state.left.len() != self.config.delay_frames
            || state.right.len() != self.config.delay_frames
            || state.index >= self.config.delay_frames
        {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "delay-effect checkpoint buffer or index extent is incompatible",
            ));
        }
        if !state.damp_left.is_finite()
            || !state.damp_right.is_finite()
            || state.left.iter().any(|sample| !sample.is_finite())
            || state.right.iter().any(|sample| !sample.is_finite())
        {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "delay-effect checkpoint state must be finite",
            ));
        }
        self.left = state.left;
        self.right = state.right;
        self.index = state.index;
        self.damp_left = state.damp_left;
        self.damp_right = state.damp_right;
        Ok(())
    }
}

#[cfg(test)]
pub(crate) fn process(audio: &mut DecodedAudio, effect: &EffectIr, tempo_bpm: f64) -> Result<()> {
    process_at(0, audio, effect, tempo_bpm, 0, 0)
}

pub(crate) fn process_at(
    seed: i64,
    audio: &mut DecodedAudio,
    effect: &EffectIr,
    tempo_bpm: impl Into<Option<f64>>,
    physical_origin: usize,
    upstream_latency: usize,
) -> Result<()> {
    let mut processor = DelayEffectProcessor::new(effect, audio.sample_rate, tempo_bpm)?;
    processor.bind_seed(seed)?;
    processor.process_range_at(audio, 0, audio.frames(), physical_origin, upstream_latency)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ir::types::DelayEffectIr;
    use serde_json::json;

    #[test]
    fn mapped_delay_follows_beat_distance_and_restores_the_complete_ring() {
        let mut effect = effect(
            json!({"unit":"beats","value":1}),
            0.5,
            0.0,
            "mono",
            1.0,
            json!({"unit":"ms","value":3000}),
        );
        let clock = json!({"tempoMap":{"points":[
            {"atBeats":0,"bpm":{"unit":"bpm","value":120},"curve":"step"},
            {"atBeats":2,"bpm":{"unit":"bpm","value":60},"curve":"step"}
        ]},"meterMap":{"points":[{"atBeats":0,"numerator":4,"denominator":4}]}});
        let EffectIr::Delay(spec) = &mut effect else {
            unreachable!()
        };
        spec.clock = Some(clock);
        let mut full = impulse(3100);
        let original = full.clone();
        let (mut processor, bytes) =
            DelayEffectProcessor::for_audition(&effect, 1000, None, HistoryStorage::Live, 0)
                .unwrap();
        assert_eq!(processor.left.len(), processor.delay_frames() + 2);
        assert_eq!(
            bytes,
            size_of::<DelayEffectProcessor>()
                + (processor.left.len() + processor.right.len()) * size_of::<f32>()
        );
        processor.process_range(&mut full, 0, 3100).unwrap();
        for (frame, value) in [(500, 1.0), (1000, 0.5), (2000, 0.25), (3000, 0.125)] {
            assert!((full.data[0][frame] - value).abs() < 1e-6, "frame {frame}");
        }
        // Independent full-history reference: the first two beats occupy one
        // second, and each subsequent beat occupies a full second.
        let mut history = vec![0.0_f32; 3100];
        for frame in 0..3100 {
            let seconds = frame as f64 / 1000.0;
            let beat = if seconds < 1.0 {
                2.0 * seconds
            } else {
                seconds + 1.0
            };
            let prior = beat - 1.0;
            let read = if prior < 2.0 {
                prior / 2.0
            } else {
                prior - 1.0
            } * 1000.0;
            let first = read.floor() as i64;
            let at = |index: i64| {
                if index < 0 {
                    0.0
                } else {
                    history[index as usize]
                }
            };
            let expected = at(first) + (at(first + 1) - at(first)) * (read - first as f64) as f32;
            assert!(
                (full.data[0][frame] - expected).abs() < 1e-5,
                "reference frame {frame}"
            );
            history[frame] = original.data[0][frame] + expected * 0.5;
        }
        let mut split = original;
        let mut first = DelayEffectProcessor::new(&effect, 1000, None).unwrap();
        first.process_range(&mut split, 0, 875).unwrap();
        let checkpoint = first.checkpoint();
        assert_eq!(checkpoint["version"], "2");
        let mut restored = DelayEffectProcessor::new(&effect, 1000, None).unwrap();
        restored.restore_checkpoint(&checkpoint).unwrap();
        restored.process_range(&mut split, 875, 3100).unwrap();
        assert_eq!(split.data, full.data);
        let EffectIr::Delay(spec) = &mut effect else {
            unreachable!()
        };
        let points = spec
            .clock
            .as_mut()
            .unwrap()
            .pointer_mut("/tempoMap/points")
            .unwrap()
            .as_array_mut()
            .unwrap();
        points.push(json!({"atBeats":10,"bpm":{"unit":"bpm","value":90},"curve":"step"}));
        let mut changed = DelayEffectProcessor::new(&effect, 1000, None).unwrap();
        assert_eq!(
            changed.restore_checkpoint(&checkpoint).unwrap_err().code,
            "INVALID_CHECKPOINT"
        );
    }

    fn effect(
        time: Value,
        feedback: f64,
        damping: f64,
        stereo: &str,
        mix: f64,
        max_tail: Value,
    ) -> EffectIr {
        EffectIr::Delay(Box::new(DelayEffectIr {
            id: "echo".into(),
            time,
            feedback: json!({ "unit": "norm", "value": feedback }),
            damping: json!({ "unit": "norm", "value": damping }),
            stereo: stereo.into(),
            mix: json!({ "unit": "norm", "value": mix }),
            max_tail,
            clock: None,
            structural_hash: "unused".into(),
        }))
    }

    fn impulse(frames: usize) -> DecodedAudio {
        let mut audio = DecodedAudio {
            channels: 2,
            sample_rate: 1_000,
            data: vec![vec![0.0; frames], vec![0.0; frames]],
        };
        audio.data[0][0] = 1.0;
        audio
    }

    #[test]
    fn moving_wet_mix_preserves_history_clock_and_restored_partitions() {
        let _counter = EXECUTED_FRAMES_TEST_LOCK.lock().unwrap();
        for rate in [44_100_u32, 48_000, 96_000] {
            let latency = 800;
            let frames = rate as usize / 4 + latency;
            let static_effect = effect(
                json!({"unit":"ms","value":7}),
                0.65,
                0.2,
                "ping-pong",
                1.0,
                Value::Null,
            );
            let mut moving = static_effect.clone();
            let EffectIr::Delay(ref mut spec) = moving else {
                unreachable!()
            };
            spec.mix = json!({"kind":"control-v1", "control": crate::ir::control::control_json(
                "curve", "norm", "project", json!({
                    "points": [
                        {"at":{"unit":"ms","value":0}, "value":{"unit":"norm","value":0.0}},
                        {"at":{"unit":"ms","value":83}, "value":{"unit":"norm","value":0.75}},
                        {"at":{"unit":"ms","value":170}, "value":{"unit":"norm","value":0.25}}
                    ], "interpolation":"step"
                }), vec![])
            });
            assert_eq!(
                tail_frames(&moving, rate, 120.0).unwrap(),
                tail_frames(&static_effect, rate, 120.0).unwrap()
            );
            assert!(tail_frames(&moving, rate, 120.0).unwrap() > 0);
            let mut source = DecodedAudio {
                channels: 2,
                sample_rate: rate,
                data: vec![vec![0.0; frames]; 2],
            };
            for frame in latency..frames {
                source.data[0][frame] = ((frame - latency) as f32 * 0.057).sin() * 0.2;
                source.data[1][frame] = ((frame - latency) as f32 * 0.023).cos() * 0.15;
            }
            let mut wet = source.clone();
            process_at(0, &mut wet, &static_effect, 120.0, 0, latency).unwrap();
            let mut complete = source.clone();
            DelayEffectProcessor::new(&moving, rate, 120.0)
                .unwrap()
                .process_range_at(&mut complete, 0, frames, 0, latency)
                .unwrap();
            for frame in 0..frames {
                let logical = frame.saturating_sub(latency);
                let mix: f32 = if logical * 1000 >= rate as usize * 170 {
                    0.25
                } else if logical * 1000 >= rate as usize * 83 {
                    0.75
                } else {
                    0.0
                };
                for channel in 0..2 {
                    let expected =
                        source.data[channel][frame] * (1.0 - mix) + wet.data[channel][frame] * mix;
                    assert_eq!(
                        complete.data[channel][frame].to_bits(),
                        expected.to_bits(),
                        "rate={rate} frame={frame}"
                    );
                }
            }
            let mut partitioned = DelayEffectProcessor::new(&moving, rate, 120.0).unwrap();
            let mut offset = 0;
            let mut chunk_index = 0;
            while offset < frames {
                let size = [1, 397, 512, 83, 2039][chunk_index % 5].min(frames - offset);
                let mut chunk = DecodedAudio {
                    channels: 2,
                    sample_rate: rate,
                    data: source
                        .data
                        .iter()
                        .map(|channel| channel[offset..offset + size].to_vec())
                        .collect(),
                };
                partitioned
                    .process_range_at(&mut chunk, 0, size, offset, latency)
                    .unwrap();
                for channel in 0..2 {
                    assert_eq!(
                        chunk.data[channel],
                        complete.data[channel][offset..offset + size]
                    );
                }
                let checkpoint = partitioned.checkpoint();
                let mut restored = DelayEffectProcessor::new(&moving, rate, 120.0).unwrap();
                restored.restore_checkpoint(&checkpoint).unwrap();
                partitioned = restored;
                offset += size;
                chunk_index += 1;
            }
        }
    }
    #[test]
    fn millisecond_and_beat_times_round_to_exact_repeat_frames() {
        let _counter = EXECUTED_FRAMES_TEST_LOCK.lock().unwrap();
        let milliseconds = effect(
            json!({ "unit": "ms", "value": 2.5 }),
            0.0,
            0.0,
            "mono",
            1.0,
            Value::Null,
        );
        let beats = effect(
            json!({ "unit": "beats", "value": 0.25 }),
            0.0,
            0.0,
            "mono",
            1.0,
            Value::Null,
        );
        let mut millisecond_audio = impulse(130);
        let mut beat_audio = impulse(130);
        process(&mut millisecond_audio, &milliseconds, 120.0).unwrap();
        process(&mut beat_audio, &beats, 120.0).unwrap();
        assert_eq!(
            millisecond_audio.data[0][2], 1.0,
            "2.5 frames rounds half-even"
        );
        assert_eq!(beat_audio.data[0][125], 1.0);
    }

    #[test]
    fn feedback_damping_ping_pong_and_mix_have_distinct_causal_semantics() {
        let _counter = EXECUTED_FRAMES_TEST_LOCK.lock().unwrap();
        let ping_pong = effect(
            json!({ "unit": "ms", "value": 2 }),
            0.5,
            0.0,
            "ping-pong",
            1.0,
            Value::Null,
        );
        let mut audio = impulse(9);
        process(&mut audio, &ping_pong, 120.0).unwrap();
        assert_eq!(audio.data[0][2], 1.0);
        assert_eq!(audio.data[1][4], 0.5);
        assert_eq!(audio.data[0][6], 0.25);

        let damped = effect(
            json!({ "unit": "ms", "value": 2 }),
            0.5,
            1.0,
            "mono",
            1.0,
            Value::Null,
        );
        let mut damped_audio = impulse(7);
        process(&mut damped_audio, &damped, 120.0).unwrap();
        assert!(damped_audio.data[0][4] > 0.0 && damped_audio.data[0][4] < 0.5);

        let dry = effect(
            json!({ "unit": "ms", "value": 2 }),
            1.0,
            0.0,
            "mono",
            0.0,
            Value::Null,
        );
        let mut dry_audio = impulse(7);
        process(&mut dry_audio, &dry, 120.0).unwrap();
        assert_eq!(dry_audio.data[0], impulse(7).data[0]);
        assert_eq!(tail_frames(&dry, 1_000, 120.0).unwrap(), 0);
    }

    #[test]
    fn automatic_and_explicit_tails_are_finite_and_pinned() {
        let _counter = EXECUTED_FRAMES_TEST_LOCK.lock().unwrap();
        let automatic = effect(
            json!({ "unit": "ms", "value": 100 }),
            0.5,
            0.0,
            "mono",
            1.0,
            Value::Null,
        );
        assert_eq!(tail_frames(&automatic, 1_000, 120.0).unwrap(), 2_000);
        let explicit = effect(
            json!({ "unit": "ms", "value": 100 }),
            1.0,
            0.0,
            "mono",
            1.0,
            json!({ "unit": "ms", "value": 350 }),
        );
        assert_eq!(tail_frames(&explicit, 1_000, 120.0).unwrap(), 350);
    }

    #[test]
    fn checkpoint_admission_bounds_promoted_sample_numbers_at_all_rates() {
        let _counter = EXECUTED_FRAMES_TEST_LOCK.lock().unwrap();
        let effect = effect(
            json!({"unit":"ms","value":37.7}),
            0.2,
            0.3,
            "mono",
            0.4,
            json!({"unit":"ms","value":100}),
        );
        let mut exposes_old_bound = false;
        for rate in [44_100, 48_000, 96_000] {
            for gain in [0.013_f32, 1e-30, 1e10] {
                let mut processor = DelayEffectProcessor::new(&effect, rate, 120.0).unwrap();
                let frames = rate as usize / 5;
                let mut input = DecodedAudio {
                    channels: 2,
                    sample_rate: rate,
                    data: (0..2)
                        .map(|channel| {
                            (0..frames)
                                .map(|frame| {
                                    gain * ((frame as f32 * 0.013) + channel as f32 * 0.7).sin()
                                })
                                .collect()
                        })
                        .collect(),
                };
                processor.process_range(&mut input, 0, frames).unwrap();
                let bytes = crate::ir::canonical::canonical_json(&processor.checkpoint())
                    .unwrap()
                    .len();
                assert!(bytes <= checkpoint_state_bytes_bound(&effect, rate, 120.0).unwrap());
                exposes_old_bound |=
                    bytes > processor.config.delay_frames * 2 * 17 + CHECKPOINT_FIXED_BYTES_BOUND;
            }
        }
        assert!(
            exposes_old_bound,
            "ordinary finite PCM must witness the former underestimate"
        );
    }

    #[test]
    fn checkpoint_restores_exact_recurrence_and_rejects_invalid_state() {
        let _counter = EXECUTED_FRAMES_TEST_LOCK.lock().unwrap();
        let effect = effect(
            json!({ "unit": "ms", "value": 13 }),
            0.57,
            0.31,
            "ping-pong",
            0.42,
            json!({ "unit": "ms", "value": 400 }),
        );
        let mut uninterrupted = impulse(701);
        uninterrupted.data[1][29] = -0.25;
        let source = uninterrupted.clone();
        let mut original = DelayEffectProcessor::new(&effect, 1_000, 120.0).unwrap();
        original.process_range(&mut uninterrupted, 0, 257).unwrap();
        let state = original.checkpoint();
        original
            .process_range(&mut uninterrupted, 257, 701)
            .unwrap();

        let mut restored_audio = source;
        let mut restored = DelayEffectProcessor::new(&effect, 1_000, 120.0).unwrap();
        restored.restore_checkpoint(&state).unwrap();
        restored
            .process_range(&mut restored_audio, 257, 701)
            .unwrap();
        assert_eq!(
            &restored_audio.data[0][257..],
            &uninterrupted.data[0][257..]
        );
        assert_eq!(
            &restored_audio.data[1][257..],
            &uninterrupted.data[1][257..]
        );

        for invalid in [
            {
                let mut value = state.clone();
                value["kind"] = json!("delay");
                value
            },
            {
                let mut value = state.clone();
                value["version"] = json!("2");
                value
            },
            {
                let mut value = state.clone();
                value["index"] = json!(13);
                value
            },
            {
                let mut value = state.clone();
                value["left"] = json!([0.0]);
                value
            },
            {
                let mut value = state.clone();
                value["dampLeft"] = json!("not-finite");
                value
            },
        ] {
            assert_eq!(
                DelayEffectProcessor::new(&effect, 1_000, 120.0)
                    .unwrap()
                    .restore_checkpoint(&invalid)
                    .unwrap_err()
                    .code,
                "INVALID_CHECKPOINT"
            );
        }
    }
}
