//! Zero-input constant and single-sample generators. Grouped together since
//! neither fits `oscillator` or `noise`: `dc` emits a fixed level, `impulse`
//! fires once at the very start of the render and stays silent after.

use super::processor::{Inputs, ProcessContext, Processor};
use crate::audio::buffer::AudioBlock;
use crate::error::{EngineError, Result};
use crate::value::finite_number;
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub(crate) struct Dc {
    value: f32,
}

impl Dc {
    pub(crate) fn new(parameters: &Value) -> Result<Self> {
        Ok(Self {
            value: finite_number(parameters, "value")? as f32,
        })
    }
}

impl Processor for Dc {
    fn prepared_state_bytes_bound(&self) -> Result<usize> {
        Ok(0)
    }

    fn initialize(&mut self, _absolute_frame: usize) -> Result<()> {
        Ok(())
    }
    fn process(
        &mut self,
        ctx: &ProcessContext,
        _inputs: Inputs<'_>,
        output: &mut AudioBlock,
    ) -> Result<()> {
        output.left[..ctx.frames].fill(self.value);
        output.right[..ctx.frames].fill(self.value);
        Ok(())
    }
}

#[derive(Default)]
pub(crate) struct Impulse {
    fired: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ImpulseCheckpoint {
    kind: String,
    fired: bool,
}

impl Impulse {
    pub(crate) fn new() -> Self {
        Self::default()
    }
}

impl Processor for Impulse {
    fn prepared_state_bytes_bound(&self) -> Result<usize> {
        Ok(1024)
    }

    fn initialize(&mut self, absolute_frame: usize) -> Result<()> {
        self.fired = absolute_frame != 0;
        Ok(())
    }
    fn process(
        &mut self,
        ctx: &ProcessContext,
        _inputs: Inputs<'_>,
        output: &mut AudioBlock,
    ) -> Result<()> {
        if !self.fired && ctx.frames > 0 {
            output.left[0] = 1.0;
            output.right[0] = 1.0;
            self.fired = true;
        }
        Ok(())
    }

    fn checkpoint(&self) -> Result<Option<Value>> {
        Ok(Some(serde_json::to_value(ImpulseCheckpoint {
            kind: "impulse-v1".into(),
            fired: self.fired,
        })?))
    }

    fn restore_checkpoint(&mut self, state: &Value) -> Result<()> {
        let restored: ImpulseCheckpoint = serde_json::from_value(state.clone()).map_err(|_| {
            EngineError::new("INVALID_CHECKPOINT", "impulse checkpoint shape is invalid")
        })?;
        if restored.kind != "impulse-v1" || !restored.fired {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "impulse checkpoint progress is incompatible",
            ));
        }
        self.fired = true;
        Ok(())
    }
}
