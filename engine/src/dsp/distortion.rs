//! Authored nonlinear effects with shared oversampling, aligned dry/wet state
//! and explicit finite-buffer endpoint continuation through filter lookahead.
use crate::audio::buffer::DecodedAudio;
use crate::dsp::nonlinear::{BatchWorkspace, Curve, OversampledShaper};
use crate::dsp::shaper::SaturationKind as Kind;
use crate::error::{EngineError, Result};
use crate::ir::effect_control::{EffectParameter, EffectUnit};
use crate::ir::types::EffectIr;
use serde::{Deserialize, Serialize};
use serde_json::Value;
fn kind_name(kind: Kind) -> &'static str {
    match kind {
        Kind::Soft => "soft",
        Kind::Tape => "tape",
        Kind::Tube => "tube",
        Kind::Transistor => "transistor",
        Kind::Fold => "fold",
    }
}
#[derive(Clone)]
struct Dry {
    samples: Vec<f32>,
    cursor: usize,
    initialized: bool,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DryCheckpoint {
    cursor: usize,
    initialized: bool,
    sample_bits: Vec<u32>,
}
impl Dry {
    fn new(frames: usize) -> Self {
        Self {
            samples: vec![0.0; frames],
            cursor: 0,
            initialized: false,
        }
    }
    fn process(&mut self, input: f32) -> f32 {
        if !self.initialized {
            self.samples.fill(input);
            self.initialized = true
        }
        let out = self.samples[self.cursor];
        self.samples[self.cursor] = input;
        self.cursor = (self.cursor + 1) % self.samples.len();
        out
    }
    fn checkpoint(&self) -> DryCheckpoint {
        DryCheckpoint {
            cursor: self.cursor,
            initialized: self.initialized,
            sample_bits: self.samples.iter().map(|x| x.to_bits()).collect(),
        }
    }
    fn restore(&mut self, state: DryCheckpoint, frames: usize, last: u32) -> Result<()> {
        if state.cursor != frames % self.samples.len()
            || state.initialized != (frames > 0)
            || state.sample_bits.len() != self.samples.len()
            || state
                .sample_bits
                .iter()
                .any(|b| !f32::from_bits(*b).is_finite() || (!state.initialized && *b != 0))
        {
            return Err(invalid("nonlinear dry-delay state is incompatible"));
        }
        if frames > 0
            && state.sample_bits[(state.cursor + self.samples.len() - 1) % self.samples.len()]
                != last
        {
            return Err(invalid(
                "nonlinear dry-delay endpoint linkage is incompatible",
            ));
        }
        self.samples = state.sample_bits.into_iter().map(f32::from_bits).collect();
        self.cursor = state.cursor;
        self.initialized = state.initialized;
        Ok(())
    }
}
#[derive(Clone)]
pub(crate) struct DistortionState {
    kind: Kind,
    amount: f64,
    mix: f32,
    curve: Option<Curve>,
    kernels: Option<[OversampledShaper; 2]>,
    dry: Option<[Dry; 2]>,
    input_active_start: usize,
    input_active_end: usize,
    output_active_end: usize,
    cursor: usize,
    last: [f32; 2],
    automation: Option<Automation>,
    cached_amount: f64,
}

#[derive(Clone)]
struct Automation {
    drive: EffectParameter,
    mix: EffectParameter,
    sample_rate: u32,
    shaping_latency: usize,
    identity: Value,
}

#[derive(Default)]
pub(crate) struct PreparedWorkspace {
    fir: BatchWorkspace,
    inputs: Vec<[f32; 2]>,
    wet: Vec<[f64; 2]>,
    curves: Vec<Curve>,
    mixes: Vec<f32>,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Checkpoint {
    kind: String,
    version: String,
    curve: String,
    drive_bits: u64,
    mix_bits: u32,
    input_active_start: usize,
    input_active_end: usize,
    output_active_end: usize,
    frame: usize,
    last_bits: [u32; 2],
    kernels: Option<[Value; 2]>,
    dry: Option<[DryCheckpoint; 2]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    automation: Option<Value>,
}
fn invalid(message: &str) -> EngineError {
    EngineError::new("INVALID_CHECKPOINT", message)
}
impl DistortionState {
    pub(crate) fn bind_seed(&mut self, seed: i64) -> Result<()> {
        if let Some(a) = &mut self.automation {
            a.drive.bind_seed(seed)?;
            a.mix.bind_seed(seed)?;
        }
        Ok(())
    }

