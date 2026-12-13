//! Atomic checkpoint processor for a fixed parallel bus fan-in. Each branch
//! owns independent effect recurrence and fader/balance before the processor
//! reproduces the ordinary deterministic branch summation order.

use crate::audio::buffer::DecodedAudio;
use crate::dsp::delay_effect::DelayEffectProcessor;
use crate::dsp::effect_chain::{EffectChainProcessor, EffectChainStageSpec};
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
pub(crate) struct ParallelEffectSpec {
    pub(crate) effect: EffectIr,
    pub(crate) tempo_bpm: Option<f64>,
}

pub(crate) struct ParallelBranchSpec {
    pub(crate) structural_hash: String,
    pub(crate) effects: Vec<ParallelEffectSpec>,
    pub(crate) gain_db: RouteValue,
    pub(crate) pan: RouteValue,
    pub(crate) latency_frames: usize,
    pub(crate) input: DecodedAudio,
}

struct Branch {
    structural_hash: String,
    audio: DecodedAudio,
    processor: Option<Box<dyn EffectProcessor>>,
    specs: Vec<ParallelEffectSpec>,
    active_end: usize,
    fader: RouteFader,
    latency_frames: usize,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BranchCheckpoint {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    fader: Option<Value>,
    branch_index: usize,
    branch_structural_hash: String,
    processor_kind: Option<String>,
    state: Option<Value>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CheckpointState {
    kind: String,
    version: String,
    branches: Vec<BranchCheckpoint>,
}

pub(crate) struct ParallelBusChainProcessor {
    seed: Option<i64>,
    sample_rate: u32,
    branches: Vec<Branch>,
    tail_frames: usize,
}

fn new_single_processor(
    spec: &ParallelEffectSpec,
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
            "parallel bus checkpoint contains an unsupported processor",
        )),
    }
}

fn new_branch_processor(
    specs: &[ParallelEffectSpec],
    sample_rate: u32,
    input_active_end: usize,
) -> Result<Option<Box<dyn EffectProcessor>>> {
    match specs {
        [] => Ok(None),
        [spec] => Ok(Some(new_single_processor(spec, sample_rate)?)),
        _ => Ok(Some(Box::new(EffectChainProcessor::new(
            specs
                .iter()
                .map(|spec| EffectChainStageSpec {
                    effect: spec.effect.clone(),
                    tempo_bpm: spec.tempo_bpm,
                })
                .collect(),
            sample_rate,
            input_active_end,
        )?))),
    }
}

impl ParallelBusChainProcessor {
    pub(crate) fn new(
        specs: Vec<ParallelBranchSpec>,
        sample_rate: u32,
        input_active_end: usize,
    ) -> Result<Self> {
        if specs.is_empty() || !specs.iter().any(|branch| !branch.effects.is_empty()) {
            return Err(EngineError::new(
                "INVALID_IR",
                "parallel bus checkpoint requires a stateful branch",
            ));
        }
        let mut tail_frames = 0_usize;
        let mut branches = Vec::with_capacity(specs.len());
        for spec in specs {
            if spec.input.sample_rate != sample_rate || spec.input.channels != 2 {
                return Err(EngineError::new(
                    "INVALID_IR",
                    "parallel bus checkpoint input shape is incompatible",
                ));
            }
            let processor = new_branch_processor(&spec.effects, sample_rate, input_active_end)?;
            let branch_tail = processor
                .as_ref()
                .map(|processor| processor.tail_frames())
                .unwrap_or(0);
            tail_frames = tail_frames.max(branch_tail);
            let active_end = input_active_end.checked_add(branch_tail).ok_or_else(|| {
                EngineError::new("RESOURCE_LIMIT", "parallel bus extent is too large")
            })?;
            let fader = RouteFader::new(&spec.gain_db, &spec.pan)?;
            branches.push(Branch {
                structural_hash: spec.structural_hash,
                audio: spec.input,
                processor,
                specs: spec.effects,
                active_end,
                fader,
                latency_frames: spec.latency_frames,
            });
        }
        Ok(Self {
            seed: None,
            sample_rate,
            branches,
            tail_frames,
        })
    }
}

impl EffectProcessor for ParallelBusChainProcessor {
    fn bind_seed(&mut self, seed: i64) -> Result<()> {
        for branch in &mut self.branches {
            if let Some(p) = &mut branch.processor {
                p.bind_seed(seed)?;
            }
            branch.fader.bind_seed(seed)?;
        }
        self.seed = Some(seed);
        Ok(())
    }

