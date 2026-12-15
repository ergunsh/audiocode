//! Retained ordered authored-effect chain for development playback.
//! Ordinary renders continue to use the whole-vector effect path.

use crate::audio::buffer::DecodedAudio;
use crate::dsp::compressor::{self, CompressorState};
use crate::dsp::delay_effect::DelayEffectProcessor;
use crate::dsp::distortion;
use crate::dsp::eq::{self, EqEffectProcessor};
use crate::dsp::limiter::{self, LimiterEnvelopeState};
use crate::dsp::processor::{EffectProcessor, HistoryStorage, MAX_CHECKPOINT_STATE_BYTES};
use crate::dsp::reverb::ReverbEffectProcessor;
use crate::dsp::wasm;
use crate::error::{EngineError, Result};
use crate::ir::types::EffectIr;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ChainCheckpoint {
    kind: String,
    version: String,
    frame: usize,
    latency_frames: usize,
    output_active_end: usize,
    stages: Vec<StageCheckpoint>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StageCheckpoint {
    index: usize,
    active_end: usize,
    effect_kind: String,
    state: Option<Value>,
}

enum RetainedEffect {
    Eq(EqEffectProcessor),
    Compressor(CompressorState),
    Limiter(LimiterEnvelopeState),
    Delay(DelayEffectProcessor),
    Reverb(Box<ReverbEffectProcessor>),
    Wasm(Box<wasm::Processor>),
    Distortion(Box<distortion::DistortionState>),
}

struct Stage {
    active_end: usize,
    input_latency: usize,
    effect: RetainedEffect,
    distortion_workspace: Option<distortion::PreparedWorkspace>,
}

pub(crate) struct RetainedAuditionChain {
    stages: Vec<Stage>,
    latency_frames: usize,
    output_active_end: usize,
    state_bytes_bound: usize,
    workspace_bytes_bound: usize,
}

// Each serialized stereo frame has two quoted u32 bit strings (12 bytes
// each), their comma, brackets and an outer separator: at most 28 bytes.
// The fixed allowance covers processor kind/version, counters and gain state.
fn stereo_history_bytes_bound(frames: usize, storage: HistoryStorage) -> Result<usize> {
    frames
        .checked_mul(storage.stereo_frame_bytes(28))
        .and_then(|bytes| bytes.checked_add(256))
        .filter(|bytes| *bytes <= MAX_CHECKPOINT_STATE_BYTES)
        .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "audition history exceeds 16 MiB"))
}

impl RetainedAuditionChain {
    pub(crate) fn adopt_parameters(&mut self, candidate: &mut Self) {
        for (old, new) in self.stages.iter_mut().zip(&mut candidate.stages) {
            if let (RetainedEffect::Wasm(p), RetainedEffect::Wasm(next)) =
                (&mut old.effect, &mut new.effect)
            {
                p.adopt_parameters(next);
            }
        }
    }

    pub(crate) fn initialize(&mut self, frame: usize) -> Result<()> {
        if frame > i64::MAX as usize {
            return Err(EngineError::new(
                "RESOURCE_LIMIT",
                "effect anchor is too large",
            ));
        }
        for stage in &mut self.stages {
            match &mut stage.effect {
                RetainedEffect::Eq(processor) => processor.initialize(frame)?,
                RetainedEffect::Compressor(processor) => processor.initialize(frame)?,
                RetainedEffect::Limiter(processor) => processor.initialize(frame)?,
                RetainedEffect::Delay(processor) => processor.initialize(frame)?,
                RetainedEffect::Reverb(processor) => processor.initialize(frame)?,
                RetainedEffect::Wasm(p) => p.initialize()?,
                RetainedEffect::Distortion(processor) => processor.initialize(frame)?,
            }
        }
        Ok(())
    }

