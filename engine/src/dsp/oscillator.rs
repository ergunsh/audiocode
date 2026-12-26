//! Graph oscillator owner; sine retains primitive-1 arithmetic.

use super::bandlimited;
#[cfg(not(feature = "blood"))]
use super::bandlimited::Shape;
use super::param::ParamSource;
use super::processor::{Inputs, ProcessContext, Processor};
use crate::audio::buffer::AudioBlock;
use crate::error::{EngineError, Result};
use crate::value::string_param;
use serde::{Deserialize, Serialize};
use serde_json::Value;
#[cfg(not(feature = "blood"))]
use std::f32::consts::TAU;

#[derive(Clone, Copy)]
enum Wave {
    Sine = 0,
    Saw = 1,
    Square = 2,
    Triangle = 3,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OscillatorCheckpoint {
    kind: String,
    phase_bits: u64,
}

pub(crate) struct Oscillator {
    wave: Wave,
    frequency: ParamSource,
    sample_rate: u32,
    width: ParamSource,
    antialias: bool,
    phase: f64,
    weights: Option<Box<[f64]>>,
}

impl Oscillator {
    pub(crate) fn new(parameters: &Value, sample_rate: u32) -> Result<Self> {
        let frequency = ParamSource::parse(parameters, "frequency", "hz")?;
        let wave = match string_param(parameters, "wave")? {
            "sine" => Wave::Sine,
            "saw" => Wave::Saw,
            "square" => Wave::Square,
            "triangle" => Wave::Triangle,
            other => {
                return Err(EngineError::new(
                    "INVALID_IR",
                    format!("unknown waveform: {other}"),
                ));
            }
        };
        let width = if parameters.get("width").is_some() {
            ParamSource::parse(parameters, "width", "norm")?
        } else {
            ParamSource::Literal(0.5)
        };
        let antialias = parameters
            .get("antialias")
            .and_then(Value::as_bool)
            .ok_or_else(|| {
                EngineError::new("INVALID_IR", "oscillator antialias must be boolean")
            })?;
        let weights = match (&frequency, wave, antialias) {
            (ParamSource::Literal(value), Wave::Saw | Wave::Square | Wave::Triangle, true) => Some(
                bandlimited::prepare_weights((*value / f64::from(sample_rate)).clamp(0.0, 0.49)),
            ),
            _ => None,
        };
        Ok(Self {
            wave,
            frequency,
            sample_rate,
            width,
            antialias,
            weights,
            phase: 0.0,
        })
    }
}

impl Processor for Oscillator {
    fn prepared_state_bytes_bound(&self) -> Result<usize> {
        Ok(1024)
    }

