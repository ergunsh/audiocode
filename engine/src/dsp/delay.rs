//! Feedback delay line with a one-pole damping filter in the feedback path.
//! A zero-length delay is a pure passthrough that never touches the line.

use super::gain::require_input;
use super::param::ParamSource;
use super::processor::{HistoryStorage, Inputs, ProcessContext, Processor};
use crate::audio::buffer::AudioBlock;
use crate::error::{EngineError, Result};
use crate::value::unit_value;
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DelayCheckpoint {
    kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    motion_hash: Option<String>,
    index: usize,
    damp_l: f32,
    damp_r: f32,
    left: Vec<f32>,
    right: Vec<f32>,
}

pub(crate) struct Delay {
    time_ms: f64,
    time_control: Option<ParamSource>,
    feedback_control: Option<ParamSource>,
    motion_hash: Option<String>,
    tail: usize,
    input_end: Option<usize>,
    feedback: f32,
    damping: f32,
    left: Vec<f32>,
    right: Vec<f32>,
    index: usize,
    damp_l: f32,
    damp_r: f32,
}

impl Delay {
    #[cfg(test)]
    pub(crate) fn new(parameters: &Value, sample_rate: u32) -> Result<Self> {
        Self::with_storage(parameters, sample_rate, HistoryStorage::Checkpoint)
    }

    pub(crate) fn with_storage(
        parameters: &Value,
        sample_rate: u32,
        storage: HistoryStorage,
    ) -> Result<Self> {
        let time = crate::ir::control_bounds::parameter(&parameters["time"], "ms", false)?
            .within(0.0, 60_000.0, false)?;
        let feedback_bounds =
            crate::ir::control_bounds::parameter(&parameters["feedback"], "norm", false)?
                .within(0.0, 1.0, false)?;
        let moving = |name: &str| {
            parameters[name].get("kind").is_some()
                && parameters[name]["control"]["type"] != "constant"
        };
        let time_control = moving("time")
            .then(|| ParamSource::parse(parameters, "time", "ms"))
            .transpose()?;
        let feedback_control = moving("feedback")
            .then(|| ParamSource::parse(parameters, "feedback", "norm"))
            .transpose()?;
        let dynamic = time_control.is_some() || feedback_control.is_some();
        if time_control.is_some() && time.min <= 0.0 {
            return Err(EngineError::new(
                "INVALID_CONTROL",
                "moving graph delay time must stay positive",
            ));
        }
        let time_ms = time.max;
        let feedback = feedback_bounds.max as f32;
        let damping = unit_value(parameters, "damping", "norm")? as f32;
        let raw_length = time_ms / 1000.0 * f64::from(sample_rate);
        let length = if time_control.is_some() {
            raw_length.ceil() as usize + 2
        } else {
            (raw_length.round() as usize).max(1)
        };
        if matches!(storage, HistoryStorage::Checkpoint)
            && super::processor::state_reservation(length, 66, 1024)?
                > super::processor::MAX_CHECKPOINT_STATE_BYTES
        {
            return Err(EngineError::new(
                "RESOURCE_LIMIT",
                "graph delay exceeds checkpoint state capacity",
            ));
        }
        let motion_hash = if dynamic {
            Some(crate::ir::canonical::sha256_prefixed(crate::ir::canonical::canonical_json(&serde_json::json!({"parameters":parameters,"rate":sample_rate,"interpolation":"linear-causal-v1"}))?.as_bytes()))
        } else {
            None
        };
        let tail = moving_tail_frames(parameters, sample_rate)?;
        Ok(Self {
            time_ms,
            time_control,
            feedback_control,
            motion_hash,
            tail,
            input_end: None,
            feedback,
            damping,
            left: vec![0.0; length],
            right: vec![0.0; length],
            index: 0,
            damp_l: 0.0,
            damp_r: 0.0,
        })
    }
}

impl Processor for Delay {
    fn configure_input_end(&mut self, end: Option<usize>) -> Result<()> {
        self.input_end = end;
        Ok(())
    }
    fn finite_tail_frames(&self) -> usize {
        self.tail
    }
    fn prepared_state_bytes_bound(&self) -> Result<usize> {
        super::processor::state_reservation(self.left.len(), size_of::<[f32; 2]>(), 1024)
    }

