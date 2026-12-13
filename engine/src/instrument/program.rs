//! One scheduler-facing interface for synthesis and sample voices. Existing
//! synthesis retains its exact processor and checkpoint representation.
use super::sample::SampleProgram;
use super::voice::{InstrumentProgram as SynthProgram, NoteBinding, SubtractiveSpec};
use crate::audio::buffer::AudioBlock;
use crate::error::{EngineError, Result};
use serde_json::Value;

/// Prepared event-lifecycle metadata; no historical PCM or recurrent DSP.
#[derive(Clone)]
pub(crate) enum VoiceLifetime {
    Synth(super::voice::PreparedVoiceLifetime),
    Sample(super::sample::PreparedSampleLifetime),
}

impl VoiceLifetime {
    pub(crate) fn binding(&self) -> &NoteBinding {
        match self {
            Self::Synth(state) => &state.binding,
            Self::Sample(state) => &state.binding,
        }
    }
    pub(crate) fn start(&self) -> u64 {
        match self {
            Self::Synth(state) => state.start,
            Self::Sample(state) => state.start,
        }
    }
    pub(crate) fn end(&self) -> u64 {
        match self {
            Self::Synth(state) => state.end(),
            Self::Sample(state) => state.end(),
        }
    }
    pub(crate) fn is_released(&self) -> bool {
        match self {
            Self::Synth(state) => state.is_released(),
            Self::Sample(state) => state.is_released(),
        }
    }
    pub(crate) fn note_off(&mut self, frame: u64) {
        match self {
            Self::Synth(state) => state.note_off(frame),
            Self::Sample(state) => state.note_off(frame),
        }
    }
    pub(crate) fn choke(&mut self, frame: u64) {
        match self {
            Self::Synth(state) => state.choke(frame),
            Self::Sample(state) => state.choke(frame),
        }
    }
}

pub(crate) enum InstrumentProgram {
    Synth(Box<SynthProgram>),
    Sample(SampleProgram),
}

impl InstrumentProgram {
    pub(crate) fn validate_migration(
        &self,
        candidate: &Self,
        moves: &[(usize, usize, std::sync::Arc<str>)],
    ) -> Result<()> {
        match (self, candidate) {
            (Self::Synth(old), Self::Synth(new)) => old.validate_migration(new, moves),
            (Self::Sample(old), Self::Sample(new)) => old.validate_migration(new, moves),
            _ => Err(EngineError::new(
                "INVALID_REVISION",
                "voice source family differs",
            )),
        }
    }
    pub(crate) fn rebind_migrated_parameters(
        &mut self,
        slot: usize,
        parameters: std::sync::Arc<[(std::sync::Arc<str>, f64)]>,
    ) {
        if let Self::Synth(program) = self {
            program.rebind_migrated_parameters(slot, parameters);
        }
    }

    pub(crate) fn migrate_into(
        &mut self,
        candidate: &mut Self,
        moves: &[(usize, usize, std::sync::Arc<str>)],
    ) {
        match (self, candidate) {
            (Self::Synth(old), Self::Synth(new)) => old.migrate_into(new, moves),
            (Self::Sample(old), Self::Sample(new)) => old.migrate_into(new, moves),
            _ => unreachable!("validated voice migration family"),
        }
    }

    pub(crate) fn initialize(&mut self, frame: usize) -> Result<()> {
        if frame > i64::MAX as usize - crate::dsp::graph_nonlinear::LATENCY {
            return Err(EngineError::new(
                "RESOURCE_LIMIT",
                "voice anchor is too large",
            ));
        }
        match self {
            Self::Synth(program) => program.initialize(frame),
            Self::Sample(program) => program.initialize(frame),
        }
        Ok(())
    }

    pub(crate) fn new(
        spec: std::sync::Arc<SubtractiveSpec>,
        max_voices: usize,
        sample_rate: u32,
        seed: i64,
    ) -> Result<Self> {
        Ok(Self::Synth(Box::new(SynthProgram::new_shared(
            spec,
            max_voices,
            sample_rate,
            seed,
        )?)))
    }
    pub(crate) fn prepare_lifetime(
        &mut self,
        binding: &NoteBinding,
        start: u64,
        limit: u64,
    ) -> Result<VoiceLifetime> {
        match self {
            Self::Synth(program) => program
                .prepare_lifetime(binding, start, limit)
                .map(VoiceLifetime::Synth),
            Self::Sample(program) => program
                .prepare_lifetime(binding, start, limit)
                .map(VoiceLifetime::Sample),
        }
    }
    pub(crate) fn chase_prepared(&mut self, slot: usize, lifetime: &VoiceLifetime) -> Result<()> {
        match (self, lifetime) {
            (Self::Synth(program), VoiceLifetime::Synth(state)) => {
                program.chase_prepared(slot, state)
            }
            (Self::Sample(program), VoiceLifetime::Sample(state)) => {
                program.chase_prepared(slot, state)
            }
            _ => Err(EngineError::new(
                "INVALID_INSTRUMENT",
                "voice lifetime differs from its prepared source owner",
            )),
        }
    }

