//! Physical input alignment and logical clocks around graph processors.
//! Checkpoints preserve physical ring progress and each inner logical clock.
use super::processor::{Inputs, ProcessContext, Processor};
use crate::audio::buffer::{AudioBlock, BLOCK_SIZE};
use crate::error::{EngineError, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone)]
struct InputDelay {
    samples: Vec<[f32; 2]>,
    cursor: usize,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DelayCheckpoint {
    cursor: usize,
    sample_bits: Vec<[u32; 2]>,
}
impl InputDelay {
    fn new(frames: usize) -> Self {
        Self {
            samples: vec![[0.0; 2]; frames],
            cursor: 0,
        }
    }
    fn process(&mut self, sample: [f32; 2]) -> [f32; 2] {
        let output = self.samples[self.cursor];
        self.samples[self.cursor] = sample;
        self.cursor = (self.cursor + 1) % self.samples.len();
        output
    }
    fn checkpoint(&self, frame: usize) -> Result<DelayCheckpoint> {
        if self.cursor != frame % self.samples.len() {
            return Err(invalid(
                "graph alignment cursor differs from the physical frame",
            ));
        }
        Ok(DelayCheckpoint {
            cursor: self.cursor,
            sample_bits: self
                .samples
                .iter()
                .map(|pair| pair.map(f32::to_bits))
                .collect(),
        })
    }
    fn restored(&self, state: DelayCheckpoint, frame: usize) -> Result<Self> {
        if state.sample_bits.len() != self.samples.len()
            || state.cursor != frame % self.samples.len()
        {
            return Err(invalid(
                "graph alignment topology or progress is incompatible",
            ));
        }
        for (index, pair) in state.sample_bits.iter().enumerate() {
            if pair.iter().any(|bits| {
                !f32::from_bits(*bits).is_finite()
                    || (frame < self.samples.len() && index >= frame && *bits != 0)
            }) {
                return Err(invalid("graph alignment sample state is invalid"));
            }
        }
        Ok(Self {
            samples: state
                .sample_bits
                .into_iter()
                .map(|pair| pair.map(f32::from_bits))
                .collect(),
            cursor: state.cursor,
        })
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Checkpoint {
    kind: String,
    version: String,
    physical_frame: usize,
    input_latency_frames: usize,
    delays: Vec<Option<DelayCheckpoint>>,
    inner: Option<Value>,
}
fn invalid(message: &str) -> EngineError {
    EngineError::new("INVALID_CHECKPOINT", message)
}

pub(crate) struct TimedProcessor {
    inner: Box<dyn Processor>,
    inner_stateful: bool,
    input_latency: usize,
    delays: Vec<Option<InputDelay>>,
    aligned: Vec<AudioBlock>,
    indices: Vec<usize>,
    scratch: AudioBlock,
}
impl TimedProcessor {
    pub(crate) fn new(
        inner: Box<dyn Processor>,
        inner_stateful: bool,
        input_latencies: &[usize],
    ) -> Self {
        let input_latency = input_latencies.iter().copied().max().unwrap_or(0);
        Self {
            inner,
            inner_stateful,
            input_latency,
            delays: input_latencies
                .iter()
                .map(|latency| {
                    let delay = input_latency - latency;
                    (delay > 0).then(|| InputDelay::new(delay))
                })
                .collect(),
            aligned: vec![AudioBlock::new(); input_latencies.len()],
            indices: (0..input_latencies.len()).collect(),
            scratch: AudioBlock::new(),
        }
    }
    pub(crate) fn has_state(&self) -> bool {
        self.inner_stateful || self.delays.iter().any(Option::is_some)
    }
}
impl Processor for TimedProcessor {
    fn prepared_state_bytes_bound(&self) -> Result<usize> {
        let mut bytes = self.inner.prepared_state_bytes_bound()?;
        for delay in &self.delays {
            let extra = super::processor::state_reservation(
                delay.as_ref().map_or(0, |delay| delay.samples.len()),
                size_of::<[f32; 2]>(),
                256,
            )?;
            bytes = bytes.checked_add(extra).ok_or_else(|| {
                EngineError::new("RESOURCE_LIMIT", "prepared alignment state is too large")
            })?;
        }
        bytes
            .checked_add(1024)
            .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "prepared timing state is too large"))
    }

