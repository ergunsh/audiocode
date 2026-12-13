//! Fixed-block executor: walks the topologically ordered plan once per
//! 512-frame block, feeding each processor its already-computed inputs
//! into a preallocated, reused output buffer. Buffers are allocated once
//! before the block loop and never reallocated inside it.

use super::processor::{Inputs, ProcessContext, Processor};
use crate::audio::buffer::{AudioBlock, BLOCK_SIZE, DecodedAudio};
use crate::error::{EngineError, Result};
use crate::ir::plan::ExecutionPlan;
use crate::render::audit;
use crate::render::checkpoint;

#[cfg(test)]
use std::sync::Mutex;

#[cfg(test)]
thread_local! {
    pub(crate) static EXECUTED_FRAMES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}
#[cfg(test)]
pub(crate) static EXECUTED_FRAMES_TEST_LOCK: Mutex<()> = Mutex::new(());

/// One state-owning graph execution used by both bounded dev advances and
/// ordinary no-checkpoint renders. Drivers own range/tail/publication policy;
/// this value owns the canonical plan, processor instances, and frame cursor.
pub(crate) struct RetainedGraphExecution {
    plan: ExecutionPlan,
    processors: Vec<Box<dyn Processor>>,
    buffers: Vec<AudioBlock>,
    sample_rate: u32,
    source_active_end_frame: usize,
    cursor: usize,
    initialized_frame: usize,
}

impl RetainedGraphExecution {
    pub(crate) fn new(
        plan: ExecutionPlan,
        processors: Vec<Box<dyn Processor>>,
        sample_rate: u32,
        source_active_end_frame: usize,
    ) -> Result<Self> {
        let mut execution = Self {
            buffers: vec![AudioBlock::new(); plan.nodes.len()],
            plan,
            processors,
            sample_rate,
            source_active_end_frame,
            cursor: 0,
            initialized_frame: 0,
        };
        execution.initialize(0)?;
        Ok(execution)
    }

    /// Reset recurrent owners at the anchor without loading assets or replaying
    /// earlier frames. This starts a new history; it is never an exact seek.
    pub(crate) fn initialize(&mut self, frame: usize) -> Result<()> {
        if frame > i64::MAX as usize {
            return Err(EngineError::new(
                "RESOURCE_LIMIT",
                "graph anchor is too large",
            ));
        }
        for processor in &mut self.processors {
            processor.initialize(frame)?;
        }
        for block in &mut self.buffers {
            block.clear(BLOCK_SIZE);
        }
        self.cursor = frame;
        self.initialized_frame = frame;
        Ok(())
    }

    pub(crate) fn admit_stochastic(
        &self,
        budget: &mut super::stochastic_admission::Budget,
        frames: usize,
    ) -> Result<()> {
        budget.plan(&self.plan, self.sample_rate, frames)
    }
    pub(crate) fn node_count(&self) -> usize {
        self.plan.nodes.len()
    }

    pub(crate) fn cursor(&self) -> usize {
        self.cursor
    }

    pub(crate) fn target_structural_hash(&self) -> &str {
        &self.plan.nodes[self.plan.root_index].ir.structural_hash
    }

    pub(crate) fn prepared_state_bytes_bound(&self) -> Result<usize> {
        self.processors
            .iter()
            .try_fold(2048_usize, |total, processor| {
                total
                    .checked_add(processor.prepared_state_bytes_bound()?)
                    .and_then(|value| value.checked_add(256))
                    .ok_or_else(|| {
                        EngineError::new("RESOURCE_LIMIT", "prepared graph state is too large")
                    })
            })
    }

    pub(crate) fn checkpoint_state_bytes_bound(&self) -> Result<usize> {
        if self.cursor != 0 {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "graph state admission requires a fresh executor",
            ));
        }
        let state: serde_json::Value =
            serde_json::from_slice(&self.capture_complete_checkpoint(0)?)?;
        checkpoint::fixed_shape_state_bytes_bound(&state)
    }

    pub(crate) fn capture_complete_checkpoint(&self, frame: usize) -> Result<Vec<u8>> {
        if self.initialized_frame != 0 {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "initialized graph history is not an Exact/Fast checkpoint",
            ));
        }
        if frame != self.cursor {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "graph checkpoint frame differs from its execution cursor",
            ));
        }
        checkpoint::capture_complete_graph(&self.plan, &self.processors, frame)
    }

    pub(crate) fn restore_complete_checkpoint(&mut self, bytes: &[u8], frame: usize) -> Result<()> {
        if self.cursor != 0 {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "complete graph restore requires a fresh execution",
            ));
        }
        checkpoint::restore_complete_graph(&self.plan, &mut self.processors, bytes, frame)?;
        self.cursor = frame;
        Ok(())
    }

    pub(crate) fn advance(&mut self, frames: usize) -> Result<DecodedAudio> {
        let next_cursor = self.cursor.checked_add(frames).ok_or_else(|| {
            EngineError::new("RESOURCE_LIMIT", "graph execution cursor is too large")
        })?;
        let audio = process_prepared(
            &self.plan,
            &mut self.processors,
            &mut self.buffers,
            self.sample_rate,
            self.cursor,
            frames,
            self.source_active_end_frame,
        )?;
        self.cursor = next_cursor;
        Ok(audio)
    }
}

pub(crate) fn execute(
    plan: &ExecutionPlan,
    processors: Vec<Box<dyn Processor>>,
    sample_rate: u32,
    frames: usize,
    source_active_frames: usize,
) -> Result<DecodedAudio> {
    let latency = super::graph_timing::latency_frames(plan)?;
    let processing_frames = frames
        .checked_add(latency)
        .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "graph extent is too large"))?;
    let (mut audio, _) = execute_from(
        plan,
        processors,
        sample_rate,
        0,
        processing_frames,
        source_active_frames,
    )?;
    for channel in &mut audio.data {
        channel.drain(..latency);
    }
    Ok(audio)
}