    pub(crate) fn prepared_state_bytes_bound(&self, binding_bytes: usize) -> Result<usize> {
        match self {
            Self::Synth(program) => program.prepared_state_bytes_bound(binding_bytes),
            // The sample checkpoint bound also covers its live slot storage.
            Self::Sample(program) => program.checkpoint_state_bytes_bound(binding_bytes),
        }
    }

    pub(crate) fn checkpoint_state_bytes_bound(&self, binding_bytes: usize) -> Result<usize> {
        match self {
            Self::Synth(program) => program.checkpoint_state_bytes_bound(binding_bytes),
            Self::Sample(program) => program.checkpoint_state_bytes_bound(binding_bytes),
        }
    }
    pub(crate) fn latency_frames(&self) -> usize {
        match self {
            Self::Synth(program) => program.latency_frames(),
            Self::Sample(program) => program.latency_frames(),
        }
    }
    pub(crate) fn configure_timing(&mut self, latency: usize, source_end: usize) -> Result<()> {
        match self {
            Self::Synth(program) => program.configure_timing(latency, source_end),
            Self::Sample(program) => program.configure_timing(latency, source_end),
        }
    }
    pub(crate) fn source_end(&self) -> Option<usize> {
        match self {
            Self::Synth(program) => program.source_end(),
            Self::Sample(program) => program.source_end(),
        }
    }
    pub(crate) fn reuse_slot(
        &mut self,
        slot: usize,
        binding: NoteBinding,
        start_frame: u64,
    ) -> Result<()> {
        match self {
            Self::Synth(program) => program.reuse_slot(slot, binding, start_frame),
            Self::Sample(program) => program.reuse_slot(slot, binding, start_frame),
        }
    }
    pub(crate) fn note_off(&mut self, note_id: &str, frame: u64) -> bool {
        match self {
            Self::Synth(program) => program.note_off(note_id, frame),
            Self::Sample(program) => program.note_off(note_id, frame),
        }
    }
    pub(crate) fn choke(&mut self, release_seconds: f64, frame: u64) -> Result<()> {
        match self {
            Self::Synth(program) => program.choke(release_seconds, frame),
            // samplePlayer retains its separately versioned integer-age choke.
            Self::Sample(program) => program.choke(release_seconds as f32, frame),
        }
    }
    pub(crate) fn advance_silent(&mut self, frames: usize, absolute_frame: u64) -> bool {
        match self {
            Self::Synth(program) => program.advance_silent(frames, absolute_frame),
            Self::Sample(program) => program.advance_silent(frames, absolute_frame),
        }
    }
    pub(crate) fn render_add(
        &mut self,
        output: &mut AudioBlock,
        frames: usize,
        gain: f32,
        absolute_frame: u64,
    ) -> Result<()> {
        match self {
            Self::Synth(program) => program.render_add(output, frames, gain, absolute_frame),
            Self::Sample(program) => program.render_add(output, frames, gain, absolute_frame),
        }
    }
    pub(crate) fn render_add_tapped(
        &mut self,
        output: &mut AudioBlock,
        tap: &mut AudioBlock,
        frames: usize,
        gain: f32,
        absolute_frame: u64,
    ) -> Result<()> {
        match self {
            Self::Synth(program) => {
                program.render_add_tapped(output, tap, frames, gain, absolute_frame)
            }
            Self::Sample(program) => {
                program.render_add_tapped(output, tap, frames, gain, absolute_frame)
            }
        }
    }
    pub(crate) fn slot_is_active(&self, slot: usize) -> bool {
        match self {
            Self::Synth(program) => program.slot_is_active(slot),
            Self::Sample(program) => program.slot_is_active(slot),
        }
    }
    pub(crate) fn slot_detector_level(&self, slot: usize) -> Option<f32> {
        match self {
            Self::Synth(program) => program.slot_detector_level(slot),
            Self::Sample(program) => program.slot_detector_level(slot),
        }
    }
    pub(crate) fn slot_note_id(&self, slot: usize) -> Option<&str> {
        match self {
            Self::Synth(program) => program.slot_note_id(slot),
            Self::Sample(program) => program.slot_note_id(slot),
        }
    }
    pub(crate) fn slot_binding(&self, slot: usize) -> Option<&NoteBinding> {
        match self {
            Self::Synth(program) => program.slot_binding(slot),
            Self::Sample(program) => program.slot_binding(slot),
        }
    }
    pub(crate) fn slot_start_frame(&self, slot: usize) -> Option<u64> {
        match self {
            Self::Synth(program) => program.slot_start_frame(slot),
            Self::Sample(program) => program.slot_start_frame(slot),
        }
    }
    pub(crate) fn slot_is_released(&self, slot: usize) -> bool {
        match self {
            Self::Synth(program) => program.slot_is_released(slot),
            Self::Sample(program) => program.slot_is_released(slot),
        }
    }
    pub(crate) fn checkpoint(&self) -> Result<Value> {
        match self {
            Self::Synth(program) => program.checkpoint(),
            Self::Sample(program) => program.checkpoint(),
        }
    }
    pub(crate) fn restore_checkpoint(&mut self, value: &Value, frame: usize) -> Result<()> {
        match self {
            Self::Synth(program) => program.restore_checkpoint(value, frame),
            Self::Sample(program) => program.restore_checkpoint(value, frame),
        }
    }
}