    pub(crate) fn new(
        seed: i64,
        effects: Vec<EffectIr>,
        sample_rate: u32,
        input_active_start: usize,
        input_active_end: usize,
        tempo_bpm: Option<f64>,
        mut reservation: Option<&mut crate::render::preparation::PlanReservation>,
    ) -> Result<Self> {
        if input_active_start > input_active_end {
            return Err(EngineError::new(
                "INVALID_IR",
                "audition input extent is reversed",
            ));
        }
        let storage = HistoryStorage::for_audition(reservation.as_deref());
        let mut active_end = input_active_end;
        let mut latency_frames = 0_usize;
        // Include the chain envelope even for an empty chain.
        let mut state_bytes_bound = 256_usize;
        let mut workspace_bytes_bound = 0_usize;
        let mut stages = Vec::with_capacity(effects.len());
        for effect in effects {
            let controls =
                super::prepared_control::parameters_bytes(&serde_json::to_value(&effect)?)?;
            // Up to sixteen independent prepared FIR workers own cloned caches.
            let control_workspace = controls.checked_mul(16).ok_or_else(|| {
                EngineError::new("RESOURCE_LIMIT", "control worker storage overflow")
            })?;
            workspace_bytes_bound = workspace_bytes_bound
                .checked_add(control_workspace)
                .filter(|v| *v <= 64 * 1024 * 1024)
                .ok_or_else(|| {
                    EngineError::new("RESOURCE_LIMIT", "effect control workspace exceeds 64 MiB")
                })?;
            if let Some(reservation) = &mut reservation {
                reservation.reserve(control_workspace)?;
            }

            let (mut retained, latency, tail, state_bytes) = match &effect {
                EffectIr::Eq { .. } => (
                    RetainedEffect::Eq(EqEffectProcessor::new(&effect, sample_rate)?),
                    0,
                    0,
                    eq::checkpoint_state_bytes_bound(&effect)?,
                ),
                EffectIr::Compressor(_) => {
                    let latency = compressor::latency_frames(&effect, sample_rate)?;
                    let state_bytes =
                        stereo_history_bytes_bound(latency.saturating_add(1), storage)?
                            .checked_add(controls)
                            .ok_or_else(|| {
                                EngineError::new(
                                    "RESOURCE_LIMIT",
                                    "compressor controls are too large",
                                )
                            })?;
                    let processor = CompressorState::new(&effect, sample_rate)?;
                    let latency = processor.latency_frames();
                    (
                        RetainedEffect::Compressor(processor),
                        latency,
                        0,
                        state_bytes,
                    )
                }
                EffectIr::Limiter(_) => {
                    let latency = limiter::latency_frames(&effect, sample_rate)?;
                    let state_bytes =
                        stereo_history_bytes_bound(latency.max(24).saturating_add(1), storage)?;
                    let processor = LimiterEnvelopeState::new(&effect, sample_rate)?;
                    let latency = processor.latency_frames();
                    (RetainedEffect::Limiter(processor), latency, 0, state_bytes)
                }
                EffectIr::Delay(_) => {
                    let (processor, bytes) = DelayEffectProcessor::for_audition(
                        &effect,
                        sample_rate,
                        tempo_bpm,
                        storage,
                        controls,
                    )?;
                    let tail = processor.tail_frames();
                    (RetainedEffect::Delay(processor), 0, tail, bytes)
                }
                EffectIr::Reverb(_) => {
                    let (processor, bytes) = ReverbEffectProcessor::for_audition(
                        &effect,
                        sample_rate,
                        storage,
                        controls,
                    )?;
                    let tail = processor.tail_frames();
                    (RetainedEffect::Reverb(Box::new(processor)), 0, tail, bytes)
                }
                EffectIr::Wasm(spec) => {
                    let bytes = wasm::WORKSPACE;
                    if let Some(reservation) = &mut reservation {
                        reservation.reserve(bytes)?;
                    }
                    workspace_bytes_bound = workspace_bytes_bound
                        .checked_add(bytes)
                        .filter(|n| *n <= 64 * 1024 * 1024)
                        .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "DSP workspace limit"))?;
                    let processor = wasm::Processor::new(spec)?;
                    let bound = processor
                        .state_bytes_bound(storage)
                        .checked_add(controls)
                        .ok_or_else(|| {
                            EngineError::new("RESOURCE_LIMIT", "DSP controls are too large")
                        })?;
                    (
                        RetainedEffect::Wasm(Box::new(processor)),
                        0,
                        wasm::tail_frames(spec, sample_rate)?,
                        bound,
                    )
                }
                EffectIr::Distortion(_) => {
                    let processor = distortion::DistortionState::new(
                        &effect,
                        sample_rate,
                        input_active_start
                            .checked_add(latency_frames)
                            .ok_or_else(|| {
                                EngineError::new("RESOURCE_LIMIT", "audition origin is too large")
                            })?,
                        active_end,
                    )?;
                    let latency = processor.latency_frames();
                    (
                        RetainedEffect::Distortion(Box::new(processor)),
                        latency,
                        0,
                        distortion::checkpoint_state_bytes_bound(&effect)?,
                    )
                }
            };

