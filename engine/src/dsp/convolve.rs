//! Deterministic short direct-FIR convolution for project-scoped graphs.

use super::gain::require_input;
use super::processor::{Inputs, ProcessContext, Processor};
use crate::audio::buffer::{AudioBlock, DecodedAudio};
use crate::error::{EngineError, Result};
use crate::value::unit_value;
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub(crate) const MAX_IMPULSE_FRAMES: usize = 2_048;

fn mix_value(parameters: &Value) -> Result<f32> {
    let mix = unit_value(parameters, "mix", "norm")?;
    if !mix.is_finite() || !(0.0..=1.0).contains(&mix) {
        return Err(EngineError::new(
            "INVALID_UNIT_VALUE",
            "convolution mix must be finite in [0, 1]",
        ));
    }
    Ok(mix as f32)
}

pub(crate) fn tail_frames(parameters: &Value, impulse: &DecodedAudio) -> Result<usize> {
    validate_impulse(impulse)?;
    Ok(if mix_value(parameters)? == 0.0 {
        0
    } else {
        impulse.frames() - 1
    })
}

fn validate_impulse(impulse: &DecodedAudio) -> Result<()> {
    if impulse.frames() == 0 {
        return Err(EngineError::new(
            "INVALID_SAMPLE",
            "convolution impulse must contain at least one frame",
        ));
    }
    if impulse.frames() > MAX_IMPULSE_FRAMES {
        return Err(EngineError::new(
            "RESOURCE_LIMIT",
            format!(
                "convolution impulse has {} frames; version 1 supports at most {MAX_IMPULSE_FRAMES}",
                impulse.frames()
            ),
        ));
    }
    if !matches!(impulse.channels, 1 | 2) {
        return Err(EngineError::new(
            "INVALID_SAMPLE",
            "convolution impulse must be mono or stereo",
        ));
    }
    if impulse.data.len() != impulse.channels
        || impulse
            .data
            .iter()
            .any(|channel| channel.len() != impulse.frames())
    {
        return Err(EngineError::new(
            "INVALID_SAMPLE",
            "convolution impulse channel data is inconsistent",
        ));
    }
    if impulse
        .data
        .iter()
        .flatten()
        .any(|sample| !sample.is_finite())
    {
        return Err(EngineError::new(
            "INVALID_SAMPLE",
            "convolution impulse samples must be finite",
        ));
    }
    Ok(())
}

pub(crate) struct Convolve {
    impulse: DecodedAudio,
    history: [Vec<f32>; 2],
    cursor: usize,
    mix: f32,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ConvolveCheckpoint {
    version: String,
    cursor: usize,
    left_bits: Vec<u32>,
    right_bits: Vec<u32>,
}

impl Convolve {
    pub(crate) fn new(parameters: &Value, impulse: DecodedAudio) -> Result<Self> {
        validate_impulse(&impulse)?;
        let frames = impulse.frames();
        Ok(Self {
            impulse,
            history: [vec![0.0; frames], vec![0.0; frames]],
            cursor: 0,
            mix: mix_value(parameters)?,
        })
    }

    #[cfg(not(feature = "blood"))]
    fn wet_sample(&self, channel: usize) -> Result<f32> {
        let impulse_channel = if self.impulse.channels == 1 {
            0
        } else {
            channel
        };
        let frames = self.impulse.frames();
        let mut sum = 0.0_f64;
        for tap in 0..frames {
            let history_index = (self.cursor + frames - tap) % frames;
            sum += f64::from(self.history[channel][history_index])
                * f64::from(self.impulse.data[impulse_channel][tap]);
        }
        let output = sum as f32;
        if !output.is_finite() {
            return Err(EngineError::new(
                "INVALID_UNIT_VALUE",
                "convolution output became non-finite",
            ));
        }
        Ok(output)
    }
}

impl Processor for Convolve {
    fn prepared_state_bytes_bound(&self) -> Result<usize> {
        super::processor::state_reservation(self.history[0].len(), 66, 1024)
    }

