//! Seeded xorshift64 noise generator with white/pink/brown/blue coloring.

use super::processor::{Inputs, ProcessContext, Processor};
use crate::audio::buffer::AudioBlock;
use crate::error::{EngineError, Result};
use crate::value::string_param;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

#[derive(Clone, Copy)]
enum Kind {
    White = 0,
    Pink = 1,
    Brown = 2,
    Blue = 3,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NoiseCheckpoint {
    kind: String,
    state: u64,
    color_a: f32,
    color_b: f32,
}

pub(crate) struct Noise {
    kind: Kind,
    state: u64,
    initial_state: u64,
    color_a: f32,
    color_b: f32,
}

impl Noise {
    pub(crate) fn new(
        parameters: &Value,
        seed: i64,
        random_stream_id: Option<&str>,
    ) -> Result<Self> {
        let kind = match string_param(parameters, "kind")? {
            "white" => Kind::White,
            "pink" => Kind::Pink,
            "brown" => Kind::Brown,
            "blue" => Kind::Blue,
            other => {
                return Err(EngineError::new(
                    "INVALID_IR",
                    format!("unknown noise kind: {other}"),
                ));
            }
        };
        let stream = random_stream_id.unwrap_or("root");
        let digest = Sha256::digest(format!("{seed}:{stream}").as_bytes());
        let mut bytes = [0u8; 8];
        bytes.copy_from_slice(&digest[..8]);
        let state = u64::from_le_bytes(bytes).max(1);
        Ok(Self {
            kind,
            state,
            initial_state: state,
            color_a: 0.0,
            color_b: 0.0,
        })
    }
}

impl Processor for Noise {
    fn prepared_state_bytes_bound(&self) -> Result<usize> {
        Ok(1024)
    }

    fn initialize(&mut self, _absolute_frame: usize) -> Result<()> {
        self.state = self.initial_state;
        self.color_a = 0.0;
        self.color_b = 0.0;
        Ok(())
    }
    fn process(
        &mut self,
        ctx: &ProcessContext,
        _inputs: Inputs<'_>,
        output: &mut AudioBlock,
    ) -> Result<()> {
        #[cfg(feature = "blood")]
        {
            let mut color = [self.color_a, self.color_b];
            super::blood::noise(
                self.kind as u32,
                std::slice::from_mut(&mut self.state),
                &mut color,
                &mut output.left[..ctx.frames],
                &mut output.right[..ctx.frames],
            )?;
            [self.color_a, self.color_b] = color;
        }
        #[cfg(not(feature = "blood"))]
        for index in 0..ctx.frames {
            self.state ^= self.state << 13;
            self.state ^= self.state >> 7;
            self.state ^= self.state << 17;
            let white = ((self.state >> 40) as u32 as f32 / 16_777_215.0) * 2.0 - 1.0;
            let value = match self.kind {
                Kind::White => white,
                Kind::Pink => {
                    self.color_a = 0.98 * self.color_a + 0.02 * white;
                    0.55 * white + 1.8 * self.color_a
                }
                Kind::Brown => {
                    self.color_a = (self.color_a + white * 0.02).clamp(-1.0, 1.0);
                    self.color_a
                }
                Kind::Blue => {
                    let value = white - self.color_b;
                    self.color_b = white;
                    value * 0.5
                }
            };
            output.left[index] = value;
            output.right[index] = value;
        }
        Ok(())
    }

    fn checkpoint(&self) -> Result<Option<Value>> {
        Ok(Some(serde_json::to_value(NoiseCheckpoint {
            kind: "noise-v1".into(),
            state: self.state,
            color_a: self.color_a,
            color_b: self.color_b,
        })?))
    }

    fn restore_checkpoint(&mut self, state: &Value) -> Result<()> {
        let restored: NoiseCheckpoint = serde_json::from_value(state.clone()).map_err(|_| {
            EngineError::new("INVALID_CHECKPOINT", "noise checkpoint shape is invalid")
        })?;
        if restored.kind != "noise-v1"
            || restored.state == 0
            || !restored.color_a.is_finite()
            || !restored.color_b.is_finite()
        {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "noise checkpoint state is incompatible or non-finite",
            ));
        }
        self.state = restored.state;
        self.color_a = restored.color_a;
        self.color_b = restored.color_b;
        Ok(())
    }
}