    fn initialize(&mut self, _absolute_frame: usize) -> Result<()> {
        self.left.fill(0.0);
        self.right.fill(0.0);
        self.index = 0;
        self.damp_l = 0.0;
        self.damp_r = 0.0;
        Ok(())
    }
    fn process(
        &mut self,
        ctx: &ProcessContext,
        inputs: Inputs<'_>,
        output: &mut AudioBlock,
    ) -> Result<()> {
        let source = require_input(inputs, 0)?;
        if self.time_ms == 0.0 && self.time_control.is_none() {
            output.left[..ctx.frames].copy_from_slice(&source.left[..ctx.frames]);
            output.right[..ctx.frames].copy_from_slice(&source.right[..ctx.frames]);
            return Ok(());
        }
        #[cfg(feature = "blood")]
        {
            // After a moving delay's finite tail, neither controls nor history advance.
            let active = match (self.motion_hash.as_ref(), self.input_end) {
                (Some(_), Some(end)) => end
                    .saturating_add(self.tail)
                    .saturating_sub(ctx.absolute_frame)
                    .min(ctx.frames),
                _ => ctx.frames,
            };
            let mut times = [0.0; crate::audio::buffer::BLOCK_SIZE];
            let mut feedback = [self.feedback; crate::audio::buffer::BLOCK_SIZE];
            for i in 0..active {
                if let Some(time) = &self.time_control {
                    times[i] = time.value_at(ctx, i)?;
                }
                if let Some(control) = &self.feedback_control {
                    feedback[i] = control.value_at(ctx, i)? as f32;
                }
            }
            let mut cursor = [self.index as u64];
            let mut damp = [self.damp_l, self.damp_r];
            super::blood::delay(
                &source.left,
                &source.right,
                if self.time_control.is_some() {
                    &times[..active]
                } else {
                    &[]
                },
                ctx.sample_rate.into(),
                &feedback[..active],
                self.damping,
                &mut self.left,
                &mut self.right,
                &mut cursor,
                &mut damp,
                &mut output.left[..active],
                &mut output.right[..active],
            )?;
            self.index = cursor[0] as usize;
            [self.damp_l, self.damp_r] = damp;
            output.left[active..ctx.frames].fill(0.0);
            output.right[active..ctx.frames].fill(0.0);
        }
        #[cfg(not(feature = "blood"))]
        for frame in 0..ctx.frames {
            let absolute = ctx.absolute_frame + frame;
            if self.motion_hash.is_some()
                && self
                    .input_end
                    .is_some_and(|end| absolute >= end.saturating_add(self.tail))
            {
                output.left[frame] = 0.0;
                output.right[frame] = 0.0;
                continue;
            }
            let (delayed_l, delayed_r) = if let Some(time) = &self.time_control {
                let distance = (time.value_at(ctx, frame)? * 0.001 * ctx.sample_rate as f64)
                    .clamp(1.0, (self.left.len() - 2) as f64);
                let read = (self.index as f64 - distance).rem_euclid(self.left.len() as f64);
                let first = read.floor() as usize;
                let next = (first + 1) % self.left.len();
                let fraction = (read - first as f64) as f32;
                (
                    self.left[first] + (self.left[next] - self.left[first]) * fraction,
                    self.right[first] + (self.right[next] - self.right[first]) * fraction,
                )
            } else {
                (self.left[self.index], self.right[self.index])
            };
            let feedback = match &self.feedback_control {
                Some(control) => control.value_at(ctx, frame)? as f32,
                None => self.feedback,
            };
            self.damp_l += (delayed_l - self.damp_l) * (1.0 - self.damping * 0.98);
            self.damp_r += (delayed_r - self.damp_r) * (1.0 - self.damping * 0.98);
            self.left[self.index] = source.left[frame] + self.damp_l * feedback;
            self.right[self.index] = source.right[frame] + self.damp_r * feedback;
            output.left[frame] = delayed_l;
            output.right[frame] = delayed_r;
            self.index = (self.index + 1) % self.left.len();
        }
        Ok(())
    }

    fn checkpoint(&self) -> Result<Option<Value>> {
        Ok(Some(serde_json::to_value(DelayCheckpoint {
            kind: if self.motion_hash.is_some() {
                "delay-motion-v1"
            } else {
                "delay-v1"
            }
            .into(),
            motion_hash: self.motion_hash.clone(),
            index: self.index,
            damp_l: self.damp_l,
            damp_r: self.damp_r,
            left: self.left.clone(),
            right: self.right.clone(),
        })?))
    }