            match &mut retained {
                RetainedEffect::Eq(p) => p.bind_seed(seed)?,
                RetainedEffect::Compressor(p) => p.bind_seed(seed)?,
                RetainedEffect::Limiter(_) => {}
                RetainedEffect::Delay(p) => p.bind_seed(seed)?,
                RetainedEffect::Reverb(p) => p.bind_seed(seed)?,
                RetainedEffect::Wasm(p) => p.bind_seed(seed)?,
                RetainedEffect::Distortion(p) => p.bind_seed(seed)?,
            }
            let input_latency =
                input_active_start
                    .checked_add(latency_frames)
                    .ok_or_else(|| {
                        EngineError::new("RESOURCE_LIMIT", "audition origin is too large")
                    })?;
            latency_frames = latency_frames.checked_add(latency).ok_or_else(|| {
                EngineError::new("RESOURCE_LIMIT", "audition latency is too large")
            })?;
            active_end = active_end
                .checked_add(latency)
                .and_then(|value| value.checked_add(tail))
                .ok_or_else(|| {
                    EngineError::new("RESOURCE_LIMIT", "audition extent is too large")
                })?;
            state_bytes_bound = state_bytes_bound
                .checked_add(state_bytes)
                // Stage index, active end, effect kind and state wrapper.
                .and_then(|bytes| bytes.checked_add(256))
                .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "audition state is too large"))?;
            if state_bytes_bound > MAX_CHECKPOINT_STATE_BYTES {
                return Err(EngineError::new(
                    "RESOURCE_LIMIT",
                    "audition effect state exceeds 16 MiB",
                ));
            }
            let distortion_workspace = if let RetainedEffect::Distortion(processor) = &retained {
                let bytes = processor.workspace_bytes_bound();
                if let Some(reservation) = &mut reservation {
                    reservation.reserve(bytes)?;
                }
                workspace_bytes_bound = workspace_bytes_bound
                    .checked_add(bytes)
                    .filter(|bytes| *bytes <= 64 * 1024 * 1024)
                    .ok_or_else(|| {
                        EngineError::new("RESOURCE_LIMIT", "effect workspace exceeds 64 MiB")
                    })?;
                (bytes > 0).then(|| processor.prepare_workspace())
            } else {
                None
            };
            stages.push(Stage {
                distortion_workspace,
                active_end,
                input_latency,
                effect: retained,
            });
        }
        let mut chain = Self {
            stages,
            latency_frames,
            output_active_end: active_end,
            state_bytes_bound,
            workspace_bytes_bound,
        };
        chain.initialize(0)?;
        Ok(chain)
    }

    pub(crate) fn latency_frames(&self) -> usize {
        self.latency_frames
    }

    pub(crate) fn output_active_end(&self) -> usize {
        self.output_active_end
    }

    pub(crate) fn workspace_bytes_bound(&self) -> usize {
        self.workspace_bytes_bound
    }

    pub(crate) fn state_bytes_bound(&self) -> usize {
        self.state_bytes_bound
    }

    pub(crate) fn retained_frames(&self) -> usize {
        self.stages
            .iter()
            .map(|stage| match &stage.effect {
                RetainedEffect::Compressor(processor) => processor.retained_frames(),
                RetainedEffect::Limiter(processor) => processor.retained_frames(),
                _ => 0,
            })
            .sum()
    }

    pub(crate) fn limiter_retained_frames(&self) -> usize {
        self.stages
            .iter()
            .map(|stage| match &stage.effect {
                RetainedEffect::Limiter(processor) => processor.retained_frames(),
                _ => 0,
            })
            .sum()
    }

    pub(crate) fn effect_count(&self) -> usize {
        self.stages.len()
    }

    pub(crate) fn limiter_count(&self) -> usize {
        self.stages
            .iter()
            .filter(|stage| matches!(&stage.effect, RetainedEffect::Limiter(_)))
            .count()
    }

    pub(crate) fn checkpoint(&self, frame: usize) -> Value {
        json!({
            "kind": "retained-audition-chain",
            "version": "1",
            "frame": frame,
            "latencyFrames": self.latency_frames,
            "outputActiveEnd": self.output_active_end,
            "stages": self.stages.iter().enumerate().map(|(index, stage)| {
                let (effect_kind, state) = match &stage.effect {
                    RetainedEffect::Eq(processor) => (processor.kind(), Some(processor.checkpoint())),
                    RetainedEffect::Compressor(processor) => ("compressor", Some(processor.checkpoint())),
                    RetainedEffect::Limiter(processor) => ("limiter-envelope", Some(processor.checkpoint())),
                    RetainedEffect::Delay(processor) => (processor.kind(), Some(processor.checkpoint())),
                    RetainedEffect::Reverb(processor) => (processor.kind(), Some(processor.checkpoint())),
                    RetainedEffect::Wasm(p) => ("wasm-v1",Some(p.checkpoint())),
                RetainedEffect::Distortion(processor) => ("distortion", Some(processor.checkpoint())),
                };
                StageCheckpoint {
                    index,
                    active_end: stage.active_end,
                    effect_kind: effect_kind.to_owned(),
                    state,
                }
            }).collect::<Vec<_>>(),
        })
    }

    pub(crate) fn restore_checkpoint(&mut self, value: &Value, frame: usize) -> Result<()> {
        let state: ChainCheckpoint = serde_json::from_value(value.clone()).map_err(|_| {
            EngineError::new(
                "INVALID_CHECKPOINT",
                "audition chain checkpoint state is malformed",
            )
        })?;
        if state.kind != "retained-audition-chain"
            || state.version != "1"
            || state.frame != frame
            || state.latency_frames != self.latency_frames
            || state.output_active_end != self.output_active_end
            || state.stages.len() != self.stages.len()
        {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "audition chain checkpoint identity or extent is incompatible",
            ));
        }
        for (index, (stage, checkpoint)) in self.stages.iter_mut().zip(state.stages).enumerate() {
            if checkpoint.index != index || checkpoint.active_end != stage.active_end {
                return Err(EngineError::new(
                    "INVALID_CHECKPOINT",
                    "audition chain checkpoint stage linkage is incompatible",
                ));
            }
            match (
                &mut stage.effect,
                checkpoint.effect_kind.as_str(),
                checkpoint.state,
            ) {
                (RetainedEffect::Eq(processor), "eq-effect", Some(state)) => {
                    processor.restore_checkpoint(&state)?
                }
                (RetainedEffect::Delay(processor), "delay-effect", Some(state)) => {
                    processor.restore_checkpoint(&state)?
                }
                (RetainedEffect::Reverb(processor), "reverb-effect", Some(state)) => {
                    processor.restore_checkpoint(&state)?
                }
                (RetainedEffect::Compressor(processor), "compressor", Some(state)) => {
                    processor.restore_checkpoint(&state)?
                }
                (RetainedEffect::Limiter(processor), "limiter-envelope", Some(state)) => {
                    processor.restore_checkpoint(&state, frame)?
                }
                (RetainedEffect::Wasm(p), "wasm-v1", Some(state)) => p.restore(&state)?,
                (RetainedEffect::Distortion(processor), "distortion", Some(state)) => {
                    processor.restore(&state, frame)?;
                }
                _ => {
                    return Err(EngineError::new(
                        "INVALID_CHECKPOINT",
                        "audition chain checkpoint processor topology is incompatible",
                    ));
                }
            }
        }
        Ok(())
    }

    pub(crate) fn process(
        &mut self,
        audio: &mut DecodedAudio,
        absolute_start: usize,
    ) -> Result<()> {
        for stage in &mut self.stages {
            stage.process(audio, absolute_start)?;
        }
        Ok(())
    }

    /// Large prepared blocks permit finite-history distortion workers while
    /// other processors retain their original serial recurrence and ordering.
    pub(crate) fn process_prepared(
        &mut self,
        audio: &mut DecodedAudio,
        absolute_start: usize,
        cancelled: &(impl Fn() -> bool + Sync),
    ) -> Result<usize> {
        let frames = audio.frames();
        let mut extra_frames = 0;
        for stage in &mut self.stages {
            if let RetainedEffect::Distortion(processor) = &mut stage.effect {
                let (left, right) = audio.data.split_at_mut(1);
                extra_frames += processor.process_prepared(
                    &mut left[0],
                    &mut right[0],
                    absolute_start,
                    cancelled,
                )?;
                continue;
            }
            if let RetainedEffect::Limiter(processor) = &mut stage.effect {
                *audio = processor.process_prepared(audio, cancelled)?;
                continue;
            }
            let mut block = DecodedAudio {
                channels: 2,
                sample_rate: audio.sample_rate,
                data: vec![Vec::with_capacity(512), Vec::with_capacity(512)],
            };
            for offset in (0..frames).step_by(512) {
                if cancelled() {
                    return Err(EngineError::new("CANCELLED", "master replay was cancelled"));
                }
                let limit = (offset + 512).min(frames);
                for channel in 0..2 {
                    block.data[channel].clear();
                    block.data[channel].extend_from_slice(&audio.data[channel][offset..limit]);
                }
                stage.process(&mut block, absolute_start + offset)?;
                for channel in 0..2 {
                    audio.data[channel][offset..limit].copy_from_slice(&block.data[channel]);
                }
            }
        }
        Ok(extra_frames)
    }
}