    fn initialize(&mut self, absolute_frame: usize) -> Result<()> {
        self.inner
            .initialize(absolute_frame.saturating_sub(self.input_latency))?;
        for delay in self.delays.iter_mut().flatten() {
            delay.samples.fill([0.0; 2]);
            delay.cursor = absolute_frame % delay.samples.len();
        }
        for block in &mut self.aligned {
            block.clear(BLOCK_SIZE);
        }
        self.scratch.clear(BLOCK_SIZE);
        Ok(())
    }
    fn process(
        &mut self,
        ctx: &ProcessContext,
        inputs: Inputs<'_>,
        output: &mut AudioBlock,
    ) -> Result<()> {
        if ctx.frames > BLOCK_SIZE
            || ctx.absolute_frame.checked_add(ctx.frames).is_none()
            || inputs.iter().count() != self.aligned.len()
        {
            return Err(EngineError::new(
                "INVALID_BLOCK",
                "graph timing block shape is invalid",
            ));
        }
        output.clear(ctx.frames);
        for (slot, (aligned, delay)) in self.aligned.iter_mut().zip(&mut self.delays).enumerate() {
            let source = inputs.get(slot).expect("input extent was validated");
            for frame in 0..ctx.frames {
                let input = [source.left[frame], source.right[frame]];
                let sample = match delay {
                    Some(delay) => delay.process(input),
                    None => input,
                };
                aligned.left[frame] = sample[0];
                aligned.right[frame] = sample[1];
            }
        }
        let skip = self
            .input_latency
            .saturating_sub(ctx.absolute_frame)
            .min(ctx.frames);
        if skip == ctx.frames {
            return Ok(());
        }
        let frames = ctx.frames - skip;
        for aligned in &mut self.aligned {
            aligned.left.copy_within(skip..ctx.frames, 0);
            aligned.right.copy_within(skip..ctx.frames, 0);
        }
        self.scratch.clear(frames);
        self.inner.process(
            &ProcessContext {
                stochastic: ctx.stochastic,
                sample_rate: ctx.sample_rate,
                absolute_frame: ctx.absolute_frame + skip - self.input_latency,
                frames,
            },
            Inputs::new(&self.aligned, &self.indices),
            &mut self.scratch,
        )?;
        output.left[skip..ctx.frames].copy_from_slice(&self.scratch.left[..frames]);
        output.right[skip..ctx.frames].copy_from_slice(&self.scratch.right[..frames]);
        Ok(())
    }
    fn checkpoint(&self) -> Result<Option<Value>> {
        Err(invalid(
            "graph timing checkpoints require an explicit physical frame",
        ))
    }
    fn checkpoint_at(&self, frame: usize) -> Result<Option<Value>> {
        let inner = self
            .inner
            .checkpoint_at(frame.saturating_sub(self.input_latency))?;
        if inner.is_some() != self.inner_stateful {
            return Err(invalid(
                "graph timing inner state differs from the admitted processor",
            ));
        }
        if !self.has_state() {
            return Ok(None);
        }
        let delays = self
            .delays
            .iter()
            .map(|delay| {
                delay
                    .as_ref()
                    .map(|delay| delay.checkpoint(frame))
                    .transpose()
            })
            .collect::<Result<Vec<_>>>()?;
        Ok(Some(serde_json::to_value(Checkpoint {
            kind: "graph-timing".into(),
            version: "1".into(),
            physical_frame: frame,
            input_latency_frames: self.input_latency,
            delays,
            inner,
        })?))
    }
    fn restore_checkpoint_at(&mut self, value: &Value, frame: usize) -> Result<()> {
        let state: Checkpoint = serde_json::from_value(value.clone())
            .map_err(|_| invalid("graph timing state is malformed"))?;
        if state.kind != "graph-timing"
            || state.version != "1"
            || state.physical_frame != frame
            || state.input_latency_frames != self.input_latency
            || state.delays.len() != self.delays.len()
            || state.inner.is_some() != self.inner_stateful
            || !self.has_state()
        {
            return Err(invalid(
                "graph timing configuration or progress is incompatible",
            ));
        }
        let delays = self
            .delays
            .iter()
            .zip(state.delays)
            .map(|(delay, state)| match (delay, state) {
                (None, None) => Ok(None),
                (Some(delay), Some(state)) => delay.restored(state, frame).map(Some),
                _ => Err(invalid("graph alignment input linkage is incompatible")),
            })
            .collect::<Result<Vec<_>>>()?;
        // The complete graph owner restores only into a fresh executor and
        // discards it on any error, as for existing nested processor state.
        if let Some(inner) = state.inner {
            self.inner
                .restore_checkpoint_at(&inner, frame.saturating_sub(self.input_latency))?;
        }
        self.delays = delays;
        Ok(())
    }
}

pub(crate) struct NodeTiming {
    pub(crate) input_latency: usize,
    pub(crate) output_latency: usize,
    pub(crate) inner_stateful: bool,
    pub(crate) alignment_stateful: bool,
}
pub(crate) fn plan_timings(plan: &crate::ir::plan::ExecutionPlan) -> Result<Vec<NodeTiming>> {
    let mut timings: Vec<NodeTiming> = Vec::with_capacity(plan.nodes.len());
    for node in &plan.nodes {
        let input_latency = node
            .input_indices
            .iter()
            .map(|index| timings[*index].output_latency)
            .max()
            .unwrap_or(0);
        let active_nonlinear = node.ir.kind == "clip"
            || node.ir.kind == "saturate"
                && crate::value::unit_value(&node.ir.parameters, "amount", "norm")? as f32 > 0.0;
        let output_latency = input_latency
            .checked_add(if active_nonlinear {
                super::graph_nonlinear::LATENCY
            } else {
                0
            })
            .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "graph latency is too large"))?;
        let inner_stateful = super::stochastic_control::contains(&node.ir.parameters)
            || active_nonlinear
            || matches!(
                node.ir.kind.as_str(),
                "oscillator" | "noise" | "impulse" | "svf12" | "delay" | "convolve"
            );
        let alignment_stateful = node
            .input_indices
            .iter()
            .any(|index| timings[*index].output_latency < input_latency);
        timings.push(NodeTiming {
            input_latency,
            output_latency,
            inner_stateful,
            alignment_stateful,
        });
    }
    Ok(timings)
}
/// Admit added graph timing workspaces before constructing shaper histories or
/// fan-in rings. Existing base-rate processor storage has its own owner bounds.
pub(crate) fn admit_plan(plan: &crate::ir::plan::ExecutionPlan) -> Result<()> {
    workspace_bytes_bound(plan, super::processor::HistoryStorage::Checkpoint).map(|_| ())
}

