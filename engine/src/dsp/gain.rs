//! Amplitude and routing primitives: gain, mix, multiply, scalar multiply,
//! and constant-power/linear pan. None of these carry state between blocks.

use super::param::ParamSource;
use super::processor::{Inputs, ProcessContext, Processor};
use crate::audio::buffer::AudioBlock;
use crate::error::{EngineError, Result};
use crate::value::{finite_number, string_param};
use serde_json::Value;
#[cfg(not(feature = "blood"))]
use std::f32::consts::PI;

// Blood broadcasts a single value over a block. Controls must still be
// evaluated once per frame, in order, even when they happen to be constant.
#[cfg(feature = "blood")]
fn with_routing_param(
    param: &ParamSource,
    ctx: &ProcessContext,
    process: impl FnOnce(&[f32]) -> Result<()>,
) -> Result<()> {
    match param {
        ParamSource::Literal(value) => process(&[*value as f32]),
        ParamSource::Control(_) => {
            let values = super::blood::controls(ctx.frames, |i| param.value_at(ctx, i))?;
            process(&values[..ctx.frames])
        }
    }
}

pub(crate) struct Gain {
    amount: ParamSource,
}

impl Gain {
    pub(crate) fn new(parameters: &Value) -> Result<Self> {
        Ok(Self {
            amount: ParamSource::parse(parameters, "amount", "db-gain")?,
        })
    }
}

impl Processor for Gain {
    fn prepared_state_bytes_bound(&self) -> Result<usize> {
        Ok(0)
    }

    fn initialize(&mut self, _absolute_frame: usize) -> Result<()> {
        Ok(())
    }
    fn process(
        &mut self,
        ctx: &ProcessContext,
        inputs: Inputs<'_>,
        output: &mut AudioBlock,
    ) -> Result<()> {
        let source = require_input(inputs, 0)?;
        #[cfg(feature = "blood")]
        with_routing_param(&self.amount, ctx, |values| {
            super::blood::gain(
                &source.left,
                &source.right,
                values,
                &mut output.left[..ctx.frames],
                &mut output.right[..ctx.frames],
            )
        })?;
        #[cfg(not(feature = "blood"))]
        for frame in 0..ctx.frames {
            let scalar = 10.0_f32.powf(self.amount.value_at(ctx, frame)? as f32 / 20.0);
            output.left[frame] = source.left[frame] * scalar;
            output.right[frame] = source.right[frame] * scalar;
        }
        Ok(())
    }
}

pub(crate) struct Mix;

impl Mix {
    pub(crate) fn new() -> Self {
        Self
    }
}

impl Processor for Mix {
    fn prepared_state_bytes_bound(&self) -> Result<usize> {
        Ok(0)
    }

    fn initialize(&mut self, _absolute_frame: usize) -> Result<()> {
        Ok(())
    }
    fn process(
        &mut self,
        ctx: &ProcessContext,
        inputs: Inputs<'_>,
        output: &mut AudioBlock,
    ) -> Result<()> {
        for source in inputs.iter() {
            #[cfg(feature = "blood")]
            {
                super::blood::mix(
                    &source.left,
                    &source.right,
                    &mut output.left[..ctx.frames],
                    &mut output.right[..ctx.frames],
                )?;
            }
            #[cfg(not(feature = "blood"))]
            for frame in 0..ctx.frames {
                output.left[frame] += source.left[frame];
                output.right[frame] += source.right[frame];
            }
        }
        Ok(())
    }
}

pub(crate) struct Multiply;

impl Multiply {
    pub(crate) fn new() -> Self {
        Self
    }
}

impl Processor for Multiply {
    fn prepared_state_bytes_bound(&self) -> Result<usize> {
        Ok(0)
    }

    fn initialize(&mut self, _absolute_frame: usize) -> Result<()> {
        Ok(())
    }
    fn process(
        &mut self,
        ctx: &ProcessContext,
        inputs: Inputs<'_>,
        output: &mut AudioBlock,
    ) -> Result<()> {
        let a = require_input(inputs, 0)?;
        let b = require_input(inputs, 1)?;
        #[cfg(feature = "blood")]
        {
            super::blood::multiply(
                &a.left,
                &a.right,
                &b.left,
                &b.right,
                &mut output.left[..ctx.frames],
                &mut output.right[..ctx.frames],
            )?;
        }
        #[cfg(not(feature = "blood"))]
        for frame in 0..ctx.frames {
            output.left[frame] = a.left[frame] * b.left[frame];
            output.right[frame] = a.right[frame] * b.right[frame];
        }
        Ok(())
    }
}

pub(crate) struct MultiplyScalar {
    value: f32,
}

impl MultiplyScalar {
    pub(crate) fn new(parameters: &Value) -> Result<Self> {
        Ok(Self {
            value: finite_number(parameters, "value")? as f32,
        })
    }
}

impl Processor for MultiplyScalar {
    fn prepared_state_bytes_bound(&self) -> Result<usize> {
        Ok(0)
    }

    fn initialize(&mut self, _absolute_frame: usize) -> Result<()> {
        Ok(())
    }
    fn process(
        &mut self,
        ctx: &ProcessContext,
        inputs: Inputs<'_>,
        output: &mut AudioBlock,
    ) -> Result<()> {
        let source = require_input(inputs, 0)?;
        #[cfg(feature = "blood")]
        {
            super::blood::scale(
                &source.left,
                &source.right,
                self.value,
                &mut output.left[..ctx.frames],
                &mut output.right[..ctx.frames],
            )?;
        }
        #[cfg(not(feature = "blood"))]
        for frame in 0..ctx.frames {
            output.left[frame] = source.left[frame] * self.value;
            output.right[frame] = source.right[frame] * self.value;
        }
        Ok(())
    }
}

