//! Explicit seed and checkpoint owner around a graph node's control slots.
//! Existing nodes without stochastic leaves retain their original processor/state.
use super::processor::{Inputs, ProcessContext, Processor};
use super::stochastic_control::{self, Checkpoint, Plan, State};
use crate::audio::buffer::AudioBlock;
use crate::error::{EngineError, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub(crate) fn wrap(
    inner: Box<dyn Processor>,
    parameters: &Value,
    seed: i64,
) -> Result<Box<dyn Processor>> {
    if !stochastic_control::contains(parameters) {
        return Ok(inner);
    }
    let plan = Plan::from_parameters(parameters)?;
    if plan.is_empty() {
        return Err(EngineError::new(
            "INVALID_CONTROL",
            "stochastic node has no admitted control envelope",
        ));
    }
    Ok(Box::new(SeededProcessor {
        inner,
        controls: State::new(plan, seed)?,
    }))
}

struct SeededProcessor {
    inner: Box<dyn Processor>,
    controls: State,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Saved {
    version: u8,
    frame: usize,
    controls: Checkpoint,
    inner: Option<Value>,
}

impl Processor for SeededProcessor {
    fn initialize(&mut self, frame: usize) -> Result<()> {
        self.controls.reset()?;
        self.inner.initialize(frame)
    }
    fn prepared_state_bytes_bound(&self) -> Result<usize> {
        self.inner
            .prepared_state_bytes_bound()?
            .checked_add(self.controls.state_bytes()?)
            .and_then(|v| v.checked_add(self.controls.checkpoint_bytes_bound()))
            .ok_or_else(|| {
                EngineError::new("RESOURCE_LIMIT", "stochastic processor state is too large")
            })
    }
    fn process(
        &mut self,
        ctx: &ProcessContext,
        inputs: Inputs<'_>,
        output: &mut AudioBlock,
    ) -> Result<()> {
        self.inner.process(
            &ProcessContext {
                stochastic: Some(&self.controls),
                sample_rate: ctx.sample_rate,
                absolute_frame: ctx.absolute_frame,
                frames: ctx.frames,
            },
            inputs,
            output,
        )
    }
    fn configure_input_end(&mut self, end: Option<usize>) -> Result<()> {
        self.inner.configure_input_end(end)
    }
    fn finite_tail_frames(&self) -> usize {
        self.inner.finite_tail_frames()
    }
    fn checkpoint_at(&self, frame: usize) -> Result<Option<Value>> {
        Ok(Some(serde_json::to_value(Saved {
            version: 1,
            frame,
            controls: self.controls.checkpoint(),
            inner: self.inner.checkpoint_at(frame)?,
        })?))
    }
    fn restore_checkpoint_at(&mut self, state: &Value, frame: usize) -> Result<()> {
        let saved: Saved = serde_json::from_value(state.clone()).map_err(|_| {
            EngineError::new(
                "INVALID_CHECKPOINT",
                "stochastic processor state is malformed",
            )
        })?;
        if saved.version != 1
            || saved.frame != frame
            || saved.inner.is_some() != self.inner.checkpoint_at(frame)?.is_some()
        {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "stochastic processor configuration or clock differs",
            ));
        }
        // Complete graph restoration targets a fresh owner, discarded on failure.
        self.controls.restore(saved.controls)?;
        if let Some(inner) = saved.inner {
            self.inner.restore_checkpoint_at(&inner, frame)?;
        }
        Ok(())
    }
}
