//! Project-controlled bus stereo width. The optional mono-below split is a causal
//! first-order low-pass on side; high side is the exact complementary residual.

use crate::audio::buffer::DecodedAudio;
use crate::dsp::processor::EffectProcessor;
use crate::error::{EngineError, Result};
use crate::ir::route_control::{RouteParameter, RouteUnit};
use crate::ir::types::WidthIr;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::f64::consts::PI;

#[cfg(test)]
use std::sync::Mutex;

#[cfg(test)]
thread_local! {
    pub(crate) static EXECUTED_FRAMES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
pub(crate) static EXECUTED_FRAMES_TEST_LOCK: Mutex<()> = Mutex::new(());

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CheckpointState {
    kind: String,
    version: String,
    low_side_bits: String,
}

pub(crate) struct WidthProcessor {
    sample_rate: u32,
    amount: RouteParameter,
    alpha: Option<f64>,
    low_side: f64,
    clock_latency: usize,
}

#[cfg(test)]
pub(crate) fn process(audio: &mut DecodedAudio, width: &WidthIr) -> Result<()> {
    process_at(0, audio, width, 0, 0)
}

pub(crate) fn process_at(
    seed: i64,
    audio: &mut DecodedAudio,
    width: &WidthIr,
    absolute_origin: usize,
    latency: usize,
) -> Result<()> {
    let mut processor = WidthProcessor::new(width, audio.sample_rate)?;
    processor.bind_seed(seed)?;
    processor.process_range_at(audio, 0, audio.frames(), absolute_origin, latency)
}

impl WidthProcessor {
    pub(crate) fn control_state_bytes_bound(&self) -> Result<usize> {
        self.amount.control().map_or(Ok(0), |p| p.bytes())
    }

    pub(crate) fn new_seeded(seed: i64, width: &WidthIr, rate: u32) -> Result<Self> {
        let mut result = Self::new(width, rate)?;
        result.bind_seed(seed)?;
        Ok(result)
    }

    pub(crate) fn new(width: &WidthIr, sample_rate: u32) -> Result<Self> {
        if sample_rate == 0 {
            return Err(EngineError::new(
                "INVALID_UNIT_VALUE",
                "width sample rate is invalid",
            ));
        }
        let amount = width.amount.prepare(RouteUnit::Width)?;
        let alpha = width
            .mono_below_hz
            .as_option()
            .map(|frequency| {
                if !frequency.is_finite() || frequency <= 0.0 {
                    return Err(EngineError::new(
                        "INVALID_UNIT_VALUE",
                        "width crossover must be positive and finite",
                    ));
                }
                let cutoff = frequency.clamp(1.0, f64::from(sample_rate) * 0.499);
                let alpha = 1.0 - (-2.0 * PI * cutoff / f64::from(sample_rate)).exp();
                if !alpha.is_finite() {
                    return Err(EngineError::new(
                        "INVALID_UNIT_VALUE",
                        "width crossover coefficient is invalid",
                    ));
                }
                Ok(alpha)
            })
            .transpose()?;
        Ok(Self {
            sample_rate,
            amount,
            alpha,
            low_side: 0.0,
            clock_latency: 0,
        })
    }

    pub(crate) fn with_latency(mut self, latency: usize) -> Self {
        self.clock_latency = latency;
        self
    }

    pub(crate) fn process_range_at(
        &mut self,
        audio: &mut DecodedAudio,
        start: usize,
        end: usize,
        absolute_origin: usize,
        latency: usize,
    ) -> Result<()> {
        if audio.channels != 2
            || audio.data.len() != 2
            || audio.data[0].len() != audio.data[1].len()
            || audio.sample_rate != self.sample_rate
            || start > end
            || end > audio.frames()
            || absolute_origin.checked_add(end).is_none()
        {
            return Err(EngineError::new(
                "INVALID_IR",
                "width range requires aligned in-bounds stereo audio",
            ));
        }
        if self.alpha.is_none() && self.amount.static_value() == Some(1.0) {
            return Ok(());
        }
        #[cfg(test)]
        if self.alpha.is_some() {
            EXECUTED_FRAMES.set(EXECUTED_FRAMES.get() + end - start);
        }
        for frame in start..end {
            let amount = self.amount.at(
                self.sample_rate,
                (absolute_origin + frame).saturating_sub(latency),
            )?;
            // Preserve exact identity, including a constant control at unity.
            if self.alpha.is_none() && amount == 1.0 {
                continue;
            }
            let left = f64::from(audio.data[0][frame]);
            let right = f64::from(audio.data[1][frame]);
            let mid = (left + right) * 0.5;
            let side = (left - right) * 0.5;
            let high_side = if let Some(alpha) = self.alpha {
                self.low_side += alpha * (side - self.low_side);
                side - self.low_side
            } else {
                side
            };
            let retained_side = amount * high_side;
            let output_left = mid + retained_side;
            let output_right = mid - retained_side;
            if !output_left.is_finite() || !output_right.is_finite() || !self.low_side.is_finite() {
                return Err(EngineError::new(
                    "INVALID_UNIT_VALUE",
                    "width output became non-finite",
                ));
            }
            audio.data[0][frame] = output_left as f32;
            audio.data[1][frame] = output_right as f32;
        }
        Ok(())
    }
}

impl EffectProcessor for WidthProcessor {
    fn bind_seed(&mut self, seed: i64) -> Result<()> {
        self.amount.bind_seed(seed)?;
        Ok(())
    }

    fn initialize(&mut self, _absolute_frame: usize) -> Result<()> {
        self.amount.initialize()?;

        self.low_side = 0.0;
        Ok(())
    }
    fn kind(&self) -> &'static str {
        "width"
    }

    fn process_range(&mut self, audio: &mut DecodedAudio, start: usize, end: usize) -> Result<()> {
        self.process_range_at(audio, start, end, 0, self.clock_latency)
    }

    fn checkpoint(&self) -> Value {
        super::prepared_control::checkpoint(
            json!({
                "kind": "width",
                "version": "1",
                "lowSideBits": self.low_side.to_bits().to_string(),
            }),
            [self.amount.control()],
        )
    }

    fn restore_checkpoint(&mut self, value: &Value) -> Result<()> {
        let value = super::prepared_control::restore(value, [self.amount.control_mut()])?;
        let value = &value;
        let state: CheckpointState = serde_json::from_value(value.clone()).map_err(|_| {
            EngineError::new("INVALID_CHECKPOINT", "width checkpoint state is malformed")
        })?;
        if state.kind != "width" || state.version != "1" {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "width checkpoint kind or version is incompatible",
            ));
        }
        let bits = state.low_side_bits.parse::<u64>().map_err(|_| {
            EngineError::new(
                "INVALID_CHECKPOINT",
                "width checkpoint accumulator bits are malformed",
            )
        })?;
        if bits.to_string() != state.low_side_bits {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "width checkpoint accumulator bits are not canonical",
            ));
        }
        let low_side = f64::from_bits(bits);
        if !low_side.is_finite() {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "width checkpoint accumulator must be finite",
            ));
        }
        self.low_side = low_side;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ir::types::NullableFrequencyIr;

    fn stereo(left: Vec<f32>, right: Vec<f32>, sample_rate: u32) -> DecodedAudio {
        DecodedAudio {
            channels: 2,
            sample_rate,
            data: vec![left, right],
        }
    }

    #[test]
    fn identity_mono_and_intermediate_width_are_exact() {
        let source = stereo(vec![0.75, -0.25], vec![-0.25, 0.5], 48_000);
        let mut identity = source.clone();
        process(
            &mut identity,
            &WidthIr {
                amount: 1.0.into(),
                mono_below_hz: NullableFrequencyIr::Null(()),
            },
        )
        .unwrap();
        assert_eq!(identity.data, source.data);

        let mut mono = source.clone();
        process(
            &mut mono,
            &WidthIr {
                amount: 0.0.into(),
                mono_below_hz: NullableFrequencyIr::Null(()),
            },
        )
        .unwrap();
        assert_eq!(mono.data[0], mono.data[1]);
        assert_eq!(mono.data[0], vec![0.25, 0.125]);

        let mut half = stereo(vec![0.75], vec![-0.25], 48_000);
        process(
            &mut half,
            &WidthIr {
                amount: 0.5.into(),
                mono_below_hz: NullableFrequencyIr::Null(()),
            },
        )
        .unwrap();
        assert_eq!(half.data, vec![vec![0.5], vec![0.0]]);
    }

    #[test]
    fn mono_below_removes_low_side_preserves_high_side_and_never_filters_mid() {
        let sample_rate = 48_000;
        let frames = sample_rate as usize;
        let source = |frequency: f64, mid: f64| {
            let side = (0..frames)
                .map(|frame| {
                    (2.0 * PI * frequency * frame as f64 / f64::from(sample_rate)).sin() * 0.25
                })
                .collect::<Vec<_>>();
            stereo(
                side.iter().map(|value| (mid + value) as f32).collect(),
                side.iter().map(|value| (mid - value) as f32).collect(),
                sample_rate,
            )
        };
        let residual_rms = |audio: &DecodedAudio| {
            let sum = (sample_rate as usize / 2..frames)
                .map(|frame| {
                    let side = f64::from(audio.data[0][frame] - audio.data[1][frame]) * 0.5;
                    side * side
                })
                .sum::<f64>();
            (sum / f64::from(sample_rate / 2)).sqrt()
        };
        let config = WidthIr {
            amount: 1.0.into(),
            mono_below_hz: NullableFrequencyIr::Value(1_000.0),
        };
        let mut low = source(100.0, 0.125);
        let mut high = source(8_000.0, 0.125);
        process(&mut low, &config).unwrap();
        process(&mut high, &config).unwrap();
        assert!(residual_rms(&high) > residual_rms(&low) * 8.0);
        for frame in 0..frames {
            let mid = (low.data[0][frame] + low.data[1][frame]) * 0.5;
            assert!((mid - 0.125).abs() < 1.0e-7);
        }
    }

    #[test]
    fn checkpoint_restores_exact_low_side_recurrence_and_rejects_invalid_state() {
        let frames = 24_000;
        let split = 7_337;
        let source = stereo(
            (0..frames)
                .map(|frame| ((frame as f64 * 0.173).sin() * 0.3) as f32)
                .collect(),
            (0..frames)
                .map(|frame| ((frame as f64 * 0.119).cos() * 0.2) as f32)
                .collect(),
            8_000,
        );
        let config = WidthIr {
            amount: 0.63.into(),
            mono_below_hz: NullableFrequencyIr::Value(730.0),
        };
        let mut uninterrupted = source.clone();
        let mut original = WidthProcessor::new(&config, 8_000).unwrap();
        original
            .process_range(&mut uninterrupted, 0, frames)
            .unwrap();

        let mut prefix = source.clone();
        let mut checkpointed = WidthProcessor::new(&config, 8_000).unwrap();
        checkpointed.process_range(&mut prefix, 0, split).unwrap();
        let state = checkpointed.checkpoint();
        let mut resumed_audio = source.clone();
        let mut resumed = WidthProcessor::new(&config, 8_000).unwrap();
        resumed.restore_checkpoint(&state).unwrap();
        resumed
            .process_range(&mut resumed_audio, split, frames)
            .unwrap();
        assert_eq!(
            &resumed_audio.data[0][split..],
            &uninterrupted.data[0][split..]
        );
        assert_eq!(
            &resumed_audio.data[1][split..],
            &uninterrupted.data[1][split..]
        );

        let before = resumed.checkpoint();
        for invalid in [
            json!({ "kind": "other", "version": "1", "lowSideBits": "0" }),
            json!({ "kind": "width", "version": "2", "lowSideBits": "0" }),
            json!({ "kind": "width", "version": "1", "lowSideBits": "01" }),
            json!({
                "kind": "width", "version": "1",
                "lowSideBits": f64::NAN.to_bits().to_string(),
            }),
            json!({ "kind": "width", "version": "1", "lowSideBits": "0", "extra": 1 }),
        ] {
            assert_eq!(
                resumed.restore_checkpoint(&invalid).unwrap_err().code,
                "INVALID_CHECKPOINT"
            );
            assert_eq!(resumed.checkpoint(), before);
        }
    }
}
