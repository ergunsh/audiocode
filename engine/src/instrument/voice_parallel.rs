//! Independent voices share the bounded DSP pool. Their samples are
//! reduced by the original frame/slot walk; scratch is never checkpoint state.
use super::*;
use rayon::prelude::*;

struct VoiceBlock {
    samples: Vec<[f32; 2]>,
    active_frames: usize,
    error: Option<(usize, EngineError)>,
}

pub(super) struct Workspace {
    blocks: Vec<VoiceBlock>,
    #[cfg(test)]
    pub(super) enabled: bool,
    #[cfg(test)]
    pub(super) blocks_run: usize,
}

fn slots(_spec: &SubtractiveSpec, voices: usize) -> usize {
    if voices >= 2 { voices } else { 0 }
}

pub(crate) fn workspace_bytes(spec: &SubtractiveSpec, voices: usize) -> Result<usize> {
    crate::render::preparation::add(
        std::mem::size_of::<Workspace>(),
        crate::render::preparation::multiply(
            slots(spec, voices),
            BLOCK_SIZE * 8 + std::mem::size_of::<VoiceBlock>(),
        )?,
    )
}

impl Workspace {
    pub(super) fn new(spec: &SubtractiveSpec, voices: usize) -> Self {
        Self {
            blocks: (0..slots(spec, voices))
                .map(|_| VoiceBlock {
                    samples: vec![[0.0; 2]; BLOCK_SIZE],
                    active_frames: 0,
                    error: None,
                })
                .collect(),
            #[cfg(test)]
            enabled: true,
            #[cfg(test)]
            blocks_run: 0,
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) fn render(
        &mut self,
        voices: &mut [Voice],
        spec: &SubtractiveSpec,
        rate: u32,
        start: u64,
        source_end: Option<usize>,
        frames: usize,
        audited: bool,
    ) -> Result<Option<usize>> {
        #[cfg(test)]
        if !self.enabled {
            return Ok(None);
        }
        if self.blocks.is_empty()
            || frames < 128
            || crate::render::workers::count() < 2
            || voices.iter().filter(|voice| voice.active).count() < 2
        {
            return Ok(None);
        }
        #[cfg(test)]
        {
            self.blocks_run += 1;
        }
        crate::render::workers::install(|| {
            self.blocks
                .par_iter_mut()
                .zip(voices.par_iter_mut())
                .for_each(|(block, voice)| {
                    block.active_frames = 0;
                    block.error = None;
                    if !voice.active && voice.output.is_none() {
                        block.samples[..frames].fill([0.0; 2]);
                        return;
                    }
                    for frame in 0..frames {
                        let at = start + frame as u64;
                        if source_end.is_some_and(|end| at >= end as u64) {
                            voice.active = false;
                        }
                        if audited && voice.active {
                            block.active_frames += 1;
                        }
                        let sample = if spec.graph.is_some() {
                            voice.render_graph(spec, rate, at)
                        } else {
                            // The serial shared-filter optimization admits only
                            // stateless project controls. Resolving them per voice
                            // preserves both arithmetic and all control histories.
                            let mut filter = FrameFilter {
                                shared: false,
                                coefficients: None,
                            };
                            voice
                                .render_sample(spec, rate, at, &mut filter)
                                .map(|sample| [sample, 0.0])
                        };
                        match sample {
                            Ok(sample) => block.samples[frame] = sample,
                            Err(error) => {
                                block.error = Some((frame, error));
                                break;
                            }
                        }
                    }
                });
        })?;
        // The original walk reports the earliest frame, then the earliest
        // voice slot. Join all voices before choosing that same failure.
        let mut failure: Option<(usize, usize, EngineError)> = None;
        let mut active = 0;
        for (slot, block) in self.blocks.iter_mut().enumerate() {
            active += block.active_frames;
            if let Some((frame, error)) = block.error.take() {
                if failure
                    .as_ref()
                    .is_none_or(|(old_frame, old_slot, _)| (frame, slot) < (*old_frame, *old_slot))
                {
                    failure = Some((frame, slot, error));
                }
            }
        }
        if let Some((_, _, error)) = failure {
            return Err(error);
        }
        Ok(Some(active))
    }

    #[inline]
    pub(super) fn sample(&self, slot: usize, frame: usize) -> [f32; 2] {
        self.blocks[slot].samples[frame]
    }
}