pub(crate) fn workspace_bytes_bound(
    plan: &crate::ir::plan::ExecutionPlan,
    storage: super::processor::HistoryStorage,
) -> Result<usize> {
    let timings = plan_timings(plan)?;
    let mut memory = plan
        .nodes
        .len()
        .checked_mul(BLOCK_SIZE * 8 + std::mem::size_of::<AudioBlock>())
        .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "graph workspace is too large"))?;
    let mut state = 0_usize;
    let add = |a: usize, b: usize| {
        a.checked_add(b)
            .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "graph timing storage is too large"))
    };
    for (node, timing) in plan.nodes.iter().zip(&timings) {
        if super::stochastic_control::contains(&node.ir.parameters) {
            let controls = super::stochastic_control::Plan::from_parameters(&node.ir.parameters)?;
            memory = add(memory, controls.state_bytes()?)?;
            state = add(state, controls.checkpoint_bytes_bound())?;
        }
        if timing.output_latency > timing.input_latency {
            // Stereo kernel histories/scratch and their compact serialized state.
            memory = add(memory, 128 * 1024)?;
            state = add(state, 80 * 1024)?;
            if node.ir.kind == "saturate" {
                memory = add(memory, super::graph_nonlinear::SATURATION_BATCH_BYTES)?;
                state = add(state, super::graph_nonlinear::SATURATION_BATCH_BYTES)?;
            }
        }
        if timing.input_latency > 0 {
            memory = add(
                memory,
                (node.input_indices.len() + 1)
                    .checked_mul(BLOCK_SIZE * 8 + std::mem::size_of::<AudioBlock>())
                    .ok_or_else(|| {
                        EngineError::new("RESOURCE_LIMIT", "graph input workspace is too large")
                    })?,
            )?;
            state = add(state, 1024)?;
            for index in &node.input_indices {
                let delay = timing.input_latency - timings[*index].output_latency;
                memory = add(
                    memory,
                    delay
                        .checked_mul(8)
                        .and_then(|value| value.checked_add(64))
                        .ok_or_else(|| {
                            EngineError::new("RESOURCE_LIMIT", "graph alignment ring is too large")
                        })?,
                )?;
                // Two maximum-width u32 words, delimiters and cursor metadata.
                state = add(
                    state,
                    delay
                        .checked_mul(24)
                        .and_then(|value| value.checked_add(128))
                        .ok_or_else(|| {
                            EngineError::new("RESOURCE_LIMIT", "graph alignment state is too large")
                        })?,
                )?;
            }
        }
    }
    if memory > 64 * 1024 * 1024
        || (matches!(storage, super::processor::HistoryStorage::Checkpoint)
            && state > super::processor::MAX_CHECKPOINT_STATE_BYTES)
    {
        return Err(EngineError::new(
            "RESOURCE_LIMIT",
            "graph nonlinear/alignment storage exceeds its 64 MiB workspace or 16 MiB checkpoint bound",
        ));
    }
    Ok(memory)
}