    pub(crate) fn initialize(&mut self, absolute_frame: usize) -> Result<()> {
        if let Some(a) = &mut self.automation {
            a.drive.initialize()?;
            a.mix.initialize()?;
        }
        if let Some(kernels) = &mut self.kernels {
            for kernel in kernels {
                kernel.reset();
            }
        }
        if let Some(dry) = &mut self.dry {
            for channel in dry {
                channel.samples.fill(0.0);
                channel.cursor = 0;
                channel.initialized = false;
            }
        }
        self.cursor = absolute_frame;
        self.last = [0.0; 2];
        Ok(())
    }
    fn from_parameters(
        kind: Kind,
        amount: f64,
        mix: f32,
        input_active_start: usize,
        input_active_end: usize,
    ) -> Result<Self> {
        if !amount.is_finite()
            || !(0.0..=1.0).contains(&amount)
            || !mix.is_finite()
            || !(0.0..=1.0).contains(&mix)
        {
            return Err(EngineError::new(
                "INVALID_UNIT_VALUE",
                "distortion requires normalized drive and mix",
            ));
        }
        if input_active_start > input_active_end {
            return Err(EngineError::new(
                "INVALID_IR",
                "nonlinear input extent is reversed",
            ));
        }
        let active = amount > 0.0 && mix > 0.0;
        let latency = if active { 800 } else { 0 };
        let output_active_end = input_active_end
            .checked_add(latency)
            .filter(|x| *x <= i64::MAX as usize)
            .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "nonlinear extent is too large"))?;
        Ok(Self {
            kind,
            amount,
            mix,
            curve: active.then(|| Curve::new(kind, amount)),
            kernels: active.then(|| {
                std::array::from_fn(|_| {
                    OversampledShaper::new(if kind == Kind::Fold { 512 } else { 32 })
                })
            }),
            dry: (active && mix < 1.0).then(|| std::array::from_fn(|_| Dry::new(latency))),
            input_active_start,
            input_active_end,
            output_active_end,
            cursor: 0,
            last: [0.0; 2],
            automation: None,
            cached_amount: amount,
        })
    }
    pub(crate) fn latency_frames(&self) -> usize {
        self.output_active_end - self.input_active_end
    }
    pub(crate) fn process(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
        absolute_start: usize,
    ) -> Result<()> {
        if left.len() != right.len() || absolute_start != self.cursor {
            return Err(EngineError::new(
                "INVALID_SESSION_RANGE",
                "nonlinear blocks must be contiguous stereo",
            ));
        }
        let end = self
            .cursor
            .checked_add(left.len())
            .filter(|x| *x <= i64::MAX as usize)
            .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "nonlinear cursor is too large"))?;
        if left.iter().chain(right.iter()).any(|x| !x.is_finite()) {
            return Err(EngineError::new(
                "NON_FINITE_AUDIO",
                "nonlinear input must be finite",
            ));
        }
        let output_active_start = self.input_active_start + self.latency_frames();
        if self.kernels.is_some() {
            for i in 0..left.len() {
                let frame = self.cursor + i;
                if frame < self.input_active_start || frame >= self.output_active_end {
                    left[i] = 0.0;
                    right[i] = 0.0;
                    continue;
                }
                let mut input = [left[i], right[i]];
                if frame < self.input_active_end {
                    self.last = input
                } else {
                    input = self.last
                }
                let mix = self.controls_at(frame)?;
                let curve = self.curve.as_ref().expect("active nonlinear curve");
                let wet = OversampledShaper::process_stereo(
                    self.kernels.as_mut().expect("active nonlinear kernel"),
                    input.map(f64::from),
                    |x| curve.shape(x),
                );
                let mut output = [0.0; 2];
                for channel in 0..2 {
                    let wet = wet[channel] as f32;
                    output[channel] = if let Some(dry) = &mut self.dry {
                        dry[channel].process(input[channel]) * (1.0 - mix) + wet * mix
                    } else {
                        wet
                    };
                    if !output[channel].is_finite() {
                        return Err(EngineError::new(
                            "NON_FINITE_AUDIO",
                            "nonlinear output exceeds finite PCM",
                        ));
                    }
                }
                // Frames before the declared output origin are lookahead,
                // not authored audio for downstream filters or detectors.
                let valid = frame >= output_active_start;
                left[i] = if valid { output[0] } else { 0.0 };
                right[i] = if valid { output[1] } else { 0.0 };
            }
        }
        self.cursor = end;
        Ok(())
    }
    fn controls_at(&mut self, frame: usize) -> Result<f32> {
        Ok(if let Some(automation) = &self.automation {
            let last_project_frame = self
                .input_active_end
                .saturating_sub(self.input_active_start)
                .saturating_sub(1);
            let project_frame = frame.saturating_sub(self.input_active_start);
            let drive_frame = project_frame
                .saturating_sub(automation.shaping_latency)
                .min(last_project_frame);
            let mix_frame = project_frame
                .saturating_sub(self.output_active_end - self.input_active_end)
                .min(last_project_frame);
            let amount = automation.drive.at(automation.sample_rate, drive_frame)?;
            if amount != self.cached_amount {
                self.curve = Some(Curve::new(self.kind, amount));
                self.cached_amount = amount;
            }
            automation.mix.at(automation.sample_rate, mix_frame)? as f32
        } else {
            self.mix
        })
    }

    pub(crate) fn workspace_bytes_bound(&self) -> usize {
        if self.kernels.is_none() {
            return 0;
        }
        let factor = if self.kind == Kind::Fold { 512 } else { 32 };
        (128 * factor * 3 + 2048) * 16 + 128 * (8 + 16 + std::mem::size_of::<Curve>() + 4) + 1024
    }

    pub(crate) fn prepare_workspace(&self) -> PreparedWorkspace {
        let factor = if self.kind == Kind::Fold { 512 } else { 32 };
        PreparedWorkspace {
            fir: BatchWorkspace::prepared(128, factor),
            inputs: Vec::with_capacity(128),
            wet: Vec::with_capacity(128),
            curves: Vec::with_capacity(128),
            mixes: Vec::with_capacity(128),
        }
    }

    pub(crate) fn process_retained(
        &mut self,
        audio: &mut DecodedAudio,
        absolute_start: usize,
        workspace: &mut PreparedWorkspace,
    ) -> Result<()> {
        if audio.channels != 2
            || audio.data.len() != 2
            || audio.frames() > 512
            || self
                .automation
                .as_ref()
                .is_some_and(|a| a.sample_rate != audio.sample_rate)
        {
            return Err(EngineError::new(
                "INVALID_BLOCK",
                "retained distortion requires bounded native stereo",
            ));
        }
        let (left, right) = audio.data.split_at_mut(1);
        for offset in (0..left[0].len()).step_by(128) {
            let end = (offset + 128).min(left[0].len());
            self.process_batch(
                &mut left[0][offset..end],
                &mut right[0][offset..end],
                absolute_start + offset,
                workspace,
            )?;
        }
        Ok(())
    }

    fn process_batch(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
        absolute_start: usize,
        workspace: &mut PreparedWorkspace,
    ) -> Result<()> {
        if self.kernels.is_none() {
            return self.process(left, right, absolute_start);
        }
        if left.len() != right.len() || absolute_start != self.cursor {
            return Err(EngineError::new(
                "INVALID_SESSION_RANGE",
                "nonlinear blocks must be contiguous stereo",
            ));
        }
        let end = self
            .cursor
            .checked_add(left.len())
            .filter(|x| *x <= i64::MAX as usize)
            .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "nonlinear cursor is too large"))?;
        if left.iter().chain(right.iter()).any(|x| !x.is_finite()) {
            return Err(EngineError::new(
                "NON_FINITE_AUDIO",
                "nonlinear input must be finite",
            ));
        }
        workspace.inputs.clear();
        workspace.wet.clear();
        workspace.curves.clear();
        workspace.mixes.clear();
        let first = self
            .input_active_start
            .saturating_sub(self.cursor)
            .min(left.len());
        let limit = self
            .output_active_end
            .saturating_sub(self.cursor)
            .min(left.len())
            .max(first);
        for i in first..limit {
            let frame = self.cursor + i;
            let input = if frame < self.input_active_end {
                self.last = [left[i], right[i]];
                self.last
            } else {
                self.last
            };
            workspace.inputs.push(input);
            workspace.wet.push(input.map(f64::from));
            workspace.mixes.push(self.controls_at(frame)?);
            workspace
                .curves
                .push(self.curve.as_ref().expect("active nonlinear curve").clone());
        }
        OversampledShaper::process_stereo_batch(
            self.kernels.as_mut().expect("active nonlinear kernel"),
            &mut workspace.wet,
            &workspace.curves,
            &mut workspace.fir,
        );
        left[..first].fill(0.0);
        right[..first].fill(0.0);
        left[limit..].fill(0.0);
        right[limit..].fill(0.0);
        let output_start = self.input_active_start + self.latency_frames();
        for i in first..limit {
            let local = i - first;
            let mix = workspace.mixes[local];
            let mut output = [0.0; 2];
            for (channel, value) in output.iter_mut().enumerate() {
                let wet = workspace.wet[local][channel] as f32;
                *value = if let Some(dry) = &mut self.dry {
                    dry[channel].process(workspace.inputs[local][channel]) * (1.0 - mix) + wet * mix
                } else {
                    wet
                };
                if !value.is_finite() {
                    return Err(EngineError::new(
                        "NON_FINITE_AUDIO",
                        "nonlinear output exceeds finite PCM",
                    ));
                }
            }
            let valid = self.cursor + i >= output_start;
            left[i] = if valid { output[0] } else { 0.0 };
            right[i] = if valid { output[1] } else { 0.0 };
        }
        self.cursor = end;
        Ok(())
    }

    /// Process a prepared input block using independent finite FIR histories.
    /// Returns additional effect frames actually processed for reconstruction.
    pub(crate) fn process_prepared(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
        absolute_start: usize,
        cancelled: &(impl Fn() -> bool + Sync),
    ) -> Result<usize> {
        static THREADS: std::sync::OnceLock<usize> = std::sync::OnceLock::new();
        let available = *THREADS.get_or_init(|| {
            std::thread::available_parallelism()
                .map_or(1, usize::from)
                .min(16)
        });
        self.process_prepared_with_workers(left, right, absolute_start, cancelled, available)
    }

    fn process_prepared_with_workers(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
        absolute_start: usize,
        cancelled: &(impl Fn() -> bool + Sync),
        available: usize,
    ) -> Result<usize> {
        if left.len() != right.len() || absolute_start != self.cursor {
            return Err(EngineError::new(
                "INVALID_SESSION_RANGE",
                "nonlinear blocks must be contiguous stereo",
            ));
        }
        let end = absolute_start
            .checked_add(left.len())
            .filter(|value| *value <= i64::MAX as usize)
            .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "nonlinear cursor is too large"))?;
        let reconstruction = self
            .kernels
            .as_ref()
            .map(|kernels| kernels[0].reconstruction_frames());
        let workers = if self.cursor >= self.output_active_end {
            1
        } else {
            reconstruction.map_or(1, |frames| available.min(left.len() / (frames * 4)).max(1))
        };
        if workers == 1 {
            let mut workspace = PreparedWorkspace::default();
            for offset in (0..left.len()).step_by(128) {
                if cancelled() {
                    return Err(EngineError::new(
                        "CANCELLED",
                        "nonlinear replay was cancelled",
                    ));
                }
                let limit = (offset + 128).min(left.len());
                self.process_batch(
                    &mut left[offset..limit],
                    &mut right[offset..limit],
                    absolute_start + offset,
                    &mut workspace,
                )?;
            }
            return Ok(0);
        }
        let reconstruction = reconstruction.expect("parallel active kernel");
        let input_left: &[f32] = left;
        let input_right: &[f32] = right;
        let chunk_frames = input_left.len().div_ceil(workers);
        let run = |mut state: Self,
                   offset: usize,
                   limit: usize|
         -> Result<(Self, Vec<f32>, Vec<f32>, usize)> {
            let chunk_start = absolute_start + offset;
            // A later stage can keep processing beyond this processor's end.
            // Reconstruct the last active state even for wholly silent chunks.
            let warm_start = chunk_start
                .min(state.output_active_end)
                .saturating_sub(reconstruction)
                .max(absolute_start);
            let warm_offset = warm_start - absolute_start;
            if warm_start > absolute_start {
                let active_frames = warm_start
                    .min(state.output_active_end)
                    .saturating_sub(state.input_active_start);
                state.cursor = warm_start;
                state.last = [0.0; 2];
                for kernel in state.kernels.as_mut().expect("parallel active kernel") {
                    kernel.discard_history_at(active_frames);
                }
                if let Some(dry) = &mut state.dry {
                    for channel in dry {
                        channel.samples.fill(0.0);
                        channel.cursor = active_frames % channel.samples.len();
                        channel.initialized = active_frames > 0;
                    }
                }
            }
            let mut left = input_left[warm_offset..limit].to_vec();
            let mut right = input_right[warm_offset..limit].to_vec();
            let mut workspace = PreparedWorkspace::default();
            for offset in (0..left.len()).step_by(128) {
                if cancelled() {
                    return Err(EngineError::new(
                        "CANCELLED",
                        "nonlinear replay was cancelled",
                    ));
                }
                let limit = (offset + 128).min(left.len());
                state.process_batch(
                    &mut left[offset..limit],
                    &mut right[offset..limit],
                    warm_start + offset,
                    &mut workspace,
                )?;
            }
            Ok((state, left, right, chunk_start - warm_start))
        };
        let results = std::thread::scope(|scope| -> Result<Vec<_>> {
            let mut handles = Vec::with_capacity(workers - 1);
            for worker in 1..workers {
                let offset = worker * chunk_frames;
                let limit = (offset + chunk_frames).min(input_left.len());
                let run = &run;
                let state = self.clone();
                handles.push(
                    std::thread::Builder::new()
                        .name("audio-fir".into())
                        .spawn_scoped(scope, move || run(state, offset, limit))
                        .map_err(|_| {
                            EngineError::new("RESOURCE_LIMIT", "cannot start nonlinear worker")
                        })?,
                );
            }
            let first = run(self.clone(), 0, chunk_frames.min(input_left.len()));
            // Join every worker before returning, including cancellation/errors.
            let mut results = vec![first];
            for handle in handles {
                results.push(handle.join().unwrap_or_else(|_| {
                    Err(EngineError::new(
                        "INTERNAL_ERROR",
                        "nonlinear worker failed",
                    ))
                }));
            }
            results.into_iter().collect()
        })?;
        let mut extra_frames = 0;
        for (worker, (state, output_left, output_right, warmup)) in results.into_iter().enumerate()
        {
            let offset = worker * chunk_frames;
            let limit = (offset + chunk_frames).min(left.len());
            left[offset..limit].copy_from_slice(&output_left[warmup..]);
            right[offset..limit].copy_from_slice(&output_right[warmup..]);
            extra_frames += warmup;
            if worker + 1 == workers {
                *self = state;
            }
        }
        debug_assert_eq!(self.cursor, end);
        Ok(extra_frames)
    }

    pub(crate) fn checkpoint(&self) -> Value {
        super::prepared_control::checkpoint(
            serde_json::to_value(Checkpoint {
                kind: "nonlinear-distortion".into(),
                version: if self.automation.is_some() { "3" } else { "2" }.into(),
                curve: kind_name(self.kind).into(),
                drive_bits: self.amount.to_bits(),
                mix_bits: self.mix.to_bits(),
                input_active_start: self.input_active_start,
                input_active_end: self.input_active_end,
                output_active_end: self.output_active_end,
                frame: self.cursor,
                last_bits: self.last.map(f32::to_bits),
                kernels: self
                    .kernels
                    .as_ref()
                    .map(|k| [k[0].checkpoint(), k[1].checkpoint()]),
                dry: self
                    .dry
                    .as_ref()
                    .map(|d| [d[0].checkpoint(), d[1].checkpoint()]),
                automation: self.automation.as_ref().map(|a| a.identity.clone()),
            })
            .expect("integer-only distortion state serializes"),
            self.automation
                .iter()
                .flat_map(|a| [a.drive.control(), a.mix.control()]),
        )
    }
    pub(crate) fn restore(&mut self, value: &Value, frame: usize) -> Result<()> {
        let value = super::prepared_control::restore(
            value,
            self.automation
                .iter_mut()
                .flat_map(|a| [a.drive.control_mut(), a.mix.control_mut()]),
        )?;
        let value = &value;
        let state: Checkpoint = serde_json::from_value(value.clone())
            .map_err(|_| invalid("distortion state is malformed"))?;
        if state.kind != "nonlinear-distortion"
            || state.version != if self.automation.is_some() { "3" } else { "2" }
            || state.automation != self.automation.as_ref().map(|a| a.identity.clone())
            || state.curve != kind_name(self.kind)
            || state.drive_bits != self.amount.to_bits()
            || state.mix_bits != self.mix.to_bits()
            || state.input_active_start != self.input_active_start
            || state.input_active_end != self.input_active_end
            || state.output_active_end != self.output_active_end
            || state.frame != frame
            || frame > i64::MAX as usize
            || state.kernels.is_some() != self.kernels.is_some()
            || state.dry.is_some() != self.dry.is_some()
            || state.last_bits.iter().any(|b| {
                !f32::from_bits(*b).is_finite()
                    || ((frame <= self.input_active_start
                        || self.input_active_end == self.input_active_start
                        || self.kernels.is_none())
                        && *b != 0)
            })
        {
            return Err(invalid(
                "distortion identity, extent or endpoint state is incompatible",
            ));
        }
        let mut next = self.clone();
        let processed = frame
            .min(self.output_active_end)
            .saturating_sub(self.input_active_start);
        if let (Some(kernels), Some(states)) = (&mut next.kernels, state.kernels) {
            for (k, s) in kernels.iter_mut().zip(states) {
                k.restore_checkpoint(&s, processed)?;
            }
        }
        if let Some(kernels) = &next.kernels {
            for (channel, kernel) in kernels.iter().enumerate() {
                if kernel.last_input().to_bits()
                    != f64::from(f32::from_bits(state.last_bits[channel])).to_bits()
                {
                    return Err(invalid("nonlinear input endpoint linkage is incompatible"));
                }
            }
        }
        if let (Some(delays), Some(states)) = (&mut next.dry, state.dry) {
            for (i, (d, s)) in delays.iter_mut().zip(states).enumerate() {
                d.restore(s, processed, state.last_bits[i])?;
            }
        }
        next.last = state.last_bits.map(f32::from_bits);
        next.cursor = frame;
        *self = next;
        Ok(())
    }
}

