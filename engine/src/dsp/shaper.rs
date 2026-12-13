//! Waveshaping and clipping: `saturate` (drive into tanh) and `clip`
//! (hard clamp or soft tanh ceiling).

use super::gain::require_input;
use super::processor::{Inputs, ProcessContext, Processor};
use crate::audio::buffer::AudioBlock;
use crate::error::{EngineError, Result};
use crate::value::{string_param, unit_value};
use serde_json::Value;

/// The soft-saturation curve, shared by the node graph and the instrument
/// voice so a `drive` means the same thing wherever it is written.
///
/// `amount` scales the drive from nothing, and the result is renormalised by
/// the same drive so the curve stays unity at small signals. At `amount == 0`
/// it is exactly the identity: a bindable drive has to be able to reach zero
/// and mean "no saturation", which the previous `1.0 + amount * 12.0` mapping
/// could not -- it left an undriven saturator boosting by `1/tanh(1)`.
pub(crate) fn soft_saturate(sample: f32, amount: f32) -> f32 {
    let drive = amount * 12.0;
    if drive <= 0.0 {
        return sample;
    }
    (sample * drive).tanh() / drive.tanh()
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum SaturationKind {
    Soft,
    Tape,
    Tube,
    Transistor,
    Fold,
}

impl SaturationKind {
    pub(crate) fn parse(value: &str, allow_fold: bool) -> Result<Self> {
        match value {
            "soft" => Ok(Self::Soft),
            "tape" => Ok(Self::Tape),
            "tube" => Ok(Self::Tube),
            "transistor" => Ok(Self::Transistor),
            "fold" if allow_fold => Ok(Self::Fold),
            _ => Err(EngineError::new(
                "INVALID_EFFECT",
                "unknown distortion kind",
            )),
        }
    }
}

#[cfg(test)]
pub(crate) fn shape_sample(sample: f32, amount: f32, kind: SaturationKind) -> f32 {
    if amount <= 0.0 {
        return sample;
    }
    let drive = amount * 12.0;
    match kind {
        SaturationKind::Soft => soft_saturate(sample, amount),
        SaturationKind::Tape => (sample * drive).atan() / drive.atan(),
        SaturationKind::Tube => {
            let channel_drive = if sample >= 0.0 { drive } else { drive * 0.6 };
            (sample * channel_drive).tanh() / channel_drive.tanh()
        }
        SaturationKind::Transistor => {
            let sample = f64::from(sample);
            let drive = f64::from(drive);
            (sample * (1.0 + drive) / (1.0 + drive * sample.abs())) as f32
        }
        SaturationKind::Fold => {
            let sample = f64::from(sample);
            let threshold = 1.0 / (1.0 + f64::from(drive));
            let phase = (sample.abs() / threshold).rem_euclid(4.0);
            let folded = if phase <= 1.0 {
                phase
            } else if phase <= 3.0 {
                2.0 - phase
            } else {
                phase - 4.0
            };
            (sample.signum() * folded) as f32
        }
    }
}

pub(crate) struct Saturate {
    state: super::graph_nonlinear::GraphShaper,
}
impl Saturate {
    pub(crate) fn new(parameters: &Value) -> Result<Self> {
        Ok(Self {
            state: super::graph_nonlinear::GraphShaper::new(
                super::graph_nonlinear::Transfer::Saturate {
                    amount: unit_value(parameters, "amount", "norm")? as f32,
                    kind: SaturationKind::parse(string_param(parameters, "kind")?, false)?,
                },
            )?,
        })
    }
}
#[cfg(test)]
#[derive(Clone, Copy)]
enum ClipMode {
    Hard,
    Soft,
}
pub(crate) struct Clip {
    state: super::graph_nonlinear::GraphShaper,
}
impl Clip {
    pub(crate) fn new(parameters: &Value) -> Result<Self> {
        let ceiling = 10.0_f32.powf(unit_value(parameters, "ceiling", "dbfs")? as f32 / 20.0);
        let soft = match string_param(parameters, "mode")? {
            "hard" => false,
            "soft" => true,
            _ => return Err(EngineError::new("INVALID_IR", "unknown clip mode")),
        };
        Ok(Self {
            state: super::graph_nonlinear::GraphShaper::new(
                super::graph_nonlinear::Transfer::Clip { ceiling, soft },
            )?,
        })
    }
}
impl Processor for Saturate {
    fn prepared_state_bytes_bound(&self) -> Result<usize> {
        Ok(self.state.prepared_state_bytes_bound())
    }

    fn initialize(&mut self, absolute_frame: usize) -> Result<()> {
        self.state.initialize(absolute_frame);
        Ok(())
    }
    fn process(
        &mut self,
        ctx: &ProcessContext,
        inputs: Inputs<'_>,
        output: &mut AudioBlock,
    ) -> Result<()> {
        let source = require_input(inputs, 0)?;
        output.left[..ctx.frames].copy_from_slice(&source.left[..ctx.frames]);
        output.right[..ctx.frames].copy_from_slice(&source.right[..ctx.frames]);
        self.state.process(
            &mut output.left[..ctx.frames],
            &mut output.right[..ctx.frames],
            ctx.absolute_frame,
        )
    }
    fn configure_input_end(&mut self, end: Option<usize>) -> Result<()> {
        self.state.set_input_end(end)
    }
    fn checkpoint_at(&self, frame: usize) -> Result<Option<Value>> {
        self.state.checkpoint(frame)
    }
    fn restore_checkpoint_at(&mut self, state: &Value, frame: usize) -> Result<()> {
        self.state.restore(state, frame)
    }
}
impl Processor for Clip {
    fn prepared_state_bytes_bound(&self) -> Result<usize> {
        Ok(self.state.prepared_state_bytes_bound())
    }

    fn initialize(&mut self, absolute_frame: usize) -> Result<()> {
        self.state.initialize(absolute_frame);
        Ok(())
    }
    fn process(
        &mut self,
        ctx: &ProcessContext,
        inputs: Inputs<'_>,
        output: &mut AudioBlock,
    ) -> Result<()> {
        let source = require_input(inputs, 0)?;
        output.left[..ctx.frames].copy_from_slice(&source.left[..ctx.frames]);
        output.right[..ctx.frames].copy_from_slice(&source.right[..ctx.frames]);
        self.state.process(
            &mut output.left[..ctx.frames],
            &mut output.right[..ctx.frames],
            ctx.absolute_frame,
        )
    }
    fn configure_input_end(&mut self, end: Option<usize>) -> Result<()> {
        self.state.set_input_end(end)
    }
    fn checkpoint_at(&self, frame: usize) -> Result<Option<Value>> {
        self.state.checkpoint(frame)
    }
    fn restore_checkpoint_at(&mut self, state: &Value, frame: usize) -> Result<()> {
        self.state.restore(state, frame)
    }
}
#[cfg(test)]
fn clip_sample(value: f32, ceiling: f32, mode: ClipMode) -> f32 {
    match mode {
        ClipMode::Soft => (value / ceiling).tanh() * ceiling,
        ClipMode::Hard => value.clamp(-ceiling, ceiling),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hard_clip_clamps_exactly_at_ceiling() {
        assert_eq!(clip_sample(2.0, 1.0, ClipMode::Hard), 1.0);
        assert_eq!(clip_sample(-2.0, 1.0, ClipMode::Hard), -1.0);
        assert_eq!(clip_sample(0.5, 1.0, ClipMode::Hard), 0.5);
    }

    #[test]
    fn soft_clip_approaches_but_never_reaches_ceiling() {
        let clipped = clip_sample(2.0, 1.0, ClipMode::Soft);
        assert!(clipped < 1.0);
        assert!((clipped - 2.0_f32.tanh()).abs() < 1e-6);
    }

    #[test]
    fn every_saturation_kind_is_finite_distinct_and_has_its_declared_symmetry() {
        let kinds = [
            SaturationKind::Soft,
            SaturationKind::Tape,
            SaturationKind::Tube,
            SaturationKind::Transistor,
            SaturationKind::Fold,
        ];
        for kind in kinds {
            for sample in [-100.0, -1.0, -0.25, 0.0, 0.25, 1.0, 100.0] {
                let shaped = shape_sample(sample, 0.7, kind);
                assert!(shaped.is_finite());
                assert!(shaped.abs() <= 12.0);
                assert_eq!(shape_sample(sample, 0.0, kind), sample);
            }
            for sample in [f32::MIN, f32::MAX] {
                assert!(shape_sample(sample, 0.7, kind).is_finite());
            }
        }
        let signatures = kinds.map(|kind| {
            (
                shape_sample(-0.25, 0.7, kind),
                shape_sample(0.25, 0.7, kind),
            )
        });
        for left in 0..signatures.len() {
            for right in left + 1..signatures.len() {
                assert_ne!(signatures[left], signatures[right]);
            }
        }
        for kind in [
            SaturationKind::Soft,
            SaturationKind::Tape,
            SaturationKind::Transistor,
            SaturationKind::Fold,
        ] {
            assert_eq!(
                shape_sample(-0.25, 0.7, kind),
                -shape_sample(0.25, 0.7, kind)
            );
        }
        assert_ne!(
            shape_sample(-0.25, 0.7, SaturationKind::Tube),
            -shape_sample(0.25, 0.7, SaturationKind::Tube)
        );
    }
}
