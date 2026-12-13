//! Bounded independent source work in the shared DSP pool. Event application and output reduction stay
//! on the owner thread in their original order.
use super::PlayableLayer;
use crate::audio::buffer::{AudioBlock, BLOCK_SIZE};
use crate::error::Result;
use crate::render::workers;

pub(super) struct LayerOutput {
    pub(super) audio: AudioBlock,
    pub(super) silent: bool,
}

pub(super) struct Workspace {
    pub(super) outputs: Vec<LayerOutput>,
    pub(super) workers: usize,
    #[cfg(test)]
    pub(super) parallel_blocks: usize,
}

impl Workspace {
    pub(super) fn new(layers: usize) -> Self {
        Self {
            #[cfg(test)]
            parallel_blocks: 0,
            outputs: (0..layers)
                .map(|_| LayerOutput {
                    audio: AudioBlock::new(),
                    silent: true,
                })
                .collect(),
            workers: workers::count(),
        }
    }

    pub(super) fn render_if_parallel(
        &mut self,
        layers: &mut [PlayableLayer],
        frames: usize,
        at: u64,
    ) -> Result<bool> {
        let workers = self.workers.min(4).min(layers.len());
        if workers < 2
            || frames < 128
            || layers
                .iter()
                .map(|layer| {
                    (0..layer.allocator.max_voices())
                        .filter(|&slot| layer.program.slot_is_active(slot))
                        .count()
                })
                .sum::<usize>()
                < 4
        {
            return Ok(false);
        }
        #[cfg(test)]
        {
            self.parallel_blocks += 1;
        }
        // A sectioned score can have hundreds of placements but only a
        // handful sounding. Advance drained owners locally, in source order,
        // so only layers needing DSP enter the bounded worker pool.
        let jobs = layers
            .iter_mut()
            .zip(&mut self.outputs)
            .filter_map(|(layer, output)| {
                output.silent = layer.program.advance_silent(frames, at);
                (!output.silent).then_some((layer, output))
            })
            .collect();
        workers::for_each_ordered(jobs, |(layer, output)| {
            // -0 preserves the contribution's IEEE bits, including both zero signs.
            output.audio.left[..frames].fill(-0.0);
            output.audio.right[..frames].fill(-0.0);
            layer
                .program
                .render_add(&mut output.audio, frames, layer.gain, at)
        })?;
        Ok(true)
    }
}

pub(super) fn workspace_bytes(layers: usize) -> Result<usize> {
    crate::render::preparation::add(
        std::mem::size_of::<Workspace>() + 512,
        crate::render::preparation::multiply(
            layers,
            BLOCK_SIZE * 8 + std::mem::size_of::<LayerOutput>() + 512,
        )?,
    )
}

pub(super) fn add(
    layer: &mut PlayableLayer,
    output: &mut AudioBlock,
    mut tap: Option<&mut AudioBlock>,
    frames: usize,
    at: u64,
    prepared: Option<&AudioBlock>,
) -> Result<()> {
    if let Some(source) = prepared {
        for frame in 0..frames {
            output.left[frame] += source.left[frame];
            output.right[frame] += source.right[frame];
            if let Some(tap) = tap.as_deref_mut() {
                tap.left[frame] += source.left[frame];
                tap.right[frame] += source.right[frame];
            }
        }
        Ok(())
    } else if let Some(tap) = tap {
        layer
            .program
            .render_add_tapped(output, tap, frames, layer.gain, at)
    } else {
        layer.program.render_add(output, frames, layer.gain, at)
    }
}