pub(crate) struct Pan {
    position: ParamSource,
    law: String,
}

impl Pan {
    pub(crate) fn new(parameters: &Value) -> Result<Self> {
        let position = ParamSource::parse(parameters, "position", "bipolar")?;
        let law = string_param(parameters, "law")?;
        if !matches!(law, "linear" | "equal-power") {
            return Err(EngineError::new("INVALID_IR", "unknown pan law"));
        }
        Ok(Self {
            position,
            law: law.to_owned(),
        })
    }
}

impl Processor for Pan {
    fn prepared_state_bytes_bound(&self) -> Result<usize> {
        Ok(0)
    }

    fn initialize(&mut self, _absolute_frame: usize) -> Result<()> {
        Ok(())
    }
    fn process(
        &mut self,
        ctx: &ProcessContext,
        inputs: Inputs<'_>,
        output: &mut AudioBlock,
    ) -> Result<()> {
        let source = require_input(inputs, 0)?;
        #[cfg(feature = "blood")]
        with_routing_param(&self.position, ctx, |values| {
            super::blood::pan(
                &source.left,
                &source.right,
                values,
                u32::from(self.law == "linear"),
                &mut output.left[..ctx.frames],
                &mut output.right[..ctx.frames],
            )
        })?;
        #[cfg(not(feature = "blood"))]
        for frame in 0..ctx.frames {
            let position = self.position.value_at(ctx, frame)?.clamp(-1.0, 1.0) as f32;
            let (left_gain, right_gain) = if self.law == "linear" {
                ((1.0 - position) * 0.5, (1.0 + position) * 0.5)
            } else {
                let angle = (position + 1.0) * PI / 4.0;
                (angle.cos(), angle.sin())
            };
            let mono = (source.left[frame] + source.right[frame]) * 0.5;
            output.left[frame] = mono * left_gain;
            output.right[frame] = mono * right_gain;
        }
        Ok(())
    }
}

pub(super) fn require_input<'a>(inputs: Inputs<'a>, slot: usize) -> Result<&'a AudioBlock> {
    inputs
        .get(slot)
        .ok_or_else(|| EngineError::new("INVALID_IR", format!("missing input {slot}")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ir::control::control_json;
    use serde_json::json;

    /// Pans a unity mono source and returns the (left, right) pair per frame.
    /// A modulated position is a per-sample value now, so these assert on
    /// rendered output rather than on gains precomputed at construction.
    fn panned(parameters: Value, frames: usize) -> Vec<(f32, f32)> {
        let mut source = AudioBlock::new();
        source.left[..frames].fill(1.0);
        source.right[..frames].fill(1.0);
        let previous = [source];
        let mut pan = Pan::new(&parameters).unwrap();
        let mut output = AudioBlock::new();
        let ctx = ProcessContext {
            stochastic: None,
            sample_rate: 48_000,
            absolute_frame: 0,
            frames,
        };
        pan.process(&ctx, Inputs::new(&previous, &[0]), &mut output)
            .unwrap();
        (0..frames)
            .map(|frame| (output.left[frame], output.right[frame]))
            .collect()
    }

    #[test]
    fn hard_left_pan_silences_the_right_channel() {
        for law in ["equal-power", "linear"] {
            let frames = panned(
                json!({ "position": { "unit": "bipolar", "value": -1.0 }, "law": law }),
                4,
            );
            for (left, right) in frames {
                assert!((left - 1.0).abs() < 1e-6, "{law} left");
                assert!(right.abs() < 1e-6, "{law} right");
            }
        }
    }

    #[test]
    fn center_pan_is_unity_on_both_channels_for_linear_law() {
        for (left, right) in panned(
            json!({ "position": { "unit": "bipolar", "value": 0.0 }, "law": "linear" }),
            4,
        ) {
            assert_eq!(left, 0.5);
            assert_eq!(right, 0.5);
        }
    }

    #[test]
    fn a_modulated_position_pans_within_one_block() {
        // A saw LFO at 1 Hz sweeps bipolar -1..1 over 48000 frames, so the
        // first sample is hard left and the position rises from there.
        let sweep = control_json(
            "lfo",
            "bipolar",
            "project",
            json!({ "shape": "saw", "rate": { "unit": "hz", "value": 1.0 } }),
            vec![],
        );
        let frames = panned(
            json!({ "position": { "kind": "control-v1", "control": sweep }, "law": "linear" }),
            512,
        );
        assert_eq!(frames[0], (1.0, 0.0));
        for pair in frames.windows(2) {
            assert!(pair[1].0 < pair[0].0, "left channel must fall as it pans");
            assert!(pair[1].1 > pair[0].1, "right channel must rise as it pans");
        }
    }

    #[test]
    fn a_modulated_gain_is_applied_per_sample() {
        // norm(1) held constant through a control is still 0 dB of gain.
        let unity = control_json(
            "constant",
            "db-gain",
            "project",
            json!({ "value": { "unit": "db-gain", "value": -6.0 } }),
            vec![],
        );
        let mut source = AudioBlock::new();
        source.left[..4].fill(1.0);
        source.right[..4].fill(1.0);
        let previous = [source];
        let mut gain =
            Gain::new(&json!({ "amount": { "kind": "control-v1", "control": unity } })).unwrap();
        let mut output = AudioBlock::new();
        let ctx = ProcessContext {
            stochastic: None,
            sample_rate: 48_000,
            absolute_frame: 0,
            frames: 4,
        };
        gain.process(&ctx, Inputs::new(&previous, &[0]), &mut output)
            .unwrap();
        for frame in 0..4 {
            assert!((output.left[frame] - 0.501_187_2).abs() < 1e-6);
        }
    }
}