    fn initialize(&mut self, _absolute_frame: usize) -> Result<()> {
        for channel in &mut self.history {
            channel.fill(0.0);
        }
        self.cursor = 0;
        Ok(())
    }
    fn finite_tail_frames(&self) -> usize {
        if self.mix == 0.0 {
            0
        } else {
            self.impulse.frames() - 1
        }
    }
    fn process(
        &mut self,
        ctx: &ProcessContext,
        inputs: Inputs<'_>,
        output: &mut AudioBlock,
    ) -> Result<()> {
        let source = require_input(inputs, 0)?;
        if self.mix == 0.0 {
            output.left[..ctx.frames].copy_from_slice(&source.left[..ctx.frames]);
            output.right[..ctx.frames].copy_from_slice(&source.right[..ctx.frames]);
            return Ok(());
        }
        #[cfg(feature = "blood")]
        {
            let [left, right] = &mut self.history;
            let mut cursor = [self.cursor as u64];
            let result = super::blood::convolve(
                &source.left,
                &source.right,
                &self.impulse.data[0],
                &self.impulse.data[self.impulse.channels - 1],
                self.mix,
                left,
                right,
                &mut cursor,
                &mut output.left[..ctx.frames],
                &mut output.right[..ctx.frames],
            );
            self.cursor = cursor[0] as usize;
            result?;
        }
        #[cfg(not(feature = "blood"))]
        for frame in 0..ctx.frames {
            let dry = [source.left[frame], source.right[frame]];
            self.history[0][self.cursor] = dry[0];
            self.history[1][self.cursor] = dry[1];
            let wet = [self.wet_sample(0)?, self.wet_sample(1)?];
            for channel in 0..2 {
                let sample = if self.mix == 1.0 {
                    wet[channel]
                } else {
                    dry[channel] * (1.0 - self.mix) + wet[channel] * self.mix
                };
                if channel == 0 {
                    output.left[frame] = sample;
                } else {
                    output.right[frame] = sample;
                }
            }
            self.cursor = (self.cursor + 1) % self.impulse.frames();
        }
        Ok(())
    }

    fn checkpoint(&self) -> Result<Option<Value>> {
        Ok(Some(serde_json::to_value(ConvolveCheckpoint {
            version: "1".into(),
            cursor: self.cursor,
            left_bits: self.history[0]
                .iter()
                .map(|sample| sample.to_bits())
                .collect(),
            right_bits: self.history[1]
                .iter()
                .map(|sample| sample.to_bits())
                .collect(),
        })?))
    }

