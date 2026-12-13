//! Ordered checkpoint processor for a direct authored master-effect chain.
//! Each stage retains its own native processor state and half-open response
//! boundary while the composite exposes one atomic checkpoint record.

use crate::audio::buffer::DecodedAudio;
use crate::dsp::delay_effect::DelayEffectProcessor;
use crate::dsp::eq::EqEffectProcessor;
use crate::dsp::processor::EffectProcessor;
use crate::dsp::reverb::ReverbEffectProcessor;
use crate::error::{EngineError, Result};
use crate::ir::types::EffectIr;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Clone)]
pub(crate) struct EffectChainStageSpec {
    pub(crate) effect: EffectIr,
    pub(crate) tempo_bpm: Option<f64>,
}

struct EffectChainStage {
    spec: EffectChainStageSpec,
    active_end: usize,
    processor: Box<dyn EffectProcessor>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StageCheckpoint {
    stage_index: usize,
    processor_kind: String,
    effect_structural_hash: String,
    state: Value,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CheckpointState {
    kind: String,
    version: String,
    stages: Vec<StageCheckpoint>,
}

pub(crate) struct EffectChainProcessor {
    seed: Option<i64>,
    sample_rate: u32,
    stages: Vec<EffectChainStage>,
    tail_frames: usize,
}

fn new_stage_processor(
    spec: &EffectChainStageSpec,
    sample_rate: u32,
) -> Result<Box<dyn EffectProcessor>> {
    match &spec.effect {
        EffectIr::Delay(_) => Ok(Box::new(DelayEffectProcessor::new(
            &spec.effect,
            sample_rate,
            spec.tempo_bpm,
        )?)),
        EffectIr::Eq { .. } => Ok(Box::new(EqEffectProcessor::new(&spec.effect, sample_rate)?)),
        EffectIr::Reverb(_) => Ok(Box::new(ReverbEffectProcessor::new(
            &spec.effect,
            sample_rate,
        )?)),
        _ => Err(EngineError::new(
            "INVALID_IR",
            "authored checkpoint chain contains an unsupported processor",
        )),
    }
}

impl EffectChainProcessor {
    pub(crate) fn new(
        specs: Vec<EffectChainStageSpec>,
        sample_rate: u32,
        input_active_end: usize,
    ) -> Result<Self> {
        if specs.len() < 2 {
            return Err(EngineError::new(
                "INVALID_IR",
                "authored checkpoint chain requires at least two effects",
            ));
        }
        let mut active_end = input_active_end;
        let mut stages = Vec::with_capacity(specs.len());
        for spec in specs {
            let processor = new_stage_processor(&spec, sample_rate)?;
            active_end = active_end
                .checked_add(processor.tail_frames())
                .ok_or_else(|| {
                    EngineError::new("RESOURCE_LIMIT", "processor extent is too large")
                })?;
            stages.push(EffectChainStage {
                spec,
                active_end,
                processor,
            });
        }
        Ok(Self {
            seed: None,
            sample_rate,
            stages,
            tail_frames: active_end - input_active_end,
        })
    }
}

impl EffectProcessor for EffectChainProcessor {
    fn bind_seed(&mut self, seed: i64) -> Result<()> {
        for stage in &mut self.stages {
            stage.processor.bind_seed(seed)?;
        }
        self.seed = Some(seed);
        Ok(())
    }

    fn initialize(&mut self, absolute_frame: usize) -> Result<()> {
        for stage in &mut self.stages {
            stage.processor.initialize(absolute_frame)?;
        }
        Ok(())
    }
    fn kind(&self) -> &'static str {
        "effect-chain"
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
        if start > end || end > audio.frames() || audio.sample_rate != self.sample_rate {
            return Err(EngineError::new(
                "INVALID_IR",
                "authored effect-chain range or sample rate is incompatible",
            ));
        }
        for stage in &mut self.stages {
            stage.processor.process_range_at(
                audio,
                start,
                end,
                physical_origin,
                upstream_latency,
            )?;
            let clear_from = stage
                .active_end
                .saturating_sub(physical_origin)
                .max(start)
                .min(end);
            for channel in &mut audio.data {
                channel[clear_from..end].fill(0.0);
            }
        }
        Ok(())
    }

    fn checkpoint(&self) -> Value {
        json!({
            "kind": "effect-chain",
            "version": "1",
            "stages": self.stages.iter().enumerate().map(|(stage_index, stage)| StageCheckpoint {
                stage_index,
                processor_kind: stage.processor.kind().into(),
                effect_structural_hash: stage.spec.effect.structural_hash().into(),
                state: stage.processor.checkpoint(),
            }).collect::<Vec<_>>(),
        })
    }

    fn restore_checkpoint(&mut self, value: &Value) -> Result<()> {
        let state: CheckpointState = serde_json::from_value(value.clone()).map_err(|_| {
            EngineError::new(
                "INVALID_CHECKPOINT",
                "authored effect-chain checkpoint state is malformed",
            )
        })?;
        if state.kind != "effect-chain" || state.version != "1" {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "authored effect-chain checkpoint kind or version is incompatible",
            ));
        }
        if state.stages.len() != self.stages.len()
            || state.stages.iter().zip(&self.stages).enumerate().any(
                |(index, (checkpoint, stage))| {
                    checkpoint.stage_index != index
                        || checkpoint.processor_kind != stage.processor.kind()
                        || checkpoint.effect_structural_hash != stage.spec.effect.structural_hash()
                },
            )
        {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "authored effect-chain checkpoint stage linkage is incompatible",
            ));
        }

        let mut restored = Vec::with_capacity(self.stages.len());
        for (checkpoint, stage) in state.stages.into_iter().zip(&self.stages) {
            let mut processor = new_stage_processor(&stage.spec, self.sample_rate)?;
            if let Some(seed) = self.seed {
                processor.bind_seed(seed)?;
            }
            processor.restore_checkpoint(&checkpoint.state)?;
            restored.push(processor);
        }
        for (stage, processor) in self.stages.iter_mut().zip(restored) {
            stage.processor = processor;
        }
        Ok(())
    }

    fn tail_frames(&self) -> usize {
        self.tail_frames
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ir::types::{DelayEffectIr, EqBandIr, ReverbEffectIr};
    use serde_json::json;

    fn specs() -> Vec<EffectChainStageSpec> {
        vec![
            EffectChainStageSpec {
                effect: EffectIr::Delay(Box::new(DelayEffectIr {
                    clock: None,
                    id: "echo".into(),
                    time: json!({ "unit": "ms", "value": 31 }),
                    feedback: json!({ "unit": "norm", "value": 0.42 }),
                    damping: json!({ "unit": "norm", "value": 0.24 }),
                    stereo: "ping-pong".into(),
                    mix: json!({ "unit": "norm", "value": 0.35 }),
                    max_tail: json!({ "unit": "ms", "value": 350 }),
                    structural_hash: "delay-hash".into(),
                })),
                tempo_bpm: Some(120.0),
            },
            EffectChainStageSpec {
                effect: EffectIr::Eq {
                    id: "tone".into(),
                    bands: vec![EqBandIr::Peak {
                        frequency: json!({ "unit": "hz", "value": 1400 }),
                        gain: json!({ "unit": "db-gain", "value": -2 }),
                        q: json!({ "unit": "q", "value": 1.2 }),
                    }],
                    structural_hash: "eq-hash".into(),
                },
                tempo_bpm: None,
            },
            EffectChainStageSpec {
                effect: EffectIr::Reverb(Box::new(ReverbEffectIr {
                    id: "room".into(),
                    size: json!({ "unit": "norm", "value": 0.55 }),
                    decay: json!({ "unit": "ms", "value": 600 }),
                    damping: json!({ "unit": "norm", "value": 0.4 }),
                    predelay: json!({ "unit": "ms", "value": 11 }),
                    mix: json!({ "unit": "norm", "value": 0.3 }),
                    max_tail: json!({ "unit": "ms", "value": 450 }),
                    structural_hash: "reverb-hash".into(),
                })),
                tempo_bpm: None,
            },
        ]
    }

    fn source() -> DecodedAudio {
        let frames = 24_000;
        let left = (0..frames)
            .map(|frame| ((frame as f64 * 0.173).sin() * 0.25) as f32)
            .collect::<Vec<_>>();
        let mut right = left.clone();
        right.rotate_left(19);
        DecodedAudio {
            channels: 2,
            sample_rate: 8_000,
            data: vec![left, right],
        }
    }

    #[test]
    fn checkpoint_restores_every_stage_atomically_and_preserves_exact_suffix() {
        let split = 7_337;
        let mut uninterrupted = source();
        let original_source = uninterrupted.clone();
        let mut original = EffectChainProcessor::new(specs(), 8_000, 16_000).unwrap();
        original
            .process_range(&mut uninterrupted, 0, split)
            .unwrap();
        let state = original.checkpoint();
        original
            .process_range(&mut uninterrupted, split, 24_000)
            .unwrap();

        let mut restored_audio = original_source;
        let mut restored = EffectChainProcessor::new(specs(), 8_000, 16_000).unwrap();
        restored.restore_checkpoint(&state).unwrap();
        restored
            .process_range(&mut restored_audio, split, 24_000)
            .unwrap();
        assert_eq!(
            &restored_audio.data[0][split..],
            &uninterrupted.data[0][split..]
        );
        assert_eq!(
            &restored_audio.data[1][split..],
            &uninterrupted.data[1][split..]
        );

        for invalid in [
            {
                let mut value = state.clone();
                value["kind"] = json!("eq-effect");
                value
            },
            {
                let mut value = state.clone();
                value["version"] = json!("2");
                value
            },
            {
                let mut value = state.clone();
                value["stages"].as_array_mut().unwrap().pop();
                value
            },
            {
                let mut value = state.clone();
                value["stages"][1]["stageIndex"] = json!(0);
                value
            },
            {
                let mut value = state.clone();
                value["stages"][1]["processorKind"] = json!("delay-effect");
                value
            },
            {
                let mut value = state.clone();
                value["stages"][2]["effectStructuralHash"] = json!("wrong");
                value
            },
            {
                let mut value = state.clone();
                value["stages"][2]["state"]["predelay"]
                    .as_array_mut()
                    .unwrap()
                    .pop();
                value
            },
            {
                let mut value = state.clone();
                value["extra"] = json!(0);
                value
            },
        ] {
            assert_eq!(
                EffectChainProcessor::new(specs(), 8_000, 16_000)
                    .unwrap()
                    .restore_checkpoint(&invalid)
                    .unwrap_err()
                    .code,
                "INVALID_CHECKPOINT"
            );
        }

        let mut target = EffectChainProcessor::new(specs(), 8_000, 16_000).unwrap();
        target.process_range(&mut source(), 0, 1_111).unwrap();
        let before = target.checkpoint();
        let mut invalid_nested = state;
        invalid_nested["stages"][2]["state"]["combs"][0]["stages"][0]["dampedBits"] =
            json!(f32::NAN.to_bits());
        assert_eq!(
            target.restore_checkpoint(&invalid_nested).unwrap_err().code,
            "INVALID_CHECKPOINT"
        );
        assert_eq!(target.checkpoint(), before);
    }
}