    fn initialize(&mut self, absolute_frame: usize) -> Result<()> {
        for branch in &mut self.branches {
            if let Some(processor) = &mut branch.processor {
                processor.initialize(absolute_frame)?;
            }
        }
        Ok(())
    }
    fn kind(&self) -> &'static str {
        "parallel-bus-chain"
    }

    fn process_range(&mut self, output: &mut DecodedAudio, start: usize, end: usize) -> Result<()> {
        self.process_range_at(output, start, end, 0, 0)
    }

    fn process_range_at(
        &mut self,
        output: &mut DecodedAudio,
        start: usize,
        end: usize,
        physical_origin: usize,
        _upstream_latency: usize,
    ) -> Result<()> {
        if start > end || end > output.frames() || output.sample_rate != self.sample_rate {
            return Err(EngineError::new(
                "INVALID_IR",
                "parallel bus checkpoint range or sample rate is incompatible",
            ));
        }
        output.data[0][start..end].fill(0.0);
        output.data[1][start..end].fill(0.0);
        for branch in &mut self.branches {
            if end > branch.audio.frames() {
                return Err(EngineError::new(
                    "INVALID_IR",
                    "parallel bus checkpoint input extent is incompatible",
                ));
            }
            if let Some(processor) = branch.processor.as_mut() {
                processor.process_range_at(
                    &mut branch.audio,
                    start,
                    end,
                    physical_origin,
                    branch.latency_frames,
                )?;
            }
            let clear_from = branch
                .active_end
                .saturating_sub(physical_origin)
                .max(start)
                .min(end);
            branch.audio.data[0][clear_from..end].fill(0.0);
            branch.audio.data[1][clear_from..end].fill(0.0);
            branch.fader.process_range(
                &mut branch.audio,
                start,
                end,
                physical_origin,
                branch.latency_frames,
            )?;
            for frame in start..end {
                output.data[0][frame] += branch.audio.data[0][frame];
                output.data[1][frame] += branch.audio.data[1][frame];
            }
        }
        Ok(())
    }

    fn checkpoint(&self) -> Value {
        json!({
            "kind": "parallel-bus-chain",
            "version": "1",
            "branches": self.branches.iter().enumerate().map(|(branch_index, branch)| {
                BranchCheckpoint {
                    fader: branch.fader.stochastic_checkpoint(),
                    branch_index,
                    branch_structural_hash: branch.structural_hash.clone(),
                    processor_kind: branch.processor.as_ref().map(|processor| processor.kind().into()),
                    state: branch.processor.as_ref().map(|processor| processor.checkpoint()),
                }
            }).collect::<Vec<_>>(),
        })
    }

    fn restore_checkpoint(&mut self, value: &Value) -> Result<()> {
        let state: CheckpointState = serde_json::from_value(value.clone()).map_err(|_| {
            EngineError::new(
                "INVALID_CHECKPOINT",
                "parallel bus checkpoint state is malformed",
            )
        })?;
        if state.kind != "parallel-bus-chain" || state.version != "1" {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "parallel bus checkpoint kind or version is incompatible",
            ));
        }
        if state.branches.len() != self.branches.len()
            || state.branches.iter().zip(&self.branches).enumerate().any(
                |(branch_index, (checkpoint, branch))| {
                    checkpoint.branch_index != branch_index
                        || checkpoint.branch_structural_hash != branch.structural_hash
                        || checkpoint.processor_kind.as_deref()
                            != branch.processor.as_ref().map(|processor| processor.kind())
                        || checkpoint.state.is_some() != branch.processor.is_some()
                },
            )
        {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "parallel bus checkpoint branch linkage is incompatible",
            ));
        }

        for (branch, saved) in self.branches.iter_mut().zip(&state.branches) {
            branch.fader.restore_stochastic(saved.fader.as_ref())?;
        }
        let mut restored = Vec::with_capacity(self.branches.len());
        for (checkpoint, branch) in state.branches.into_iter().zip(&self.branches) {
            let mut processor = new_branch_processor(
                &branch.specs,
                self.sample_rate,
                branch.active_end.saturating_sub(
                    branch
                        .processor
                        .as_ref()
                        .map(|processor| processor.tail_frames())
                        .unwrap_or(0),
                ),
            )?;
            if let (Some(seed), Some(p)) = (self.seed, processor.as_mut()) {
                p.bind_seed(seed)?;
            }
            match (processor.as_mut(), checkpoint.state.as_ref()) {
                (Some(processor), Some(state)) => processor.restore_checkpoint(state)?,
                (None, None) => {}
                _ => {
                    return Err(EngineError::new(
                        "INVALID_CHECKPOINT",
                        "parallel bus checkpoint branch state is incompatible",
                    ));
                }
            }
            restored.push(processor);
        }
        for (branch, processor) in self.branches.iter_mut().zip(restored) {
            branch.processor = processor;
        }
        Ok(())
    }

    fn replace_parallel_inputs(&mut self, inputs: Vec<DecodedAudio>) -> Result<()> {
        if inputs.len() != self.branches.len()
            || inputs.iter().any(|input| {
                input.channels != 2
                    || input.sample_rate != self.sample_rate
                    || input.data[0].len() != input.data[1].len()
            })
        {
            return Err(EngineError::new(
                "INVALID_IR",
                "parallel bus replacement inputs are incompatible",
            ));
        }
        for (branch, input) in self.branches.iter_mut().zip(inputs) {
            branch.audio = input;
        }
        Ok(())
    }

    fn tail_frames(&self) -> usize {
        self.tail_frames
    }
}