fn parameters(effect: &EffectIr) -> Result<(Kind, EffectParameter, EffectParameter)> {
    let EffectIr::Distortion(effect) = effect else {
        return Err(EngineError::new("INVALID_IR", "effect is not distortion"));
    };
    Ok((
        Kind::parse(&effect.kind, true)?,
        EffectParameter::prepare(&effect.drive, EffectUnit::Normalized)?,
        EffectParameter::prepare(&effect.mix, EffectUnit::Normalized)?,
    ))
}
pub(crate) fn latency_frames(effect: &EffectIr) -> Result<usize> {
    let (_, drive, mix) = parameters(effect)?;
    Ok(
        if drive.static_value() != Some(0.0) && mix.static_value() != Some(0.0) {
            800
        } else {
            0
        },
    )
}
pub(crate) fn checkpoint_state_bytes_bound(effect: &EffectIr) -> Result<usize> {
    let controls = super::prepared_control::parameters_bytes(&serde_json::to_value(effect)?)?;
    Ok(controls
        + if latency_frames(effect)? > 0 {
            256 * 1024
        } else {
            1024
        })
}
impl DistortionState {
    pub(crate) fn new(
        effect: &EffectIr,
        sample_rate: u32,
        input_active_start: usize,
        input_active_end: usize,
    ) -> Result<Self> {
        let (kind, drive, mix) = parameters(effect)?;
        let moving = drive.static_value().is_none() || mix.static_value().is_none();
        let mut state = Self::from_parameters(
            kind,
            drive.static_value().unwrap_or(1.0),
            mix.static_value().unwrap_or(0.5) as f32,
            input_active_start,
            input_active_end,
        )?;
        if moving {
            let shaping_latency = state
                .kernels
                .as_ref()
                .map(|k| k[0].shaping_latency())
                .unwrap_or(0);
            let identity = serde_json::json!({"drive":drive.state_identity(), "mix":mix.state_identity(), "sampleRate":sample_rate});
            state.automation = Some(Automation {
                drive,
                mix,
                sample_rate,
                shaping_latency,
                identity,
            });
        }
        Ok(state)
    }
    pub(crate) fn process_audio(
        &mut self,
        audio: &mut DecodedAudio,
        absolute_start: usize,
    ) -> Result<()> {
        if audio.channels != 2
            || audio.data.len() != 2
            || self
                .automation
                .as_ref()
                .is_some_and(|a| a.sample_rate != audio.sample_rate)
        {
            return Err(EngineError::new(
                "INVALID_IR",
                "distortion requires native stereo audio",
            ));
        }
        let (left, right) = audio.data.split_at_mut(1);
        self.process(&mut left[0], &mut right[0], absolute_start)
    }
}
pub(crate) fn process(
    seed: i64,
    audio: &mut DecodedAudio,
    effect: &EffectIr,
    input_active_start: usize,
    input_active_end: usize,
) -> Result<()> {
    let mut processor = DistortionState::new(
        effect,
        audio.sample_rate,
        input_active_start,
        input_active_end,
    )?;
    processor.bind_seed(seed)?;
    processor.process_audio(audio, 0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn prepared_retained_distortion_matches_scalar_bits_state_and_retains_workspace() {
        for rate in [44_100, 48_000, 96_000] {
            for kind in ["soft", "tape", "tube", "transistor", "fold"] {
                let effect: EffectIr = serde_json::from_value(json!({
                    "id":"retained", "type":"distortion", "kind":kind, "structuralHash":"test",
                    "drive":{"unit":"norm","value":0.61},
                    "mix":{"unit":"norm","value":0.37}
                }))
                .unwrap();
                for anchor in [0, rate as usize * 90] {
                    let mut scalar = DistortionState::new(&effect, rate, 0, anchor + 737).unwrap();
                    scalar.initialize(anchor).unwrap();
                    let mut batched = scalar.clone();
                    let mut workspace = batched.prepare_workspace();
                    let pointers = (
                        workspace.inputs.as_ptr(),
                        workspace.wet.as_ptr(),
                        workspace.curves.as_ptr(),
                        workspace.mixes.as_ptr(),
                    );
                    let mut expected = DecodedAudio {
                        channels: 2,
                        sample_rate: rate,
                        data: (0..2)
                            .map(|channel| {
                                (0..1537)
                                    .map(|n| ((n * 13 + channel * 7) as f32 * 0.013).sin() * 0.8)
                                    .collect()
                            })
                            .collect(),
                    };
                    let mut actual = expected.clone();
                    scalar.process_audio(&mut expected, anchor).unwrap();
                    let mut offset = 0;
                    for frames in [1, 127, 17, 511, 512, 369] {
                        let mut block = DecodedAudio {
                            channels: 2,
                            sample_rate: rate,
                            data: actual
                                .data
                                .iter()
                                .map(|ch| ch[offset..offset + frames].to_vec())
                                .collect(),
                        };
                        batched
                            .process_retained(&mut block, anchor + offset, &mut workspace)
                            .unwrap();
                        for channel in 0..2 {
                            actual.data[channel][offset..offset + frames]
                                .copy_from_slice(&block.data[channel]);
                        }
                        offset += frames;
                    }
                    assert_eq!(offset, 1537);
                    for (a, b) in actual
                        .data
                        .iter()
                        .flatten()
                        .zip(expected.data.iter().flatten())
                    {
                        assert_eq!(a.to_bits(), b.to_bits(), "{kind} {rate} {anchor}");
                    }
                    assert_eq!(
                        batched.checkpoint(),
                        scalar.checkpoint(),
                        "{kind} {rate} {anchor}"
                    );
                    assert_eq!(
                        pointers,
                        (
                            workspace.inputs.as_ptr(),
                            workspace.wet.as_ptr(),
                            workspace.curves.as_ptr(),
                            workspace.mixes.as_ptr()
                        )
                    );
                }
            }
        }
    }

    #[test]
    fn prepared_parallel_distortion_preserves_audio_state_tails_and_cancellation() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let rate = 48_000;
        let frames = 40_003;
        let upstream = 613;
        let input_end = 18_217;
        let control = |first, second| {
            json!({"kind":"control-v1", "control":crate::ir::control::control_json(
                "curve", "norm", "project", json!({"interpolation":"step", "points":[
                    {"at":{"unit":"ms","value":0}, "value":{"unit":"norm","value":first}},
                    {"at":{"unit":"ms","value":83}, "value":{"unit":"norm","value":second}}
                ]}), vec![])
            })
        };
        for kind in ["soft", "tape", "tube", "transistor", "fold"] {
            let effect: EffectIr = serde_json::from_value(json!({
                "id":"parallel", "type":"distortion", "kind":kind, "structuralHash":"test",
                "drive":control(0.0, 0.8), "mix":control(0.0, 0.37)
            }))
            .unwrap();
            let original = DistortionState::new(&effect, rate, upstream, input_end).unwrap();
            let input: [Vec<f32>; 2] = std::array::from_fn(|channel| {
                (0..frames)
                    .map(|frame| {
                        let random = (frame as u32)
                            .wrapping_mul(1_664_525)
                            .wrapping_add(1_013_904_223_u32.wrapping_mul(channel as u32 + 1));
                        (random as f64 / u32::MAX as f64 * 1.4 - 0.7) as f32
                    })
                    .collect()
            });
            let [mut reference_left, mut reference_right] = input.clone();
            let mut serial = original.clone();
            serial
                .process(&mut reference_left, &mut reference_right, 0)
                .unwrap();
            for (start, expected_extra) in [(0, 10_857), (2111, 11_560), (20_000, 0)] {
                let mut parallel = original.clone();
                let [mut left, mut right] = input.clone();
                parallel
                    .process(&mut left[..start], &mut right[..start], 0)
                    .unwrap();
                let extra = parallel
                    .process_prepared_with_workers(
                        &mut left[start..],
                        &mut right[start..],
                        start,
                        &|| false,
                        3,
                    )
                    .unwrap();
                // Two later workers replay 1602 frames or, in the fully
                // silent last chunk, reconstruct the last active state and
                // then advance its frozen cursor. These counts are fixed for
                // the explicit 3-worker geometry above, independent of CPUs.
                assert_eq!(extra, expected_extra, "{kind}, start={start}");
                assert!(
                    left.iter()
                        .zip(&reference_left)
                        .all(|(a, b)| a.to_bits() == b.to_bits())
                );
                assert!(
                    right
                        .iter()
                        .zip(&reference_right)
                        .all(|(a, b)| a.to_bits() == b.to_bits())
                );
                assert_eq!(
                    parallel.checkpoint(),
                    serial.checkpoint(),
                    "{kind}, start={start}"
                );
                let state = parallel.checkpoint();
                let mut restored = original.clone();
                restored.restore(&state, frames).unwrap();
                assert_eq!(restored.checkpoint(), state);
            }
            let mut cancelled = original.clone();
            let before = cancelled.checkpoint();
            let [mut left, mut right] = input.clone();
            let polls = AtomicUsize::new(0);
            let error = cancelled
                .process_prepared_with_workers(
                    &mut left,
                    &mut right,
                    0,
                    &|| polls.fetch_add(1, Ordering::Relaxed) >= 4,
                    3,
                )
                .unwrap_err();
            assert_eq!(error.code, "CANCELLED");
            assert_eq!(cancelled.checkpoint(), before);
            assert_eq!([left, right], input);
        }
    }

    #[test]
    fn moving_distortion_mix_matches_aligned_wet_reference_and_restores_drive_history() {
        for rate in [44_100_u32, 48_000, 96_000] {
            let upstream = 312;
            let input_end = upstream + rate as usize * 110 / 1000;
            let frames = input_end + 800;
            let step = |first: f64, second: f64| {
                json!({"kind":"control-v1", "control":crate::ir::control::control_json(
                    "curve", "norm", "project", json!({"interpolation":"step", "points":[
                        {"at":{"unit":"ms","value":0}, "value":{"unit":"norm","value":first}},
                        {"at":{"unit":"ms","value":83}, "value":{"unit":"norm","value":second}}
                    ]}), vec![])
                })
            };
            for moving_drive in [false, true] {
                let effect: EffectIr = serde_json::from_value(json!({
                    "id":"moving", "type":"distortion", "kind":"soft", "structuralHash":"test",
                    "drive": if moving_drive {step(0.0,0.8)} else {json!({"unit":"norm","value":0.8})},
                    "mix":step(0.0,0.75)
                })).unwrap();
                let mut source = DecodedAudio {
                    channels: 2,
                    sample_rate: rate,
                    data: vec![vec![0.0; frames]; 2],
                };
                for frame in upstream..input_end {
                    source.data[0][frame] = ((frame - upstream) as f32 * 0.067).sin() * 0.25;
                    source.data[1][frame] = ((frame - upstream) as f32 * 0.047).cos() * 0.2;
                }
                let mut complete = source.clone();
                let mut state = DistortionState::new(&effect, rate, upstream, input_end).unwrap();
                assert_eq!(state.latency_frames(), 800);
                assert_eq!(state.automation.as_ref().unwrap().shaping_latency, 272);
                state.process_audio(&mut complete, 0).unwrap();
                if !moving_drive {
                    let mut wet = source.clone();
                    let mut reference =
                        DistortionState::from_parameters(Kind::Soft, 0.8, 1.0, upstream, input_end)
                            .unwrap();
                    reference.process_audio(&mut wet, 0).unwrap();
                    for frame in upstream + 800..frames {
                        let logical = frame - upstream - 800;
                        let mix = if logical * 1000 >= rate as usize * 83 {
                            0.75
                        } else {
                            0.0
                        };
                        for channel in 0..2 {
                            let expected = source.data[channel][frame - 800] * (1.0 - mix)
                                + wet.data[channel][frame] * mix;
                            assert_eq!(
                                complete.data[channel][frame].to_bits(),
                                expected.to_bits(),
                                "rate={rate} frame={frame}"
                            );
                        }
                    }
                }
                let mut partitioned =
                    DistortionState::new(&effect, rate, upstream, input_end).unwrap();
                let mut offset = 0;
                while offset < frames {
                    let size = (157 + offset % 701).min(frames - offset);
                    let mut block = DecodedAudio {
                        channels: 2,
                        sample_rate: rate,
                        data: source
                            .data
                            .iter()
                            .map(|channel| channel[offset..offset + size].to_vec())
                            .collect(),
                    };
                    partitioned.process_audio(&mut block, offset).unwrap();
                    for channel in 0..2 {
                        assert_eq!(
                            block.data[channel],
                            complete.data[channel][offset..offset + size]
                        );
                    }
                    offset += size;
                    let checkpoint = partitioned.checkpoint();
                    partitioned = DistortionState::new(&effect, rate, upstream, input_end).unwrap();
                    partitioned.restore(&checkpoint, offset).unwrap();
                    let mut forged = checkpoint;
                    forged["automation"]["sampleRate"] = json!(rate + 1);
                    assert!(partitioned.restore(&forged, offset).is_err());
                }
            }
        }
    }
    fn render(kind: Kind, mix: f32, left: &[f32], right: &[f32]) -> (Vec<f32>, Vec<f32>) {
        let mut s = DistortionState::from_parameters(kind, 0.8, mix, 0, left.len()).unwrap();
        let latency = s.latency_frames();
        let mut l = left.to_vec();
        let mut r = right.to_vec();
        l.resize(left.len() + latency, 0.0);
        r.resize(right.len() + latency, 0.0);
        s.process(&mut l, &mut r, 0).unwrap();
        (l[latency..].to_vec(), r[latency..].to_vec())
    }
    #[test]
    fn upstream_latency_is_not_authored_history_and_restores_across_the_origin() {
        for kind in [Kind::Soft, Kind::Fold] {
            let input: Vec<f32> = (0..257).map(|n| (n as f32 * 0.41).sin() * 0.7).collect();
            let (expected, _) = render(kind, 0.25, &input, &input);
            let start = 613;
            let end = start + input.len();
            let mut audio = vec![0.9; start];
            audio.extend_from_slice(&input);
            audio.resize(end + 800, 0.0);
            for checkpoint_frame in [0, 500, 613, 700, end + 11] {
                let mut state =
                    DistortionState::from_parameters(kind, 0.8, 0.25, start, end).unwrap();
                let mut left = audio.clone();
                let mut right = audio.clone();
                state
                    .process(
                        &mut left[..checkpoint_frame],
                        &mut right[..checkpoint_frame],
                        0,
                    )
                    .unwrap();
                let checkpoint = state.checkpoint();
                let mut restored =
                    DistortionState::from_parameters(kind, 0.8, 0.25, start, end).unwrap();
                restored.restore(&checkpoint, checkpoint_frame).unwrap();
                restored
                    .process(
                        &mut left[checkpoint_frame..],
                        &mut right[checkpoint_frame..],
                        checkpoint_frame,
                    )
                    .unwrap();
                assert!(left[..start + 800].iter().all(|x| *x == 0.0));
                assert_eq!(&left[start + 800..], expected.as_slice());
                let mut wrong_origin = checkpoint;
                wrong_origin["inputActiveStart"] = json!(start + 1);
                let before = restored.checkpoint();
                assert!(restored.restore(&wrong_origin, checkpoint_frame).is_err());
                assert_eq!(restored.checkpoint(), before);
            }
        }
    }
    #[test]
    fn subnormal_drive_has_the_finite_analytic_limit() {
        for kind in [Kind::Soft, Kind::Tape, Kind::Tube, Kind::Transistor] {
            let curve = Curve::new(kind, f64::from_bits(1));
            for x in [-0.25, 0.0, 0.125, 1.0, f64::from(f32::MAX)] {
                assert_eq!(curve.shape(x), x)
            }
        }
    }
    #[test]
    fn full_dc_and_bypass_hold_the_declared_endpoints() {
        for kind in [
            Kind::Soft,
            Kind::Tape,
            Kind::Tube,
            Kind::Transistor,
            Kind::Fold,
        ] {
            let curve = Curve::new(kind, 0.8);
            let (l, r) = render(kind, 1.0, &vec![-0.25; 127], &vec![0.125; 127]);
            assert!(
                l.iter()
                    .all(|x| (f64::from(*x) - curve.shape(-0.25)).abs() < 1e-6)
            );
            assert!(
                r.iter()
                    .all(|x| (f64::from(*x) - curve.shape(0.125)).abs() < 1e-6)
            );
            for (drive, mix) in [(0.0, 1.0), (0.8, 0.0)] {
                let mut state = DistortionState::from_parameters(kind, drive, mix, 0, 2).unwrap();
                let mut l: Vec<f32> = vec![-0.0, 0.2, -0.1];
                let mut r: Vec<f32> = vec![0.3, -0.0, 0.4];
                let before: Vec<u32> = l.iter().chain(&r).map(|x| x.to_bits()).collect();
                state.process(&mut l, &mut r, 0).unwrap();
                assert_eq!(state.latency_frames(), 0);
                assert_eq!(
                    l.iter().chain(&r).map(|x| x.to_bits()).collect::<Vec<_>>(),
                    before
                )
            }
        }
    }
    #[test]
    fn delayed_dry_mix_and_nonuniform_retained_suffix_are_exact() {
        for kind in [Kind::Soft, Kind::Fold] {
            let input: Vec<f32> = (0..2307)
                .map(|n| ((n as f64 * 0.431).sin() * 0.8) as f32)
                .collect();
            let (wet, _) = render(kind, 1.0, &input, &input);
            let (blend, _) = render(kind, 0.25, &input, &input);
            for i in 0..input.len() {
                assert_eq!(
                    blend[i].to_bits(),
                    (input[i] * 0.75 + wet[i] * 0.25).to_bits()
                )
            }
            let mut original =
                DistortionState::from_parameters(kind, 0.8, 0.25, 0, input.len()).unwrap();
            let mut left = input.clone();
            let mut right = input.clone();
            left.resize(input.len() + 800, 0.0);
            right.resize(input.len() + 800, 0.0);
            let mut cursor = 0;
            for end in [1, 127, 511, 517] {
                original
                    .process(&mut left[cursor..end], &mut right[cursor..end], cursor)
                    .unwrap();
                cursor = end
            }
            let state = original.checkpoint();
            original
                .process(&mut left[cursor..], &mut right[cursor..], cursor)
                .unwrap();
            let mut restored =
                DistortionState::from_parameters(kind, 0.8, 0.25, 0, input.len()).unwrap();
            restored.restore(&state, cursor).unwrap();
            let mut l = input.clone();
            let mut r = input.clone();
            l.resize(input.len() + 800, 0.0);
            r.resize(input.len() + 800, 0.0);
            restored
                .process(&mut l[cursor..], &mut r[cursor..], cursor)
                .unwrap();
            assert_eq!(&l[cursor..], &left[cursor..]);
            assert_eq!(&r[cursor..], &right[cursor..]);
            let mut invalid = state;
            invalid["lastBits"][0] = json!(f32::NAN.to_bits());
            let before = restored.checkpoint();
            assert!(restored.restore(&invalid, 517).is_err());
            assert_eq!(restored.checkpoint(), before);
        }
    }
}
