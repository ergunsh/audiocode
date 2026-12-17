//! The processor contract every DSP primitive implements, plus the small
//! per-call context types passed into it.
//!
//! ## Trait objects vs. an enum
//!
//! v0.1 has around a dozen primitive kinds and calls `process` once per
//! block per node (blocks are 512 frames, so this is a few thousand calls
//! per second of audio at most) — the dynamic-dispatch overhead of a
//! `Box<dyn Processor>` is negligible next to the per-sample DSP math each
//! call performs. In exchange, each primitive's state and processing code
//! live together in one small file instead of being split across a shared
//! `ProcessorState` enum and a giant `match` in a single `process_node`
//! function. It also matches the `Processor` trait sketched in the system
//! design's engine-core section, which keeps a future move to a real
//! `audio-dsp` crate mechanical rather than a redesign.

use crate::audio::buffer::{AudioBlock, DecodedAudio};
use crate::error::{EngineError, Result};
use serde_json::Value;

pub(crate) const MAX_CHECKPOINT_STATE_BYTES: usize = 16 * 1024 * 1024;

// A live owner retains raw buffers even when no checkpoint can be written.
// Report admission refusals consistently, including preflight before allocation.
pub(crate) const MAX_LIVE_STATE_BYTES: usize = 16 * 1024 * 1024;

pub(crate) fn check_live_state(bytes: usize, owner: &str) -> Result<()> {
    if bytes <= MAX_LIVE_STATE_BYTES {
        return Ok(());
    }
    Err(EngineError {
        code: "RESOURCE_LIMIT",
        message: format!("{owner} exceeds 16 MiB"),
        details: Some(serde_json::json!({
            "reason": "session-state-limit", "requestedBytes": bytes, "limitBytes": MAX_LIVE_STATE_BYTES,
        })),
    })
}

/// Interactive seeks reset retained buffers. Offline range checkpoints need
/// room for the serialized representation of the same history.
#[derive(Clone, Copy)]
pub(crate) enum HistoryStorage {
    Live,
    Checkpoint,
}

impl HistoryStorage {
    pub(crate) fn stereo_frame_bytes(self, checkpoint_bytes: usize) -> usize {
        match self {
            Self::Live => size_of::<[f32; 2]>(),
            Self::Checkpoint => checkpoint_bytes,
        }
    }
}

pub(crate) fn state_reservation(elements: usize, bytes: usize, overhead: usize) -> Result<usize> {
    elements
        .checked_mul(bytes)
        .and_then(|value| value.checked_add(overhead))
        .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "prepared processor state is too large"))
}

pub(crate) struct ProcessContext<'a> {
    pub(crate) stochastic: Option<&'a super::stochastic_control::State>,
    pub(crate) sample_rate: u32,
    pub(crate) absolute_frame: usize,
    pub(crate) frames: usize,
}

/// A zero-allocation view over a node's already-processed input blocks, in
/// the same order as the node's `inputs` list. Backed by two borrowed
/// slices, so constructing one costs nothing per block.
#[derive(Clone, Copy)]
pub(crate) struct Inputs<'a> {
    previous: &'a [AudioBlock],
    indices: &'a [usize],
}

impl<'a> Inputs<'a> {
    pub(crate) fn new(previous: &'a [AudioBlock], indices: &'a [usize]) -> Self {
        Self { previous, indices }
    }

    pub(crate) fn get(&self, slot: usize) -> Option<&'a AudioBlock> {
        self.indices.get(slot).map(|&index| &self.previous[index])
    }

    pub(crate) fn iter(&self) -> impl Iterator<Item = &'a AudioBlock> + '_ {
        self.indices.iter().map(|&index| &self.previous[index])
    }
}

pub(crate) trait Processor: Send {
    /// Initialize a prepared owner at an explicit transport anchor. This is
    /// deterministic initialization, not reconstruction of skipped history or
    /// checkpoint restore. Implementations retain immutable assets and storage.
    /// Stateless owners still declare the operation so new primitives cannot
    /// accidentally omit their lifecycle policy.
    fn initialize(&mut self, absolute_frame: usize) -> Result<()>;

    /// Prepared recurrent-state reservation, independent of optional snapshots.
    /// This must inspect owned dimensions without serializing/copying history.
    fn prepared_state_bytes_bound(&self) -> Result<usize>;

    fn process(
        &mut self,
        ctx: &ProcessContext,
        inputs: Inputs<'_>,
        output: &mut AudioBlock,
    ) -> Result<()>;

    fn configure_input_end(&mut self, _end: Option<usize>) -> Result<()> {
        Ok(())
    }

    fn finite_tail_frames(&self) -> usize {
        0
    }

    fn checkpoint_at(&self, _frame: usize) -> Result<Option<Value>> {
        self.checkpoint()
    }

    fn restore_checkpoint_at(&mut self, state: &Value, _frame: usize) -> Result<()> {
        self.restore_checkpoint(state)
    }

    fn checkpoint(&self) -> Result<Option<Value>> {
        Ok(None)
    }

    fn restore_checkpoint(&mut self, _state: &Value) -> Result<()> {
        Err(EngineError::new(
            "INVALID_CHECKPOINT",
            "processor does not support checkpoint restore",
        ))
    }
}

/// Stateful whole-mix processor boundary used by authored effect chains.
/// Unlike graph `Processor`, it works over an already routed planar buffer,
/// but owns the same save/restore responsibility at an exact frame.
pub(crate) trait EffectProcessor: Send {
    /// Bind project controls before processing. Composite owners forward this.
    fn bind_seed(&mut self, _seed: i64) -> Result<()> {
        Ok(())
    }

    /// Clear recurrent history in prepared storage at a transport anchor.
    /// Absolute automation remains evaluated by the ordinary processing owner.
    fn initialize(&mut self, absolute_frame: usize) -> Result<()>;

    fn kind(&self) -> &'static str;

    fn process_range(&mut self, audio: &mut DecodedAudio, start: usize, end: usize) -> Result<()>;

    /// `physical_origin` identifies buffer index zero. Upstream latency is
    /// removed before evaluating project controls, including during preroll.
    fn process_range_at(
        &mut self,
        audio: &mut DecodedAudio,
        start: usize,
        end: usize,
        _physical_origin: usize,
        _upstream_latency: usize,
    ) -> Result<()> {
        self.process_range(audio, start, end)
    }

    fn checkpoint(&self) -> Value;

    fn restore_checkpoint(&mut self, state: &Value) -> Result<()>;

    fn replace_parallel_inputs(&mut self, _inputs: Vec<DecodedAudio>) -> Result<()> {
        Err(EngineError::new(
            "INVALID_IR",
            "effect processor does not accept parallel inputs",
        ))
    }

    fn tail_frames(&self) -> usize {
        0
    }
}
