//! Retained ordered authored-effect chain for development playback.
//! Ordinary renders continue to use the whole-vector effect path.

use crate::audio::buffer::DecodedAudio;
use crate::dsp::compressor::{self, CompressorState};
use crate::dsp::delay_effect::DelayEffectProcessor;
use crate::dsp::distortion;
use crate::dsp::eq::{self, EqEffectProcessor};
use crate::dsp::limiter::{self, LimiterEnvelopeState};
use crate::dsp::processor::EffectProcessor;
use crate::dsp::reverb::ReverbEffectProcessor;
use crate::dsp::wasm;
use crate::error::{EngineError, Result};
use crate::ir::types::EffectIr;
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

fn stereo_history_bytes_bound(frames: usize) -> Result<usize> {
    let bytes = frames
        .checked_mul(size_of::<[f32; 2]>())
        .and_then(|bytes| bytes.checked_add(256))
        .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "audition history size overflow"))?;
    Ok(bytes)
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
                    let state_bytes = stereo_history_bytes_bound(latency.saturating_add(1))?
                        .checked_add(controls)
                        .ok_or_else(|| {
                            EngineError::new("RESOURCE_LIMIT", "compressor controls are too large")
                        })?;
                    if let Some(plan) = &mut reservation {
                        plan.reserve_state(state_bytes)?;
                    }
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
                        stereo_history_bytes_bound(latency.max(24).saturating_add(1))?;
                    if let Some(plan) = &mut reservation {
                        plan.reserve_state(state_bytes)?;
                    }
                    let processor = LimiterEnvelopeState::new(&effect, sample_rate)?;
                    let latency = processor.latency_frames();
                    (RetainedEffect::Limiter(processor), latency, 0, state_bytes)
                }
                EffectIr::Delay(_) => {
                    let (processor, bytes) = DelayEffectProcessor::for_audition(
                        &effect,
                        sample_rate,
                        tempo_bpm,
                        controls,
                        reservation.as_deref_mut(),
                    )?;
                    let tail = processor.tail_frames();
                    (RetainedEffect::Delay(processor), 0, tail, bytes)
                }
                EffectIr::Reverb(_) => {
                    let (processor, bytes) = ReverbEffectProcessor::for_audition(
                        &effect,
                        sample_rate,
                        controls,
                        reservation.as_deref_mut(),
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
                        .state_bytes_bound()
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

            // Histories are already reserved before allocating their rings.
            if let Some(plan) = &mut reservation {
                plan.reserve_state(256)?;
                if !matches!(
                    retained,
                    RetainedEffect::Delay(_)
                        | RetainedEffect::Reverb(_)
                        | RetainedEffect::Compressor(_)
                        | RetainedEffect::Limiter(_)
                ) {
                    plan.reserve_state(state_bytes)?;
                }
            }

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

    #[cfg(test)]
    pub(crate) fn effect_kinds(&self) -> impl Iterator<Item = &'static str> {
        self.stages.iter().map(|stage| match &stage.effect {
            RetainedEffect::Eq(p) => p.kind(),
            RetainedEffect::Delay(p) => p.kind(),
            RetainedEffect::Reverb(p) => p.kind(),
            RetainedEffect::Compressor(_) => "compressor",
            RetainedEffect::Limiter(_) => "limiter-envelope",
            RetainedEffect::Distortion(_) => "distortion",
            RetainedEffect::Wasm(_) => "wasm-v1",
        })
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
    use serde_json::json;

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
    fn live_dynamics_history_fits_its_admitted_bound_at_every_rate() {
        for rate in [44_100, 48_000, 96_000] {
            for lookahead in [0.0, 7.0, 100.0] {
                let effects = effects(lookahead);
                for selected in [vec![effects[0].clone()], vec![effects[1].clone()], effects] {
                    let mut chain = RetainedAuditionChain::new(
                        0,
                        selected,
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
                    let input = audio.clone();
                    chain.process(&mut audio, 0).unwrap();
                    assert!(chain.state_bytes_bound() >= chain.latency_frames() * 8);
                    chain.initialize(0).unwrap();
                    let mut repeated = input;
                    chain.process(&mut repeated, 0).unwrap();
                    assert_eq!(audio.data, repeated.data);
                }
            }
        }
    }

    #[test]
    fn live_dynamics_history_refuses_oversize_before_construction() {
        assert!(stereo_history_bytes_bound(usize::MAX).is_err());
        for effect in effects(60_000.0) {
            let assets = crate::audio::playback_cache::SharedPlaybackCache::default();
            assets.begin_session(32 * 1024 * 1024, 0).unwrap();
            let mut reservation = crate::render::preparation::PlanReservation::for_session(assets);
            let result = RetainedAuditionChain::new(
                0,
                vec![effect],
                96_000,
                0,
                192_000,
                None,
                Some(&mut reservation),
            );
            let Err(error) = result else {
                panic!("oversized history was admitted");
            };
            assert_eq!(error.code, "RESOURCE_LIMIT");
            assert_eq!(error.details.unwrap()["reason"], "session-state-limit");
        }
    }
}
