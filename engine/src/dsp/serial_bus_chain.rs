//! Atomic checkpoint processor for one serial arrangement-bus route.
//! Stateful effects and stateless bus fader/balance boundaries execute in the
//! same authored order, while only effect recurrence is persisted.

use crate::audio::buffer::DecodedAudio;
use crate::dsp::delay_effect::DelayEffectProcessor;
use crate::dsp::eq::EqEffectProcessor;
use crate::dsp::processor::EffectProcessor;
use crate::dsp::reverb::ReverbEffectProcessor;
use crate::dsp::route_fader::RouteFader;
use crate::error::{EngineError, Result};
use crate::ir::route_control::RouteValue;
use crate::ir::types::EffectIr;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Clone)]
pub(crate) enum SerialBusStepSpec {
    Effect {
        effect: EffectIr,
        tempo_bpm: Option<f64>,
    },
    Fader {
        gain_db: RouteValue,
        pan: RouteValue,
        latency_frames: usize,
    },
}

struct EffectStep {
    operation_index: usize,
    effect: EffectIr,
    tempo_bpm: Option<f64>,
    active_end: usize,
    processor: Box<dyn EffectProcessor>,
}

enum SerialBusStep {
    Effect(EffectStep),
    Fader {
        processor: RouteFader,
        latency_frames: usize,
    },
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct EffectCheckpoint {
    effect_index: usize,
    operation_index: usize,
    processor_kind: String,
    effect_structural_hash: String,
    state: Value,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CheckpointState {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    faders: Option<Vec<Option<Value>>>,
    kind: String,
    version: String,
    effects: Vec<EffectCheckpoint>,
}

pub(crate) struct SerialBusChainProcessor {
    seed: Option<i64>,
    sample_rate: u32,
    steps: Vec<SerialBusStep>,
    tail_frames: usize,
}

fn new_effect_processor(
    effect: &EffectIr,
    sample_rate: u32,
    tempo_bpm: Option<f64>,
) -> Result<Box<dyn EffectProcessor>> {
    match effect {
        EffectIr::Delay(_) => Ok(Box::new(DelayEffectProcessor::new(
            effect,
            sample_rate,
            tempo_bpm,
        )?)),
        EffectIr::Eq { .. } => Ok(Box::new(EqEffectProcessor::new(effect, sample_rate)?)),
        EffectIr::Reverb(_) => Ok(Box::new(ReverbEffectProcessor::new(effect, sample_rate)?)),
        _ => Err(EngineError::new(
            "INVALID_IR",
            "serial bus checkpoint contains an unsupported processor",
        )),
    }
}

impl SerialBusChainProcessor {
    pub(crate) fn new(
        specs: Vec<SerialBusStepSpec>,
        sample_rate: u32,
        input_active_end: usize,
    ) -> Result<Self> {
        let mut active_end = input_active_end;
        let mut effect_count = 0_usize;
        let mut steps = Vec::with_capacity(specs.len());
        for (operation_index, spec) in specs.into_iter().enumerate() {
            match spec {
                SerialBusStepSpec::Effect { effect, tempo_bpm } => {
                    let processor = new_effect_processor(&effect, sample_rate, tempo_bpm)?;
                    active_end =
                        active_end
                            .checked_add(processor.tail_frames())
                            .ok_or_else(|| {
                                EngineError::new("RESOURCE_LIMIT", "serial bus extent is too large")
                            })?;
                    steps.push(SerialBusStep::Effect(EffectStep {
                        operation_index,
                        effect,
                        tempo_bpm,
                        active_end,
                        processor,
                    }));
                    effect_count += 1;
                }
                SerialBusStepSpec::Fader {
                    gain_db,
                    pan,
                    latency_frames,
                } => {
                    let processor = RouteFader::new(&gain_db, &pan)?;
                    steps.push(SerialBusStep::Fader {
                        processor,
                        latency_frames,
                    });
                }
            }
        }
        if effect_count == 0 {
            return Err(EngineError::new(
                "INVALID_IR",
                "serial bus checkpoint requires at least one effect",
            ));
        }
        Ok(Self {
            seed: None,
            sample_rate,
            steps,
            tail_frames: active_end - input_active_end,
        })
    }
}

impl EffectProcessor for SerialBusChainProcessor {
    fn bind_seed(&mut self, seed: i64) -> Result<()> {
        for step in &mut self.steps {
            match step {
                SerialBusStep::Effect(e) => e.processor.bind_seed(seed)?,
                SerialBusStep::Fader { processor, .. } => processor.bind_seed(seed)?,
            }
        }
        self.seed = Some(seed);
        Ok(())
    }

    fn initialize(&mut self, absolute_frame: usize) -> Result<()> {
        for step in &mut self.steps {
            if let SerialBusStep::Effect(effect) = step {
                effect.processor.initialize(absolute_frame)?;
            }
        }
        Ok(())
    }
    fn kind(&self) -> &'static str {
        "serial-bus-chain"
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
                "serial bus checkpoint range or sample rate is incompatible",
            ));
        }
        for step in &mut self.steps {
            match step {
                SerialBusStep::Effect(effect) => {
                    effect.processor.process_range_at(
                        audio,
                        start,
                        end,
                        physical_origin,
                        upstream_latency,
                    )?;
                    let clear_from = effect
                        .active_end
                        .saturating_sub(physical_origin)
                        .max(start)
                        .min(end);
                    for channel in &mut audio.data {
                        channel[clear_from..end].fill(0.0);
                    }
                }
                SerialBusStep::Fader {
                    processor,
                    latency_frames,
                } => {
                    processor.process_range(audio, start, end, physical_origin, *latency_frames)?;
                }
            }
        }
        Ok(())
    }

    fn checkpoint(&self) -> Value {
        let effects = self
            .steps
            .iter()
            .filter_map(|step| match step {
                SerialBusStep::Effect(effect) => Some(effect),
                _ => None,
            })
            .enumerate()
            .map(|(effect_index, effect)| EffectCheckpoint {
                effect_index,
                operation_index: effect.operation_index,
                processor_kind: effect.processor.kind().into(),
                effect_structural_hash: effect.effect.structural_hash().into(),
                state: effect.processor.checkpoint(),
            })
            .collect::<Vec<_>>();
        let mut value = json!({"kind":"serial-bus-chain","version":"1","effects":effects});
        let faders = self
            .steps
            .iter()
            .filter_map(|s| match s {
                SerialBusStep::Fader { processor, .. } => Some(processor.stochastic_checkpoint()),
                _ => None,
            })
            .collect::<Vec<_>>();
        if faders.iter().any(Option::is_some) {
            value["faders"] = json!(faders);
        }
        value
    }

    fn restore_checkpoint(&mut self, value: &Value) -> Result<()> {
        let state: CheckpointState = serde_json::from_value(value.clone()).map_err(|_| {
            EngineError::new(
                "INVALID_CHECKPOINT",
                "serial bus checkpoint state is malformed",
            )
        })?;
        if state.kind != "serial-bus-chain" || state.version != "1" {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "serial bus checkpoint kind or version is incompatible",
            ));
        }
        let mut faders = self
            .steps
            .iter_mut()
            .filter_map(|s| match s {
                SerialBusStep::Fader { processor, .. } => Some(processor),
                _ => None,
            })
            .collect::<Vec<_>>();
        let saved = state.faders.unwrap_or_else(|| vec![None; faders.len()]);
        if saved.len() != faders.len() {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "fader extent differs",
            ));
        }
        for (fader, saved) in faders.iter_mut().zip(&saved) {
            fader.restore_stochastic(saved.as_ref())?;
        }
        let expected = self.steps.iter().filter_map(|step| match step {
            SerialBusStep::Effect(effect) => Some(effect),
            SerialBusStep::Fader { .. } => None,
        });
        if state.effects.len() != expected.clone().count()
            || state.effects.iter().zip(expected.clone()).enumerate().any(
                |(effect_index, (checkpoint, effect))| {
                    checkpoint.effect_index != effect_index
                        || checkpoint.operation_index != effect.operation_index
                        || checkpoint.processor_kind != effect.processor.kind()
                        || checkpoint.effect_structural_hash != effect.effect.structural_hash()
                },
            )
        {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "serial bus checkpoint effect linkage is incompatible",
            ));
        }

        let mut restored = Vec::with_capacity(state.effects.len());
        for (checkpoint, effect) in state.effects.into_iter().zip(expected) {
            let mut processor =
                new_effect_processor(&effect.effect, self.sample_rate, effect.tempo_bpm)?;
            if let Some(seed) = self.seed {
                processor.bind_seed(seed)?;
            }
            processor.restore_checkpoint(&checkpoint.state)?;
            restored.push(processor);
        }
        let mut restored = restored.into_iter();
        for step in &mut self.steps {
            if let SerialBusStep::Effect(effect) = step {
                effect.processor = restored.next().ok_or_else(|| {
                    EngineError::new("INVALID_CHECKPOINT", "serial bus state is incomplete")
                })?;
            }
        }
        Ok(())
    }

    fn tail_frames(&self) -> usize {
        self.tail_frames
    }
}