    fn restore_checkpoint(&mut self, state: &Value) -> Result<()> {
        let restored: DelayCheckpoint = serde_json::from_value(state.clone()).map_err(|_| {
            crate::error::EngineError::new(
                "INVALID_CHECKPOINT",
                "delay checkpoint shape is invalid",
            )
        })?;
        if restored.kind
            != if self.motion_hash.is_some() {
                "delay-motion-v1"
            } else {
                "delay-v1"
            }
            || restored.motion_hash != self.motion_hash
            || restored.left.len() != self.left.len()
            || restored.right.len() != self.right.len()
            || restored.index >= self.left.len()
            || !restored.damp_l.is_finite()
            || !restored.damp_r.is_finite()
            || restored.left.iter().any(|value| !value.is_finite())
            || restored.right.iter().any(|value| !value.is_finite())
        {
            return Err(crate::error::EngineError::new(
                "INVALID_CHECKPOINT",
                "delay checkpoint state is incompatible or non-finite",
            ));
        }
        self.index = restored.index;
        self.damp_l = restored.damp_l;
        self.damp_r = restored.damp_r;
        self.left = restored.left;
        self.right = restored.right;
        Ok(())
    }
}

/// Admission uses the actual selected rate, before any graph rings are built.
pub(crate) fn ring_state_bound(
    parameters: &Value,
    rate: u32,
    storage: HistoryStorage,
) -> Result<usize> {
    let time = crate::ir::control_bounds::parameter(&parameters["time"], "ms", false)?
        .within(0.0, 60000.0, false)?
        .max;
    let moving = parameters["time"].get("kind").is_some()
        && parameters["time"]["control"]["type"] != "constant";
    let frames = time / 1000.0 * f64::from(rate);
    let capacity = if moving {
        frames.ceil() as usize + 2
    } else {
        (frames.round() as usize).max(1)
    };
    super::processor::state_reservation(capacity, storage.stereo_frame_bytes(66), 1024)
}

/// Existing static graph delays retain authored-extent behavior. New moving
/// delays expose their finite tail to render and estimate before processing.
pub(crate) fn has_motion(parameters: &Value) -> bool {
    ["time", "feedback"].iter().any(|key| {
        parameters[*key].get("kind").is_some() && parameters[*key]["control"]["type"] != "constant"
    })
}

pub(crate) fn moving_tail_frames(parameters: &Value, sample_rate: u32) -> Result<usize> {
    if !has_motion(parameters) {
        return Ok(0);
    }
    if let Some(tail) = parameters.get("maxTail") {
        let value = crate::value::unit_or_number(tail)
            .ok_or_else(|| EngineError::new("INVALID_UNIT_VALUE", "invalid graph delay tail"))?;
        if !value.is_finite() || !(0.0..=3_600_000.0).contains(&value) {
            return Err(EngineError::new(
                "RESOURCE_LIMIT",
                "graph delay tail exceeds one hour",
            ));
        }
        return Ok(crate::value::round_ties_even(value * 0.001 * sample_rate as f64)? as usize);
    }
    let time = crate::ir::control_bounds::parameter(&parameters["time"], "ms", false)?
        .within(0.0, 60_000.0, false)?
        .max;
    let feedback = crate::ir::control_bounds::parameter(&parameters["feedback"], "norm", false)?
        .within(0.0, 1.0, false)?
        .max;
    if feedback == 1.0 {
        return Err(EngineError::new(
            "UNBOUNDED_EFFECT_TAIL",
            "moving graph delay feedback reaching one requires maxTail",
        ));
    }
    let repeats = if feedback == 0.0 {
        1.0
    } else {
        (1.0e-6f64.ln() / feedback.ln()).ceil().max(1.0)
    };
    let seconds = time * 0.001 * repeats;
    if !seconds.is_finite() || seconds > 3600.0 {
        return Err(EngineError::new(
            "RESOURCE_LIMIT",
            "moving graph delay tail exceeds one hour",
        ));
    }
    Ok(crate::value::round_ties_even(seconds * sample_rate as f64)? as usize)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn zero_time_delay_is_a_pure_passthrough() {
        let parameters = json!({
            "time": { "unit": "ms", "value": 0.0 },
            "feedback": { "unit": "norm", "value": 0.9 },
            "damping": { "unit": "norm", "value": 0.5 },
        });
        let mut delay = Delay::new(&parameters, 48_000).unwrap();
        let mut source = AudioBlock::new();
        source.left[0] = 0.25;
        source.right[0] = -0.5;
        let mut output = AudioBlock::new();
        let ctx = ProcessContext {
            stochastic: None,
            sample_rate: 48_000,
            absolute_frame: 0,
            frames: 4,
        };
        delay
            .process(
                &ctx,
                Inputs::new(std::slice::from_ref(&source), &[0]),
                &mut output,
            )
            .unwrap();
        assert_eq!(output.left[0], 0.25);
        assert_eq!(output.right[0], -0.5);
        assert_eq!(output.left[1], 0.0);
    }
}