pub(crate) fn latency_frames(plan: &crate::ir::plan::ExecutionPlan) -> Result<usize> {
    Ok(plan_timings(plan)?[plan.root_index].output_latency)
}
pub(crate) fn prepare(
    plan: &crate::ir::plan::ExecutionPlan,
    processors: Vec<Box<dyn Processor>>,
    source_end: usize,
    storage: super::processor::HistoryStorage,
) -> Result<Vec<Box<dyn Processor>>> {
    if processors.len() != plan.nodes.len() {
        return Err(EngineError::new(
            "INVALID_IR",
            "graph processor extent differs from its plan",
        ));
    }
    workspace_bytes_bound(plan, storage)?;
    let timings = plan_timings(plan)?;
    let mut support: Vec<Option<usize>> = Vec::with_capacity(processors.len());
    let mut admitted_ends: Vec<usize> = Vec::with_capacity(processors.len());
    let mut result = Vec::with_capacity(processors.len());
    for (index, mut processor) in processors.into_iter().enumerate() {
        let node = &plan.nodes[index];
        let input_end = if node.input_indices.is_empty() {
            Some(source_end)
        } else if node
            .input_indices
            .iter()
            .any(|index| support[*index].is_none())
        {
            None
        } else {
            node.input_indices
                .iter()
                .filter_map(|index| support[*index])
                .max()
        };
        let moving_delay = node.ir.kind == "delay" && super::delay::has_motion(&node.ir.parameters);
        // A moving delay owns a finite cutoff even when an upstream recursive
        // processor has no finite support. The authored source extent bounds
        // that input; known upstream finite tails remain part of its support.
        let admitted_input_end = node
            .input_indices
            .iter()
            .map(|index| admitted_ends[*index])
            .max()
            .unwrap_or(source_end);
        let input_end = if moving_delay {
            input_end.or(Some(admitted_input_end))
        } else {
            input_end
        };
        processor.configure_input_end(input_end)?;
        processor.initialize(0)?;
        let output_end = if node.ir.kind == "svf12" || node.ir.kind == "delay" && !moving_delay {
            None
        } else {
            input_end
                .map(|end| {
                    end.checked_add(processor.finite_tail_frames())
                        .ok_or_else(|| {
                            EngineError::new("RESOURCE_LIMIT", "graph support is too large")
                        })
                })
                .transpose()?
        };
        admitted_ends.push(
            admitted_input_end
                .checked_add(processor.finite_tail_frames())
                .ok_or_else(|| {
                    EngineError::new("RESOURCE_LIMIT", "graph finite extent is too large")
                })?,
        );
        support.push(output_end);
        if timings[index].input_latency > 0 {
            let latencies = node
                .input_indices
                .iter()
                .map(|index| timings[*index].output_latency)
                .collect::<Vec<_>>();
            processor = Box::new(TimedProcessor::new(
                processor,
                timings[index].inner_stateful,
                &latencies,
            ));
        }
        result.push(processor);
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use crate::audio::buffer::AudioBlock;
    use crate::dsp::{
        graph_timing::TimedProcessor,
        processor::{Inputs, ProcessContext, Processor},
    };
    use crate::error::{EngineError, Result};
    use serde_json::{Value, json};
    struct ClockProbe {
        cursor: usize,
        sum: f32,
    }
    impl Processor for ClockProbe {
        fn prepared_state_bytes_bound(&self) -> Result<usize> {
            Ok(1024)
        }

        fn initialize(&mut self, absolute_frame: usize) -> Result<()> {
            self.cursor = absolute_frame;
            self.sum = 0.0;
            Ok(())
        }
        fn process(
            &mut self,
            c: &ProcessContext,
            inputs: Inputs<'_>,
            out: &mut AudioBlock,
        ) -> Result<()> {
            assert_eq!(
                c.absolute_frame, self.cursor,
                "inner logical clock must be contiguous"
            );
            for n in 0..c.frames {
                for input in inputs.iter() {
                    self.sum += input.left[n];
                }
                out.left[n] = self.sum;
                out.right[n] = -self.sum;
            }
            self.cursor += c.frames;
            Ok(())
        }
        fn checkpoint_at(&self, frame: usize) -> Result<Option<Value>> {
            assert_eq!(self.cursor, frame, "capture uses inner logical frame");
            Ok(Some(json!({"frame":frame,"bits":self.sum.to_bits()})))
        }
        fn restore_checkpoint_at(&mut self, state: &Value, frame: usize) -> Result<()> {
            if state["frame"].as_u64() != Some(frame as u64) {
                return Err(EngineError::new("INVALID_CHECKPOINT", "logical frame"));
            }
            self.cursor = frame;
            self.sum = f32::from_bits(state["bits"].as_u64().unwrap() as u32);
            Ok(())
        }
    }
    fn wrapper(lats: &[usize]) -> TimedProcessor {
        TimedProcessor::new(
            Box::new(ClockProbe {
                cursor: 0,
                sum: 0.0,
            }),
            true,
            lats,
        )
    }
    fn source(frame: usize, slot: usize) -> f32 {
        ((frame % 17) as f32 - 8.0) * (slot + 1) as f32 / 64.0
    }
    fn run(p: &mut TimedProcessor, lats: &[usize], start: usize, end: usize) -> Vec<[u32; 2]> {
        let mut output = vec![];
        let mut frame = start;
        let mut partition = 0;
        let indices = (0..lats.len()).collect::<Vec<_>>();
        while frame < end {
            let count = (end - frame).min([1, 127, 511, 2, 79][partition % 5]);
            partition += 1;
            let mut inputs = vec![AudioBlock::new(); lats.len()];
            let mut out = AudioBlock::new();
            for (slot, latency) in lats.iter().enumerate() {
                for n in 0..count {
                    let sample = if frame + n < *latency {
                        0.0
                    } else {
                        source(frame + n - latency, slot)
                    };
                    inputs[slot].left[n] = sample;
                    inputs[slot].right[n] = -sample;
                }
            }
            p.process(
                &ProcessContext {
                    stochastic: None,
                    sample_rate: 48_000,
                    absolute_frame: frame,
                    frames: count,
                },
                Inputs::new(&inputs, &indices),
                &mut out,
            )
            .unwrap();
            output.extend((0..count).map(|n| [out.left[n].to_bits(), out.right[n].to_bits()]));
            frame += count;
        }
        output
    }
    #[test]
    fn aligned_stateless_processors_need_no_checkpoint_and_resume_on_the_logical_clock() {
        struct Stateless;
        impl Processor for Stateless {
            fn prepared_state_bytes_bound(&self) -> Result<usize> {
                Ok(0)
            }

            fn initialize(&mut self, _absolute_frame: usize) -> Result<()> {
                Ok(())
            }
            fn process(
                &mut self,
                ctx: &ProcessContext,
                inputs: Inputs<'_>,
                out: &mut AudioBlock,
            ) -> Result<()> {
                let input = inputs.get(0).unwrap();
                for frame in 0..ctx.frames {
                    out.left[frame] = input.left[frame] + (ctx.absolute_frame + frame) as f32;
                    out.right[frame] = -out.left[frame];
                }
                Ok(())
            }
        }
        let make = || TimedProcessor::new(Box::new(Stateless), false, &[800]);
        for frame in [0, 799, 800, 801, 2400] {
            let mut uninterrupted = make();
            run(&mut uninterrupted, &[800], 0, frame);
            assert!(uninterrupted.checkpoint_at(frame).unwrap().is_none());
            let expected = run(&mut uninterrupted, &[800], frame, 3007);
            assert_eq!(run(&mut make(), &[800], frame, 3007), expected);
            for (offset, pair) in expected.into_iter().enumerate() {
                let at = frame + offset;
                let expected = if at < 800 {
                    [0, 0]
                } else {
                    let sample = source(at - 800, 0) + (at - 800) as f32;
                    [sample.to_bits(), (-sample).to_bits()]
                };
                assert_eq!(pair, expected);
            }
        }
    }
    #[test]
    fn cumulative_alignment_and_logical_clocks_match_independent_sums() {
        for lats in [vec![800], vec![0, 800], vec![800, 1600], vec![0, 800, 2400]] {
            let latency = *lats.iter().max().unwrap();
            let end = latency + 1807;
            let actual = run(&mut wrapper(&lats), &lats, 0, end);
            let mut sum = 0.0_f32;
            for (frame, pair) in actual.iter().enumerate() {
                if frame < latency {
                    assert_eq!(*pair, [0, 0]);
                } else {
                    for slot in 0..lats.len() {
                        sum += source(frame - latency, slot)
                    }
                    assert_eq!(*pair, [sum.to_bits(), (-sum).to_bits()]);
                }
            }
        }
    }
    #[test]
    fn checkpoints_before_across_and_after_origin_restore_exactly() {
        for lats in [vec![800], vec![0, 800], vec![0, 800, 2400]] {
            for frame in [0, 1, 127, 799, 800, 801, 1301, 2399, 2400, 2401] {
                let mut original = wrapper(&lats);
                run(&mut original, &lats, 0, frame);
                let state = original.checkpoint_at(frame).unwrap().unwrap();
                let bytes = serde_json::to_vec(&state).unwrap();
                let decoded = serde_json::from_slice(&bytes).unwrap();
                let expected = run(&mut original, &lats, frame, 4007);
                let mut restored = wrapper(&lats);
                restored.restore_checkpoint_at(&decoded, frame).unwrap();
                assert_eq!(run(&mut restored, &lats, frame, 4007), expected);
            }
        }
    }
    #[test]
    fn forged_clock_topology_and_unwritten_history_are_rejected() {
        let mut p = wrapper(&[0, 800]);
        run(&mut p, &[0, 800], 0, 17);
        let state = p.checkpoint_at(17).unwrap().unwrap();
        for case in 0..8 {
            let mut bad = state.clone();
            match case {
                0 => bad["physicalFrame"] = json!(18),
                1 => bad["inputLatencyFrames"] = json!(799),
                2 => bad["delays"][0]["cursor"] = json!(18),
                3 => bad["delays"][0]["sampleBits"][0][0] = json!(f32::INFINITY.to_bits()),
                4 => bad["delays"][0]["sampleBits"][17][0] = json!(1),
                5 => bad["inner"]["frame"] = json!(17),
                6 => bad["delays"][1] = bad["delays"][0].clone(),
                _ => bad["extra"] = json!(0),
            };
            assert!(
                wrapper(&[0, 800]).restore_checkpoint_at(&bad, 17).is_err(),
                "accepted case {case}"
            );
        }
    }
}
