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
    start: usize,
    frames: usize,
}

impl SamplePlayer {
    pub(crate) fn new(audio: DecodedAudio) -> Self {
        Self::shared(Arc::new(audio))
    }

    pub(crate) fn shared(audio: Arc<DecodedAudio>) -> Self {
        let frames = audio.frames();
        Self {
            audio,
            start: 0,
            frames,
        }
    }

    /// Bounds have already been checked against this immutable source by
    /// clip admission. Trailing timeline frames retain the ordinary silence.
    pub(crate) fn window(audio: Arc<DecodedAudio>, start: usize, frames: usize) -> Self {
        debug_assert!(start <= audio.frames() && frames <= audio.frames() - start);
        Self {
            audio,
            start,
            frames,
        }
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
            let local = ctx.absolute_frame + frame;
            if local >= self.frames {
                break;
            }
            let source_frame = self.start + local;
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