impl Stage {
    fn process(&mut self, audio: &mut DecodedAudio, absolute_start: usize) -> Result<()> {
        let stage = self;
        let _timing = crate::render::audit::ScopeTimer::new(match &stage.effect {
            RetainedEffect::Eq(_) => "effect.eq",
            RetainedEffect::Compressor(_) => "effect.compressor",
            RetainedEffect::Limiter(_) => "effect.limiter",
            RetainedEffect::Delay(_) => "effect.delay",
            RetainedEffect::Reverb(_) => "effect.reverb",
            RetainedEffect::Wasm(_) => "effect.wasm-v1",
            RetainedEffect::Distortion(_) => "effect.distortion",
        });
        let frames = audio.frames();
        let finite_tail_boundary = match &mut stage.effect {
            RetainedEffect::Eq(processor) => {
                processor.process_range_at(
                    audio,
                    0,
                    frames,
                    absolute_start,
                    stage.input_latency,
                )?;
                false
            }
            RetainedEffect::Compressor(processor) => {
                processor.process_at(audio, absolute_start, stage.input_latency)?;
                false
            }
            RetainedEffect::Limiter(processor) => {
                processor.process_in_place(audio)?;
                false
            }
            RetainedEffect::Delay(processor) => {
                processor.process_range_at(
                    audio,
                    0,
                    frames,
                    absolute_start,
                    stage.input_latency,
                )?;
                true
            }
            RetainedEffect::Reverb(processor) => {
                processor.process_range_at(
                    audio,
                    0,
                    frames,
                    absolute_start,
                    stage.input_latency,
                )?;
                true
            }
            RetainedEffect::Wasm(p) => {
                p.process(audio, absolute_start, stage.input_latency, stage.active_end)?;
                false
            }
            RetainedEffect::Distortion(processor) => {
                if let Some(workspace) = &mut stage.distortion_workspace {
                    processor.process_retained(audio, absolute_start, workspace)?;
                } else {
                    processor.process_audio(audio, absolute_start)?;
                }
                false
            }
        };
        if finite_tail_boundary {
            let clear_from = stage.active_end.saturating_sub(absolute_start).min(frames);
            for channel in &mut audio.data {
                channel[clear_from..].fill(0.0);
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ir::types::ProjectIr;

    fn effects(lookahead_ms: f64) -> Vec<EffectIr> {
        let compressor: ProjectIr = serde_json::from_str(include_str!(
            "../../tests/fixtures/arrangement-compressor.ir.json"
        ))
        .unwrap();
        let limiter: ProjectIr = serde_json::from_str(include_str!(
            "../../tests/fixtures/arrangement-limiter.ir.json"
        ))
        .unwrap();
        let mut compressor = compressor
            .effects
            .values()
            .find(|effect| matches!(effect, EffectIr::Compressor(_)))
            .unwrap()
            .clone();
        let mut limiter = limiter
            .effects
            .values()
            .find(|effect| matches!(effect, EffectIr::Limiter(_)))
            .unwrap()
            .clone();
        if let EffectIr::Compressor(spec) = &mut compressor {
            spec.lookahead = json!({"unit":"ms", "value":lookahead_ms});
        }
        if let EffectIr::Limiter(spec) = &mut limiter {
            spec.lookahead = json!({"unit":"ms", "value":lookahead_ms});
        }
        vec![compressor, limiter]
    }

    #[test]
    fn serialized_dynamics_history_fits_its_admitted_bound_at_every_rate() {
        for rate in [44_100, 48_000, 96_000] {
            for lookahead in [0.0, 7.0, 100.0] {
                let effects = effects(lookahead);
                for selected in [vec![effects[0].clone()], vec![effects[1].clone()], effects] {
                    let mut chain = RetainedAuditionChain::new(
                        0,
                        selected.clone(),
                        rate,
                        0,
                        rate as usize * 2,
                        None,
                        None,
                    )
                    .unwrap();
                    let frames = chain.latency_frames() + 512;
                    let mut audio = DecodedAudio {
                        channels: 2,
                        sample_rate: rate,
                        data: (0..2)
                            .map(|channel| {
                                (0..frames)
                                    .map(|frame| -(0.1 + ((frame + channel) % 11) as f32 * 0.01))
                                    .collect()
                            })
                            .collect(),
                    };
                    chain.process(&mut audio, 0).unwrap();
                    let state = chain.checkpoint(frames);
                    let bytes = serde_json::to_vec(&state).unwrap().len();
                    assert!(
                        bytes <= chain.state_bytes_bound(),
                        "rate={rate}, lookahead={lookahead}: {bytes} > {}",
                        chain.state_bytes_bound()
                    );
                    assert!(chain.state_bytes_bound() <= MAX_CHECKPOINT_STATE_BYTES);
                    let mut restored = RetainedAuditionChain::new(
                        0,
                        selected,
                        rate,
                        0,
                        rate as usize * 2,
                        None,
                        None,
                    )
                    .unwrap();
                    restored.restore_checkpoint(&state, frames).unwrap();
                    assert_eq!(restored.checkpoint(frames), state);
                }
            }
        }
    }

    #[test]
    fn serialized_dynamics_history_refuses_oversize_before_construction() {
        for storage in [HistoryStorage::Live, HistoryStorage::Checkpoint] {
            assert!(stereo_history_bytes_bound(usize::MAX, storage).is_err());
        }
        for effect in effects(60_000.0) {
            let result =
                RetainedAuditionChain::new(0, vec![effect], 96_000, 0, 192_000, None, None);
            let Err(error) = result else {
                panic!("oversized history was admitted");
            };
            assert_eq!(error.code, "RESOURCE_LIMIT");
        }
    }
}