    fn initialize(&mut self, _absolute_frame: usize) -> Result<()> {
        self.phase = 0.0;
        Ok(())
    }
    fn process(
        &mut self,
        ctx: &ProcessContext,
        _inputs: Inputs<'_>,
        output: &mut AudioBlock,
    ) -> Result<()> {
        #[cfg(feature = "blood")]
        {
            let mut frequency = [0.0; crate::audio::buffer::BLOCK_SIZE];
            let mut width = [0.0; crate::audio::buffer::BLOCK_SIZE];
            for i in 0..ctx.frames {
                frequency[i] = self.frequency.value_at(ctx, i)?;
                width[i] = self.width.value_at(ctx, i)?;
                if !(0.0..=1.0).contains(&width[i]) {
                    return Err(EngineError::new(
                        "INVALID_CONTROL",
                        "square width must stay within 0..=1",
                    ));
                }
            }
            super::blood::oscillator(
                self.wave as u32,
                u32::from(self.antialias),
                self.sample_rate.into(),
                &frequency[..ctx.frames],
                &width[..ctx.frames],
                self.weights.as_deref().unwrap_or_default(),
                std::slice::from_mut(&mut self.phase),
                &mut output.left[..ctx.frames],
                &mut output.right[..ctx.frames],
            )?;
        }
        #[cfg(not(feature = "blood"))]
        for index in 0..ctx.frames {
            let increment = (self.frequency.value_at(ctx, index)? / f64::from(self.sample_rate))
                .clamp(0.0, 0.49);
            let width = self.width.value_at(ctx, index)?;
            if !width.is_finite() || !(0.0..=1.0).contains(&width) {
                return Err(EngineError::new(
                    "INVALID_CONTROL",
                    "square width must stay within 0..=1",
                ));
            }
            let p = self.phase as f32;
            let value = match self.wave {
                Wave::Sine => (TAU * p).sin(),
                Wave::Saw => bandlimited::sample_prepared(
                    Shape::Saw,
                    self.phase,
                    increment,
                    width,
                    self.antialias,
                    self.weights.as_deref(),
                ),
                Wave::Square => bandlimited::sample_prepared(
                    Shape::Square,
                    self.phase,
                    increment,
                    width,
                    self.antialias,
                    self.weights.as_deref(),
                ),
                Wave::Triangle => bandlimited::sample_prepared(
                    Shape::Triangle,
                    self.phase,
                    increment,
                    width,
                    self.antialias,
                    self.weights.as_deref(),
                ),
            };
            output.left[index] = value;
            output.right[index] = value;
            self.phase = (self.phase + increment).fract();
        }
        Ok(())
    }

    fn checkpoint(&self) -> Result<Option<Value>> {
        Ok(Some(serde_json::to_value(OscillatorCheckpoint {
            kind: "oscillator-v2".into(),
            phase_bits: self.phase.to_bits(),
        })?))
    }

    fn restore_checkpoint(&mut self, state: &Value) -> Result<()> {
        let restored: OscillatorCheckpoint =
            serde_json::from_value(state.clone()).map_err(|_| {
                EngineError::new(
                    "INVALID_CHECKPOINT",
                    "oscillator checkpoint shape is invalid",
                )
            })?;
        let phase = f64::from_bits(restored.phase_bits);
        if restored.kind != "oscillator-v2"
            || !phase.is_finite()
            || phase.is_sign_negative()
            || phase >= 1.0
        {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "oscillator checkpoint phase is incompatible",
            ));
        }
        self.phase = phase;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn graph_phase_is_exact_through_serialized_storage_and_refusal_is_atomic() {
        let parameters = serde_json::json!({"wave":"saw", "frequency":{"unit":"hz", "value":10000}, "antialias":true});
        let mut source = Oscillator::new(&parameters, 48000).unwrap();
        // The old decimal field 0.9559335882853051 parses one bit higher with
        // this toolchain's serde_json. Integer bits preserve the actual phase.
        source.phase = f64::from_bits(0x3fee9702095aaa82);
        let encoded = serde_json::to_vec(&source.checkpoint().unwrap().unwrap()).unwrap();
        let value: Value = serde_json::from_slice(&encoded).unwrap();
        let mut restored = Oscillator::new(&parameters, 48000).unwrap();
        restored.restore_checkpoint(&value).unwrap();
        assert_eq!(restored.phase.to_bits(), source.phase.to_bits());
        for bits in [
            1.0_f64.to_bits(),
            (-0.0_f64).to_bits(),
            f64::NAN.to_bits(),
            f64::INFINITY.to_bits(),
        ] {
            let mut invalid = value.clone();
            invalid["phaseBits"] = serde_json::json!(bits);
            assert_eq!(
                restored.restore_checkpoint(&invalid).unwrap_err().code,
                "INVALID_CHECKPOINT"
            );
            assert_eq!(restored.phase.to_bits(), source.phase.to_bits());
        }
        let mut legacy = value;
        legacy["kind"] = serde_json::json!("oscillator-v1");
        assert_eq!(
            restored.restore_checkpoint(&legacy).unwrap_err().code,
            "INVALID_CHECKPOINT"
        );
        assert_eq!(restored.phase.to_bits(), source.phase.to_bits());
    }
}