    fn restore_checkpoint(&mut self, state: &Value) -> Result<()> {
        let restored: ConvolveCheckpoint = serde_json::from_value(state.clone()).map_err(|_| {
            EngineError::new(
                "INVALID_CHECKPOINT",
                "convolution checkpoint shape is invalid",
            )
        })?;
        let frames = self.impulse.frames();
        if restored.version != "1"
            || restored.cursor >= frames
            || restored.left_bits.len() != frames
            || restored.right_bits.len() != frames
        {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "convolution checkpoint extent or cursor is incompatible",
            ));
        }
        let left = restored
            .left_bits
            .into_iter()
            .map(f32::from_bits)
            .collect::<Vec<_>>();
        let right = restored
            .right_bits
            .into_iter()
            .map(f32::from_bits)
            .collect::<Vec<_>>();
        if left.iter().chain(&right).any(|sample| !sample.is_finite()) {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "convolution checkpoint contains a non-finite sample",
            ));
        }
        self.cursor = restored.cursor;
        self.history = [left, right];
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::buffer::BLOCK_SIZE;
    use serde_json::json;

    fn parameters(mix: f64) -> Value {
        json!({ "mix": { "unit": "norm", "value": mix } })
    }

    fn impulse(channels: Vec<Vec<f32>>) -> DecodedAudio {
        DecodedAudio {
            channels: channels.len(),
            sample_rate: 48_000,
            data: channels,
        }
    }

    #[test]
    fn prepared_graph_convolution_initialization_clears_history_without_reloading_impulse() {
        let mut processor =
            Convolve::new(&parameters(1.0), impulse(vec![vec![1.0, 0.5, -0.25]])).unwrap();
        let storage = processor.history.each_ref().map(|channel| channel.as_ptr());
        let asset = processor.impulse.data[0].as_ptr();
        let mut source = AudioBlock::new();
        source.left[0] = 1.0;
        source.right[0] = -1.0;
        let mut output = AudioBlock::new();
        processor
            .process(
                &ProcessContext {
                    stochastic: None,
                    sample_rate: 48_000,
                    absolute_frame: 0,
                    frames: 1,
                },
                Inputs::new(std::slice::from_ref(&source), &[0]),
                &mut output,
            )
            .unwrap();
        processor.initialize(48_000 * 90).unwrap();
        source.clear(BLOCK_SIZE);
        output.clear(BLOCK_SIZE);
        processor
            .process(
                &ProcessContext {
                    stochastic: None,
                    sample_rate: 48_000,
                    absolute_frame: 48_000 * 90,
                    frames: 3,
                },
                Inputs::new(std::slice::from_ref(&source), &[0]),
                &mut output,
            )
            .unwrap();
        assert_eq!(&output.left[..3], &[0.0; 3]);
        assert_eq!(&output.right[..3], &[0.0; 3]);
        assert_eq!(
            storage,
            processor.history.each_ref().map(|channel| channel.as_ptr())
        );
        assert_eq!(asset, processor.impulse.data[0].as_ptr());
    }
    #[test]
    fn direct_fir_is_causal_and_mono_impulses_map_to_each_channel() {
        let mut processor =
            Convolve::new(&parameters(1.0), impulse(vec![vec![1.0, 0.5, -0.25]])).unwrap();
        let mut input = AudioBlock::new();
        input.left[..4].copy_from_slice(&[1.0, 2.0, 0.0, 0.0]);
        input.right[..4].copy_from_slice(&[-1.0, -2.0, 0.0, 0.0]);
        let mut output = AudioBlock::new();
        processor
            .process(
                &ProcessContext {
                    stochastic: None,
                    sample_rate: 48_000,
                    absolute_frame: 0,
                    frames: 4,
                },
                Inputs::new(&[input], &[0]),
                &mut output,
            )
            .unwrap();
        assert_eq!(&output.left[..4], &[1.0, 2.5, 0.75, -0.5]);
        assert_eq!(&output.right[..4], &[-1.0, -2.5, -0.75, 0.5]);
    }

    #[test]
    fn stereo_mapping_mix_and_tail_are_exact() {
        let impulse = impulse(vec![vec![1.0, 0.5], vec![0.25, -0.5]]);
        assert_eq!(tail_frames(&parameters(1.0), &impulse).unwrap(), 1);
        assert_eq!(tail_frames(&parameters(0.0), &impulse).unwrap(), 0);
        let mut processor = Convolve::new(&parameters(0.5), impulse).unwrap();
        let mut input = AudioBlock::new();
        input.left[0] = 1.0;
        input.right[0] = 2.0;
        let mut output = AudioBlock::new();
        processor
            .process(
                &ProcessContext {
                    stochastic: None,
                    sample_rate: 48_000,
                    absolute_frame: 0,
                    frames: 2,
                },
                Inputs::new(&[input], &[0]),
                &mut output,
            )
            .unwrap();
        assert_eq!(&output.left[..2], &[1.0, 0.25]);
        assert_eq!(&output.right[..2], &[1.25, -0.5]);
    }

    #[test]
    fn malformed_or_overflowing_impulses_are_structured_errors() {
        let malformed = DecodedAudio {
            channels: 2,
            sample_rate: 48_000,
            data: vec![vec![1.0]],
        };
        assert_eq!(
            Convolve::new(&parameters(1.0), malformed)
                .err()
                .expect("malformed channels must fail")
                .code,
            "INVALID_SAMPLE"
        );

        let mut processor = Convolve::new(&parameters(1.0), impulse(vec![vec![f32::MAX]])).unwrap();
        let mut input = AudioBlock::new();
        input.left[0] = f32::MAX;
        input.right[0] = f32::MAX;
        let mut output = AudioBlock::new();
        let error = processor
            .process(
                &ProcessContext {
                    stochastic: None,
                    sample_rate: 48_000,
                    absolute_frame: 0,
                    frames: 1,
                },
                Inputs::new(&[input], &[0]),
                &mut output,
            )
            .expect_err("overflow must not escape as infinite PCM");
        assert_eq!(error.code, "INVALID_UNIT_VALUE");
    }

    #[test]
    fn checkpoint_restores_exact_history_bits_and_cursor() {
        let impulse = impulse(vec![vec![1.0, 0.5, -0.25]]);
        let mut uninterrupted = Convolve::new(&parameters(1.0), impulse.clone()).unwrap();
        let mut first = AudioBlock::new();
        first.left[..2].copy_from_slice(&[1.0, 2.0]);
        first.right[..2].copy_from_slice(&[-1.0, -2.0]);
        let mut prefix = AudioBlock::new();
        uninterrupted
            .process(
                &ProcessContext {
                    stochastic: None,
                    sample_rate: 48_000,
                    absolute_frame: 0,
                    frames: 2,
                },
                Inputs::new(&[first], &[0]),
                &mut prefix,
            )
            .unwrap();
        let checkpoint = uninterrupted.checkpoint().unwrap().unwrap();
        let mut restored = Convolve::new(&parameters(1.0), impulse).unwrap();
        restored.restore_checkpoint(&checkpoint).unwrap();

        let mut second = AudioBlock::new();
        second.left[..3].copy_from_slice(&[3.0, 0.0, -1.0]);
        second.right[..3].copy_from_slice(&[-3.0, 0.0, 1.0]);
        let mut expected = AudioBlock::new();
        let mut actual = AudioBlock::new();
        let context = ProcessContext {
            stochastic: None,
            sample_rate: 48_000,
            absolute_frame: 2,
            frames: 3,
        };
        uninterrupted
            .process(
                &context,
                Inputs::new(&[second.clone()], &[0]),
                &mut expected,
            )
            .unwrap();
        restored
            .process(&context, Inputs::new(&[second], &[0]), &mut actual)
            .unwrap();
        assert_eq!(&actual.left[..3], &expected.left[..3]);
        assert_eq!(&actual.right[..3], &expected.right[..3]);
    }
}
