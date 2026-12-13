//! Plays back a pre-decoded, transform-applied, resampled sample buffer at
//! its absolute frame position. The buffer itself is prepared by the assets
//! module before construction — this processor never touches the
//! filesystem, a project root, or the asset registry.

use super::processor::{Inputs, ProcessContext, Processor};
use crate::audio::buffer::{AudioBlock, DecodedAudio};
use crate::error::Result;
use std::sync::Arc;

pub(crate) struct SamplePlayer {
    audio: Arc<DecodedAudio>,
}

impl SamplePlayer {
    pub(crate) fn new(audio: DecodedAudio) -> Self {
        Self {
            audio: Arc::new(audio),
        }
    }

    pub(crate) fn shared(audio: Arc<DecodedAudio>) -> Self {
        Self { audio }
    }
}

impl Processor for SamplePlayer {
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
        for frame in 0..ctx.frames {
            let source_frame = ctx.absolute_frame + frame;
            if source_frame >= self.audio.frames() {
                break;
            }
            output.left[frame] = self.audio.data[0][source_frame];
            output.right[frame] = if self.audio.channels > 1 {
                self.audio.data[1][source_frame]
            } else {
                self.audio.data[0][source_frame]
            };
        }
        Ok(())
    }
}