pub(crate) fn execute_from(
    plan: &ExecutionPlan,
    mut processors: Vec<Box<dyn Processor>>,
    sample_rate: u32,
    absolute_start_frame: usize,
    frames: usize,
    source_active_end_frame: usize,
) -> Result<(DecodedAudio, Vec<Box<dyn Processor>>)> {
    let mut buffers = vec![AudioBlock::new(); plan.nodes.len()];
    let audio = process_prepared(
        plan,
        &mut processors,
        &mut buffers,
        sample_rate,
        absolute_start_frame,
        frames,
        source_active_end_frame,
    )?;
    Ok((audio, processors))
}

#[allow(clippy::too_many_arguments)]
fn process_prepared(
    plan: &ExecutionPlan,
    processors: &mut [Box<dyn Processor>],
    buffers: &mut [AudioBlock],
    sample_rate: u32,
    absolute_start_frame: usize,
    frames: usize,
    source_active_end_frame: usize,
) -> Result<DecodedAudio> {
    audit::record_graph(frames, plan.nodes.len());
    #[cfg(test)]
    EXECUTED_FRAMES.set(EXECUTED_FRAMES.get() + frames);
    let mut output = DecodedAudio {
        channels: 2,
        sample_rate,
        data: vec![vec![0.0; frames], vec![0.0; frames]],
    };
    let mut frame = 0;
    while frame < frames {
        let block_frames = (frames - frame).min(BLOCK_SIZE);
        for (index, (node, processor)) in plan.nodes.iter().zip(processors.iter_mut()).enumerate() {
            let (previous, current_and_after) = buffers.split_at_mut(index);
            let output_block = &mut current_and_after[0];
            output_block.clear(block_frames);
            let ctx = ProcessContext {
                stochastic: None,
                sample_rate,
                absolute_frame: absolute_start_frame + frame,
                frames: block_frames,
            };
            let inputs = Inputs::new(previous, &node.input_indices);
            processor.process(&ctx, inputs, output_block)?;
            if node.input_indices.is_empty()
                && absolute_start_frame + frame + block_frames > source_active_end_frame
            {
                let inactive_from = source_active_end_frame
                    .saturating_sub(absolute_start_frame + frame)
                    .min(block_frames);
                output_block.left[inactive_from..block_frames].fill(0.0);
                output_block.right[inactive_from..block_frames].fill(0.0);
            }
        }
        let root = &buffers[plan.root_index];
        output.data[0][frame..frame + block_frames].copy_from_slice(&root.left[..block_frames]);
        output.data[1][frame..frame + block_frames].copy_from_slice(&root.right[..block_frames]);
        frame += block_frames;
    }
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dsp::{factory, graph_timing};
    use crate::ir::{load::load_project, plan::compile_plan};
    use std::path::PathBuf;

    fn execution(fixture: &str) -> RetainedGraphExecution {
        // Fixtures come from ordinary SDK programs via npm run fixtures.
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures")
            .join(fixture);
        let (project, _, _) = load_project(&path).unwrap();
        let graph = &project.dsp_graphs["main"];
        let plan = compile_plan(graph, &graph.root).unwrap();
        let processors = plan
            .nodes
            .iter()
            .map(|node| factory::create(&node.ir, 48_000, 19, None).unwrap())
            .collect();
        let end = 48_000 * 3600;
        let processors = graph_timing::prepare(&plan, processors, end).unwrap();
        RetainedGraphExecution::new(plan, processors, 48_000, end).unwrap()
    }

    #[test]
    fn prepared_graph_initialization_reuses_storage_and_has_partition_invariant_new_history() {
        for fixture in [
            "checkpoint-generated-project.ir.json",
            "checkpoint-delay-project.ir.json",
        ] {
            let mut retained = execution(fixture);
            assert!(
                retained.capture_complete_checkpoint(0).unwrap().len()
                    <= retained.prepared_state_bytes_bound().unwrap()
            );
            let addresses = retained
                .buffers
                .iter()
                .map(|block| (block.left.as_ptr(), block.right.as_ptr()))
                .collect::<Vec<_>>();
            for anchor in [0, 17, 48_000 * 90, 0, 48_000 * 180] {
                retained.advance(1031).unwrap();
                retained.initialize(anchor).unwrap();
                assert_eq!(retained.cursor(), anchor);
                if anchor != 0 {
                    assert_eq!(
                        retained
                            .capture_complete_checkpoint(anchor)
                            .unwrap_err()
                            .code,
                        "INVALID_CHECKPOINT"
                    );
                }
                let mut fresh = execution(fixture);
                fresh.initialize(anchor).unwrap();
                let expected = fresh.advance(2049).unwrap();
                let mut actual = [Vec::new(), Vec::new()];
                for frames in [1, 17, 511, 997, 523] {
                    let audio = retained.advance(frames).unwrap();
                    for (destination, channel) in actual.iter_mut().zip(audio.data) {
                        destination.extend(channel);
                    }
                }
                assert_eq!(
                    actual.as_slice(),
                    expected.data.as_slice(),
                    "{fixture} at {anchor}"
                );
                assert!(actual.iter().flatten().all(|x| x.is_finite()));
                assert!(actual.iter().flatten().any(|x| *x != 0.0));
                assert_eq!(
                    addresses,
                    retained
                        .buffers
                        .iter()
                        .map(|block| { (block.left.as_ptr(), block.right.as_ptr()) })
                        .collect::<Vec<_>>()
                );
            }
        }
    }
}
