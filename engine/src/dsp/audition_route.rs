//! Retained arrangement routing for development playback.
//!
//! Every bus is compiled once into dependency order. Shared buses therefore
//! advance once even when both a direct input and one or more sends consume
//! their pre/post-fader taps.

use crate::audio::buffer::DecodedAudio;
use crate::dsp::audition_chain::RetainedAuditionChain;
use crate::dsp::audition_gain::AuditionGain;
use crate::dsp::audition_solo::{SourceContribution, has_selection, mix_sources};
use crate::dsp::audition_source::{MixKind, MixTarget};
use crate::dsp::duck::DuckProcessor;
use crate::dsp::processor::{EffectProcessor, HistoryStorage, MAX_CHECKPOINT_STATE_BYTES};
use crate::dsp::route_fader::RouteFader;
use crate::dsp::width::WidthProcessor;
use crate::dsp::{compressor, delay_effect, limiter, reverb};
use crate::error::{EngineError, Result};
use crate::ir::canonical::{canonical_json, sha256_prefixed};
use crate::ir::route_control::RouteValue;
use crate::ir::types::{BusInputIr, DuckIr, DuckSourceIr, ProjectIr, WidthIr};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

const DUCK_STATE_BYTES_BOUND: usize = 8 * 1024;
const WIDTH_STATE_BYTES_BOUND: usize = 4 * 1024;

pub(crate) struct RouteSourceBlock {
    pub(crate) sum: DecodedAudio,
    pub(crate) playable_taps: BTreeMap<String, DecodedAudio>,
    pub(crate) clip_taps: BTreeMap<String, DecodedAudio>,
}

pub(crate) struct RouteProcessBlock {
    pub(crate) root_pre_fader: DecodedAudio,
    pub(crate) captured_pre_fader: BTreeMap<usize, DecodedAudio>,
    pub(crate) effect_frames: usize,
    pub(crate) limiter_frames: usize,
}

#[derive(Clone)]
pub(crate) enum RouteInputSource {
    Arrangement,
    Playable(Vec<String>),
    Clip(String),
    Bus(usize),
    Send {
        bus: usize,
        level_db: RouteValue,
        pre_fader: bool,
    },
}

#[derive(Clone)]
pub(crate) enum RouteDuckDetector {
    Bus(usize),
    Patterns(Vec<String>),
}

#[derive(Clone)]
pub(crate) struct RouteDuckPlan {
    pub(crate) detector: RouteDuckDetector,
    pub(crate) config: DuckIr,
}

pub(crate) struct RouteNodePlan {
    pub(crate) bus_id: String,
    pub(crate) inputs: Vec<RouteInputSource>,
    pub(crate) chain: Vec<String>,
    pub(crate) duck: Option<RouteDuckPlan>,
    pub(crate) width: Option<WidthIr>,
    pub(crate) gain_db: RouteValue,
    pub(crate) pan: RouteValue,
}

/// Canonical dependency-ordered authored bus topology. Exact whole-domain
/// execution and retained Fast execution intentionally attach different DSP
/// state to this same plan.
pub(crate) struct AuthoredRoutePlan {
    pub(crate) nodes: Vec<RouteNodePlan>,
    pub(crate) root: usize,
}

pub(crate) struct RoutedBranchDependencyPlan {
    pub(crate) node_index: usize,
    pub(crate) bus_id: String,
    pub(crate) structural_hash: String,
}

pub(crate) struct RouteNodeTiming {
    pub(crate) input_compensation_frames: Vec<usize>,
    pub(crate) input_latency_frames: usize,
    pub(crate) input_tail_frames: usize,
    pub(crate) input_active_end: usize,
    pub(crate) chain_latency_frames: usize,
    pub(crate) chain_tail_frames: usize,
    pub(crate) program_compensation_frames: usize,
    pub(crate) detector_compensation_frames: usize,
    pub(crate) latency_frames: usize,
    pub(crate) tail_frames: usize,
    pub(crate) output_active_end: usize,
}

struct RoutePlanCompiler<'a> {
    project: &'a ProjectIr,
    nodes: Vec<RouteNodePlan>,
    indices: BTreeMap<String, usize>,
    visiting: BTreeSet<String>,
}

impl<'a> RoutePlanCompiler<'a> {
    fn compile_bus(&mut self, bus_id: &str) -> Result<usize> {
        if let Some(index) = self.indices.get(bus_id) {
            return Ok(*index);
        }
        if !self.visiting.insert(bus_id.to_owned()) {
            return Err(EngineError::new(
                "INVALID_ROUTE_CYCLE",
                format!("authored route cycle at {bus_id}"),
            ));
        }
        let bus = self
            .project
            .buses
            .get(bus_id)
            .ok_or_else(|| EngineError::new("INVALID_IR", format!("missing bus: {bus_id}")))?;
        let mut inputs = Vec::with_capacity(bus.inputs.len());
        for input in &bus.inputs {
            inputs.push(match input {
                BusInputIr::Arrangement { arrangement }
                    if arrangement == &self.project.roots.arrangement =>
                {
                    RouteInputSource::Arrangement
                }
                BusInputIr::Playable { patterns } => RouteInputSource::Playable(patterns.clone()),
                BusInputIr::Clip { clip } => RouteInputSource::Clip(clip.clone()),
                BusInputIr::Bus { bus } => RouteInputSource::Bus(self.compile_bus(bus)?),
                BusInputIr::Send {
                    source,
                    level_db,
                    pre_fader,
                } => RouteInputSource::Send {
                    bus: self.compile_bus(source)?,
                    level_db: level_db.clone(),
                    pre_fader: *pre_fader,
                },
                BusInputIr::Arrangement { .. } => {
                    return Err(EngineError::new(
                        "UNPLACED_BUS_INPUT",
                        "bus arrangement input is not the project arrangement",
                    ));
                }
                BusInputIr::Graph { .. } => {
                    return Err(EngineError::new(
                        "INVALID_IR",
                        "arrangement bus cannot render an unplaced graph",
                    ));
                }
            });
        }
        let duck = bus
            .duck
            .as_ref()
            .map(|config| -> Result<_> {
                let detector = match &config.source {
                    DuckSourceIr::Bus { bus } => RouteDuckDetector::Bus(self.compile_bus(bus)?),
                    DuckSourceIr::PlacedPattern { patterns } => {
                        RouteDuckDetector::Patterns(patterns.clone())
                    }
                    DuckSourceIr::GhostPattern { sources } => RouteDuckDetector::Patterns(
                        sources
                            .iter()
                            .map(|source| source.source.pattern.clone())
                            .collect(),
                    ),
                };
                Ok(RouteDuckPlan {
                    detector,
                    config: config.clone(),
                })
            })
            .transpose()?;
        let index = self.nodes.len();
        self.nodes.push(RouteNodePlan {
            bus_id: bus_id.to_owned(),
            inputs,
            chain: bus.chain.clone(),
            duck,
            width: bus.width.as_ref().cloned(),
            gain_db: bus.gain_db.clone(),
            pan: bus.pan.clone(),
        });
        self.visiting.remove(bus_id);
        self.indices.insert(bus_id.to_owned(), index);
        Ok(index)
    }
}

impl AuthoredRoutePlan {
    pub(crate) fn compile(project: &ProjectIr, root_bus: &str) -> Result<Self> {
        let mut compiler = RoutePlanCompiler {
            project,
            nodes: Vec::new(),
            indices: BTreeMap::new(),
            visiting: BTreeSet::new(),
        };
        let root = compiler.compile_bus(root_bus)?;
        Ok(Self {
            nodes: compiler.nodes,
            root,
        })
    }

    /// The first cross-edit branch cut is deliberately narrow: two disjoint
    /// playable child buses, optional zero-latency EQ chains, and one
    /// effect-free root sum. The identity is built from canonical generated IR
    /// records selected by this compiled topology, never from source location.
    pub(crate) fn disjoint_branch_dependencies(
        &self,
        project: &ProjectIr,
        project_value: &Value,
    ) -> Result<Vec<RoutedBranchDependencyPlan>> {
        let root = &self.nodes[self.root];
        if !root.chain.is_empty() || root.duck.is_some() || root.width.is_some() {
            return Ok(vec![]);
        }
        let [RouteInputSource::Bus(first), RouteInputSource::Bus(second)] = root.inputs.as_slice()
        else {
            return Ok(vec![]);
        };
        if first == second {
            return Ok(vec![]);
        }
        let children = [*first, *second];
        let mut seen_patterns = BTreeSet::new();
        for index in children {
            let child = &self.nodes[index];
            let [RouteInputSource::Playable(patterns)] = child.inputs.as_slice() else {
                return Ok(vec![]);
            };
            if patterns.is_empty()
                || child.duck.is_some()
                || child.width.is_some()
                || child.chain.iter().any(|effect_id| {
                    !matches!(
                        project.effects.get(effect_id),
                        Some(crate::ir::types::EffectIr::Eq { .. })
                    )
                })
                || patterns
                    .iter()
                    .any(|pattern| !seen_patterns.insert(pattern.clone()))
            {
                return Ok(vec![]);
            }
        }

        let root_object = project_value
            .as_object()
            .ok_or_else(|| EngineError::new("INVALID_IR", "project dependency is not an object"))?;
        let buses = root_object
            .get("buses")
            .and_then(Value::as_object)
            .ok_or_else(|| EngineError::new("INVALID_IR", "project buses are missing"))?;
        let effects = root_object
            .get("effects")
            .and_then(Value::as_object)
            .ok_or_else(|| EngineError::new("INVALID_IR", "project effects are missing"))?;
        let masters = root_object
            .get("masters")
            .and_then(Value::as_object)
            .ok_or_else(|| EngineError::new("INVALID_IR", "project masters are missing"))?;
        let mut source_project = project_value.clone();
        let source_object = source_project
            .as_object_mut()
            .expect("project object was checked");
        source_object.insert("buses".to_owned(), json!({}));
        source_object.insert("effects".to_owned(), json!({}));
        source_object.insert("masters".to_owned(), json!({}));
        let source_structural_hash = sha256_prefixed(
            canonical_json(&json!({
                "kind": "routed-source-structure",
                "version": "1",
                "project": source_project,
            }))?
            .as_bytes(),
        );
        let root_record = buses.get(&root.bus_id).ok_or_else(|| {
            EngineError::new("INVALID_IR", "compiled root bus dependency is missing")
        })?;
        let master_record = masters.get(&project.roots.master).ok_or_else(|| {
            EngineError::new("INVALID_IR", "compiled master dependency is missing")
        })?;
        children
            .into_iter()
            .enumerate()
            .map(|(position, node_index)| {
                let child = &self.nodes[node_index];
                let bus_record = buses.get(&child.bus_id).ok_or_else(|| {
                    EngineError::new("INVALID_IR", "compiled branch bus dependency is missing")
                })?;
                let mut neutralized_bus = bus_record.clone();
                let bus_object = neutralized_bus.as_object_mut().ok_or_else(|| {
                    EngineError::new("INVALID_IR", "compiled branch bus is not an object")
                })?;
                bus_object.insert("gainDb".to_owned(), json!(0));
                bus_object.insert("pan".to_owned(), json!(0));
                let effect_records = child
                    .chain
                    .iter()
                    .map(|effect_id| {
                        effects.get(effect_id).cloned().ok_or_else(|| {
                            EngineError::new(
                                "INVALID_IR",
                                "compiled branch effect dependency is missing",
                            )
                        })
                    })
                    .collect::<Result<Vec<_>>>()?;
                let structural_hash = sha256_prefixed(
                    canonical_json(&json!({
                        "kind": "routed-branch-structure",
                        "version": "2",
                        "sourceStructuralHash": source_structural_hash,
                        "rootBus": root_record,
                        "master": master_record,
                        "branchPosition": position,
                        "neutralizedBranchBus": neutralized_bus,
                        "branchEffects": effect_records,
                    }))?
                    .as_bytes(),
                );
                Ok(RoutedBranchDependencyPlan {
                    node_index,
                    bus_id: child.bus_id.clone(),
                    structural_hash,
                })
            })
            .collect()
    }

    pub(crate) fn timings(
        &self,
        project: &ProjectIr,
        sample_rate: u32,
        source_active_end: usize,
        tempo_bpm: Option<f64>,
    ) -> Result<Vec<RouteNodeTiming>> {
        let source_latency = crate::render::engine::timeline_source_latency_frames(project)?;
        let mut timings = Vec::<RouteNodeTiming>::with_capacity(self.nodes.len());
        for node in &self.nodes {
            let input_metadata = node
                .inputs
                .iter()
                .map(|source| match source {
                    RouteInputSource::Arrangement
                    | RouteInputSource::Playable(_)
                    | RouteInputSource::Clip(_) => (source_latency, 0),
                    RouteInputSource::Bus(index) | RouteInputSource::Send { bus: index, .. } => {
                        (timings[*index].latency_frames, timings[*index].tail_frames)
                    }
                })
                .collect::<Vec<_>>();
            let input_latency_frames = input_metadata
                .iter()
                .map(|(latency, _)| *latency)
                .max()
                .unwrap_or(0);
            let input_tail_frames = input_metadata
                .iter()
                .map(|(_, tail)| *tail)
                .max()
                .unwrap_or(0);
            let input_compensation_frames = input_metadata
                .iter()
                .map(|(latency, _)| input_latency_frames - latency)
                .collect::<Vec<_>>();
            let input_active_end = source_active_end
                .checked_add(input_latency_frames)
                .and_then(|end| end.checked_add(input_tail_frames))
                .ok_or_else(|| {
                    EngineError::new("RESOURCE_LIMIT", "authored route extent is too large")
                })?;
            let mut chain_latency_frames = 0_usize;
            let mut chain_tail_frames = 0_usize;
            for effect_id in &node.chain {
                let effect = project.effects.get(effect_id).ok_or_else(|| {
                    EngineError::new(
                        "INVALID_IR",
                        format!("processor chain refers to missing effect: {effect_id}"),
                    )
                })?;
                let (latency, tail) = match effect {
                    crate::ir::types::EffectIr::Compressor(_) => {
                        (compressor::latency_frames(effect, sample_rate)?, 0)
                    }
                    crate::ir::types::EffectIr::Limiter(_) => {
                        (limiter::latency_frames(effect, sample_rate)?, 0)
                    }
                    crate::ir::types::EffectIr::Delay(_) => (
                        0,
                        delay_effect::tail_frames(effect, sample_rate, tempo_bpm)?,
                    ),
                    crate::ir::types::EffectIr::Reverb(_) => {
                        (0, reverb::tail_frames(effect, sample_rate)?)
                    }
                    crate::ir::types::EffectIr::Eq { .. } => (0, 0),
                    crate::ir::types::EffectIr::Wasm(spec) => {
                        (0, crate::dsp::wasm::tail_frames(spec, sample_rate)?)
                    }
                    crate::ir::types::EffectIr::Distortion(_) => {
                        (crate::dsp::distortion::latency_frames(effect)?, 0)
                    }
                };
                chain_latency_frames = checked_add(
                    chain_latency_frames,
                    latency,
                    "authored route latency is too large",
                )?;
                chain_tail_frames =
                    checked_add(chain_tail_frames, tail, "authored route tail is too large")?;
            }
            let program_latency = checked_add(
                input_latency_frames,
                chain_latency_frames,
                "authored route latency is too large",
            )?;
            let detector_latency = node.duck.as_ref().map_or(0, |duck| match duck.detector {
                RouteDuckDetector::Bus(index) => timings[index].latency_frames,
                RouteDuckDetector::Patterns(_) => source_latency,
            });
            let latency_frames = program_latency.max(detector_latency);
            let program_compensation_frames = latency_frames - program_latency;
            let detector_compensation_frames = latency_frames - detector_latency;
            let tail_frames = checked_add(
                input_tail_frames,
                chain_tail_frames,
                "authored route tail is too large",
            )?;
            let output_active_end = source_active_end
                .checked_add(latency_frames)
                .and_then(|end| end.checked_add(tail_frames))
                .ok_or_else(|| {
                    EngineError::new("RESOURCE_LIMIT", "authored route extent is too large")
                })?;
            timings.push(RouteNodeTiming {
                input_compensation_frames,
                input_latency_frames,
                input_tail_frames,
                input_active_end,
                chain_latency_frames,
                chain_tail_frames,
                program_compensation_frames,
                detector_compensation_frames,
                latency_frames,
                tail_frames,
                output_active_end,
            });
        }
        Ok(timings)
    }
}

struct StereoDelay {
    left: Vec<f32>,
    right: Vec<f32>,
    cursor: usize,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StereoDelayCheckpoint {
    frames: usize,
    cursor: usize,
    left_bits: Vec<String>,
    right_bits: Vec<String>,
}

impl StereoDelay {
    fn initialize(&mut self) {
        self.left.fill(0.0);
        self.right.fill(0.0);
        self.cursor = 0;
    }

    fn new(frames: usize) -> Self {
        Self {
            left: vec![0.0; frames],
            right: vec![0.0; frames],
            cursor: 0,
        }
    }

    fn frames(&self) -> usize {
        self.left.len()
    }

    fn state_bytes_bound(&self, storage: HistoryStorage) -> usize {
        // Checkpoints encode two strings per frame, each with up to ten digits, quotes and comma.
        self.frames()
            .saturating_mul(storage.stereo_frame_bytes(26))
            .saturating_add(128)
    }

    fn checkpoint(&self) -> StereoDelayCheckpoint {
        StereoDelayCheckpoint {
            frames: self.frames(),
            cursor: self.cursor,
            left_bits: self
                .left
                .iter()
                .map(|sample| sample.to_bits().to_string())
                .collect(),
            right_bits: self
                .right
                .iter()
                .map(|sample| sample.to_bits().to_string())
                .collect(),
        }
    }

    fn restore_checkpoint(&mut self, state: StereoDelayCheckpoint) -> Result<()> {
        if state.frames != self.frames()
            || state.left_bits.len() != self.frames()
            || state.right_bits.len() != self.frames()
            || (state.frames == 0 && state.cursor != 0)
            || (state.frames > 0 && state.cursor >= state.frames)
        {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "route compensation checkpoint extent or cursor is incompatible",
            ));
        }
        let parse = |bits: String| -> Result<f32> {
            let parsed = bits.parse::<u32>().map_err(|_| {
                EngineError::new(
                    "INVALID_CHECKPOINT",
                    "route compensation checkpoint sample bits are malformed",
                )
            })?;
            if parsed.to_string() != bits {
                return Err(EngineError::new(
                    "INVALID_CHECKPOINT",
                    "route compensation checkpoint sample bits are not canonical",
                ));
            }
            let sample = f32::from_bits(parsed);
            if !sample.is_finite() {
                return Err(EngineError::new(
                    "INVALID_CHECKPOINT",
                    "route compensation checkpoint samples must be finite",
                ));
            }
            Ok(sample)
        };
        let left = state
            .left_bits
            .into_iter()
            .map(parse)
            .collect::<Result<Vec<_>>>()?;
        let right = state
            .right_bits
            .into_iter()
            .map(parse)
            .collect::<Result<Vec<_>>>()?;
        self.left = left;
        self.right = right;
        self.cursor = state.cursor;
        Ok(())
    }

    fn process(&mut self, audio: &mut DecodedAudio) {
        if self.left.is_empty() {
            return;
        }
        for frame in 0..audio.frames() {
            std::mem::swap(&mut audio.data[0][frame], &mut self.left[self.cursor]);
            std::mem::swap(&mut audio.data[1][frame], &mut self.right[self.cursor]);
            self.cursor += 1;
            if self.cursor == self.left.len() {
                self.cursor = 0;
            }
        }
    }
}

struct RouteInput {
    solo_sources: Vec<SourceContribution>,
    solo_gain: AuditionGain,
    source: RouteInputSource,
    compensation: StereoDelay,
    send_level: Option<(RouteFader, usize)>,
}

struct RetainedDuck {
    detector: RouteDuckDetector,
    program_compensation: StereoDelay,
    detector_compensation: StereoDelay,
    processor: DuckProcessor,
}

enum RetainedWidth {
    Stateful(WidthProcessor),
    Stateless {
        config: WidthIr,
        processor: WidthProcessor,
    },
}

struct RetainedBus {
    bus_id: String,
    audible: bool,
    inputs: Vec<RouteInput>,
    chain: RetainedAuditionChain,
    duck: Option<RetainedDuck>,
    width: Option<RetainedWidth>,
    fader: RouteFader,
    audition_gain: AuditionGain,
    latency_frames: usize,
    output_active_end: usize,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RouteInputCheckpoint {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    fader: Option<Value>,
    index: usize,
    source: Value,
    compensation: StereoDelayCheckpoint,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RetainedDuckCheckpoint {
    detector: Value,
    program_compensation: StereoDelayCheckpoint,
    detector_compensation: StereoDelayCheckpoint,
    processor: Value,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RetainedWidthCheckpoint {
    kind: String,
    config: Option<Value>,
    state: Option<Value>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RetainedBusCheckpoint {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    fader: Option<Value>,
    index: usize,
    bus_id: String,
    latency_frames: usize,
    output_active_end: usize,
    inputs: Vec<RouteInputCheckpoint>,
    chain: Value,
    duck: Option<RetainedDuckCheckpoint>,
    width: Option<RetainedWidthCheckpoint>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RouteCheckpoint {
    kind: String,
    version: String,
    frame: usize,
    root: usize,
    nodes: Vec<RetainedBusCheckpoint>,
}

struct RenderedBus {
    pre_fader: DecodedAudio,
    post_fader: DecodedAudio,
}

pub(crate) struct PreparedSolo {
    gains: Vec<Vec<(AuditionGain, Vec<SourceContribution>)>>,
    audible: Vec<bool>,
}

pub(crate) struct RetainedAuditionRoute {
    solo_targets: BTreeSet<MixTarget>,
    nodes: Vec<RetainedBus>,
    levels: Vec<usize>,
    workers: usize,
    #[cfg(test)]
    parallel_batches: usize,
    rendered: Vec<RenderedBus>,
    scratch: DecodedAudio,
    detector_scratch: DecodedAudio,
    root: usize,
    state_bytes_bound: usize,
    workspace_bytes_bound: usize,
    limiter_count: usize,
}

fn empty(sample_rate: u32, frames: usize) -> DecodedAudio {
    DecodedAudio {
        channels: 2,
        sample_rate,
        data: vec![vec![0.0; frames], vec![0.0; frames]],
    }
}

fn clear_workspace(audio: &mut DecodedAudio, frames: usize) {
    for channel in &mut audio.data {
        channel.resize(frames, 0.0);
        channel.fill(0.0);
    }
}

fn copy_workspace(output: &mut DecodedAudio, input: &DecodedAudio, frames: usize) -> Result<()> {
    clear_workspace(output, frames);
    if input.channels != 2 || input.data.len() != 2 || input.sample_rate != output.sample_rate {
        return Err(EngineError::new(
            "SESSION_DISCONTINUITY",
            "route workspace source is incompatible",
        ));
    }
    for channel in 0..2 {
        let count = frames.min(input.data[channel].len());
        output.data[channel][..count].copy_from_slice(&input.data[channel][..count]);
    }
    Ok(())
}

fn sum_padded(output: &mut DecodedAudio, input: &DecodedAudio) -> Result<()> {
    if input.channels != 2 || input.data.len() != 2 || input.sample_rate != output.sample_rate {
        return Err(EngineError::new(
            "SESSION_DISCONTINUITY",
            "route workspace source is incompatible",
        ));
    }
    for channel in 0..2 {
        for (target, source) in output.data[channel].iter_mut().zip(&input.data[channel]) {
            *target += *source;
        }
        // Preserve addition of padded +0, including signed-zero behavior.
        for target in output.data[channel]
            .iter_mut()
            .skip(input.data[channel].len())
        {
            *target += 0.0;
        }
    }
    Ok(())
}

fn sum_into(output: &mut DecodedAudio, input: &DecodedAudio) -> Result<()> {
    if output.sample_rate != input.sample_rate
        || output.frames() != input.frames()
        || input.channels != 2
        || input.data.len() != 2
    {
        return Err(EngineError::new(
            "SESSION_DISCONTINUITY",
            "audition route inputs have incompatible extents",
        ));
    }
    for channel in 0..2 {
        for (target, source) in output.data[channel].iter_mut().zip(&input.data[channel]) {
            *target += *source;
        }
    }
    Ok(())
}

fn checked_add(left: usize, right: usize, message: &'static str) -> Result<usize> {
    left.checked_add(right)
        .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", message))
}

fn input_identity(source: &RouteInputSource) -> Value {
    match source {
        RouteInputSource::Arrangement => json!({ "kind": "arrangement" }),
        RouteInputSource::Playable(patterns) => {
            json!({ "kind": "playable", "patterns": patterns })
        }
        RouteInputSource::Clip(clip) => json!({ "kind": "clip", "clip": clip }),
        RouteInputSource::Bus(bus) => json!({ "kind": "bus", "bus": bus }),
        RouteInputSource::Send {
            bus,
            level_db,
            pre_fader,
        } => json!({
            "kind": "send",
            "bus": bus,
            "levelDbBits": level_db.state_identity(),
            "preFader": pre_fader,
        }),
    }
}

fn detector_identity(detector: &RouteDuckDetector) -> Value {
    match detector {
        RouteDuckDetector::Bus(bus) => json!({ "kind": "bus", "bus": bus }),
        RouteDuckDetector::Patterns(patterns) => {
            json!({ "kind": "patterns", "patterns": patterns })
        }
    }
}

fn width_identity(width: &WidthIr) -> Value {
    json!({
        "amountBits": width.amount.state_identity(),
        "monoBelowHzBits": width
            .mono_below_hz
            .as_option()
            .map(|value| value.to_bits().to_string()),
    })
}

impl RetainedAuditionRoute {
    /// The caller has proved equality of the complete native IR except bus
    /// gain/pan. Check owner correspondence again before capturing transitions.
    pub(crate) fn prepare_fader_adoption(
        &self,
        candidate: &Self,
        physical_frame: usize,
    ) -> Result<Vec<Option<crate::dsp::route_fader::FaderTransition>>> {
        if self.root != candidate.root
            || self.nodes.len() != candidate.nodes.len()
            || self.nodes.iter().zip(&candidate.nodes).any(|(old, new)| {
                old.bus_id != new.bus_id || old.latency_frames != new.latency_frames
            })
        {
            return Err(EngineError::new(
                "INVALID_REVISION",
                "route fader owners differ",
            ));
        }
        self.nodes
            .iter()
            .zip(&candidate.nodes)
            .map(|(node, new)| {
                node.fader.prepare_transition(
                    &new.fader,
                    self.scratch.sample_rate,
                    physical_frame.saturating_sub(node.latency_frames),
                )
            })
            .collect()
    }

    pub(crate) fn adopt_parameters(&mut self, candidate: &mut Self) {
        for (old, new) in self.nodes.iter_mut().zip(&mut candidate.nodes) {
            old.chain.adopt_parameters(&mut new.chain);
        }
    }

    pub(crate) fn adopt_faders(
        &mut self,
        candidate: &mut Self,
        transitions: Vec<Option<crate::dsp::route_fader::FaderTransition>>,
    ) {
        for ((old, new), transition) in self
            .nodes
            .iter_mut()
            .zip(&mut candidate.nodes)
            .zip(transitions)
        {
            // Swap preserves the candidate's bounded owner for retirement.
            std::mem::swap(&mut old.fader, &mut new.fader);
            old.fader.set_transition(transition);
        }
    }

    pub(crate) fn initialize(&mut self, frame: usize) -> Result<()> {
        if frame > i64::MAX as usize {
            return Err(EngineError::new(
                "RESOURCE_LIMIT",
                "route anchor is too large",
            ));
        }
        for node in &mut self.nodes {
            node.fader.clear_transition();
            node.audition_gain.settle();
            for input in &mut node.inputs {
                input.compensation.initialize();
                input.solo_gain.settle();
                for source in &mut input.solo_sources {
                    source.gain.settle();
                }
            }
            node.chain.initialize(frame)?;
            if let Some(duck) = &mut node.duck {
                duck.program_compensation.initialize();
                duck.detector_compensation.initialize();
                duck.processor.initialize(frame)?;
            }
            match &mut node.width {
                Some(
                    RetainedWidth::Stateful(processor) | RetainedWidth::Stateless { processor, .. },
                ) => processor.initialize(frame)?,
                None => {}
            }
        }
        Ok(())
    }

    pub(crate) fn new(
        seed: i64,
        project: &ProjectIr,
        root_bus: &str,
        sample_rate: u32,
        source_duration_frames: usize,
        tempo_bpm: Option<f64>,
        mut reservation: Option<&mut crate::render::preparation::PlanReservation>,
    ) -> Result<Self> {
        let plan = AuthoredRoutePlan::compile(project, root_bus)?;
        let timings = plan.timings(project, sample_rate, source_duration_frames, tempo_bpm)?;
        // Canonical node order is retained for checkpoints and fan-in. Only
        // execution groups change; detector edges are real dependencies too.
        let mut levels = Vec::with_capacity(plan.nodes.len());
        for node in &plan.nodes {
            let mut level = 0;
            for input in &node.inputs {
                if let RouteInputSource::Bus(index) | RouteInputSource::Send { bus: index, .. } =
                    input
                {
                    level = level.max(levels[*index] + 1);
                }
            }
            if let Some(RouteDuckPlan {
                detector: RouteDuckDetector::Bus(index),
                ..
            }) = &node.duck
            {
                level = level.max(levels[*index] + 1);
            }
            levels.push(level);
        }

        let mut workspace_bytes = plan
            .nodes
            .len()
            .checked_add(1)
            .and_then(|count| {
                count.checked_mul(2 * (crate::audio::buffer::BLOCK_SIZE * 8 + 128) + 512)
            })
            .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "route workspace is too large"))?;
        if workspace_bytes > 64 * 1024 * 1024 {
            return Err(EngineError::new(
                "RESOURCE_LIMIT",
                "route workspace exceeds 64 MiB",
            ));
        }
        if let Some(reservation) = &mut reservation {
            reservation.reserve(workspace_bytes)?;
        }
        let mut nodes = Vec::<RetainedBus>::with_capacity(plan.nodes.len());
        for (planned, timing) in plan.nodes.iter().zip(&timings) {
            if planned.inputs.is_empty() {
                return Err(EngineError::new(
                    "UNSUPPORTED_DEV_SESSION",
                    "Fast retained arrangement buses require at least one input",
                ));
            }
            let mut inputs = Vec::with_capacity(planned.inputs.len());
            for (source, compensation_frames) in
                planned.inputs.iter().zip(&timing.input_compensation_frames)
            {
                inputs.push(RouteInput {
                    solo_sources: Vec::new(),
                    solo_gain: AuditionGain::default(),
                    source: source.clone(),
                    compensation: StereoDelay::new(*compensation_frames),
                    send_level: match source {
                        RouteInputSource::Send { bus, level_db, .. } => Some((
                            RouteFader::new_seeded(seed, level_db, &RouteValue::Static(0.0))?,
                            timings[*bus].latency_frames,
                        )),
                        _ => None,
                    },
                });
            }
            let effects = planned
                .chain
                .iter()
                .map(|effect_id| {
                    project.effects.get(effect_id).cloned().ok_or_else(|| {
                        EngineError::new(
                            "INVALID_IR",
                            format!("processor chain refers to missing effect: {effect_id}"),
                        )
                    })
                })
                .collect::<Result<Vec<_>>>()?;
            let chain = RetainedAuditionChain::new(
                seed,
                effects,
                sample_rate,
                timing.input_latency_frames,
                timing.input_active_end,
                tempo_bpm,
                reservation.as_deref_mut(),
            )?;
            workspace_bytes = workspace_bytes
                .checked_add(chain.workspace_bytes_bound())
                .filter(|bytes| *bytes <= 64 * 1024 * 1024)
                .ok_or_else(|| {
                    EngineError::new("RESOURCE_LIMIT", "route workspace exceeds 64 MiB")
                })?;
            let planned_chain_end = timing
                .input_active_end
                .checked_add(timing.chain_latency_frames)
                .and_then(|end| end.checked_add(timing.chain_tail_frames))
                .ok_or_else(|| {
                    EngineError::new("RESOURCE_LIMIT", "audition route extent is too large")
                })?;
            if chain.latency_frames() != timing.chain_latency_frames
                || chain.output_active_end() != planned_chain_end
            {
                return Err(EngineError::new(
                    "INVALID_IR",
                    "retained effect timing differs from the authored route plan",
                ));
            }
            let duck = if let Some(duck) = &planned.duck {
                Some(RetainedDuck {
                    detector: duck.detector.clone(),
                    program_compensation: StereoDelay::new(timing.program_compensation_frames),
                    detector_compensation: StereoDelay::new(timing.detector_compensation_frames),
                    processor: DuckProcessor::new(&duck.config, sample_rate)?,
                })
            } else {
                None
            };
            let width = match &planned.width {
                Some(config)
                    if config.mono_below_hz.as_option().is_some()
                        || super::stochastic_control::contains(&serde_json::to_value(
                            &config.amount,
                        )?) =>
                {
                    Some(RetainedWidth::Stateful(WidthProcessor::new_seeded(
                        seed,
                        config,
                        sample_rate,
                    )?))
                }
                Some(config) => Some(RetainedWidth::Stateless {
                    config: config.clone(),
                    processor: WidthProcessor::new_seeded(seed, config, sample_rate)?,
                }),
                None => None,
            };
            nodes.push(RetainedBus {
                bus_id: planned.bus_id.clone(),
                audible: true,
                inputs,
                chain,
                duck,
                width,
                fader: RouteFader::new_seeded(seed, &planned.gain_db, &planned.pan)?,
                audition_gain: AuditionGain::default(),
                latency_frames: timing.latency_frames,
                output_active_end: timing.output_active_end,
            });
        }
        let limiter_count = nodes.iter().map(|node| node.chain.limiter_count()).sum();
        let workspace_before_controls = workspace_bytes;
        let storage = HistoryStorage::for_audition(reservation.as_deref());
        let state_bytes_bound = nodes.iter().try_fold(256_usize, |total, node| {
            let mut controls = node.fader.state_bytes_bound()?;
            for input in &node.inputs {
                if let Some((fader, _)) = &input.send_level {
                    controls = checked_add(
                        controls,
                        fader.state_bytes_bound()?,
                        "send control storage too large",
                    )?;
                }
            }
            if let Some(
                RetainedWidth::Stateful(p) | RetainedWidth::Stateless { processor: p, .. },
            ) = &node.width
            {
                controls = checked_add(
                    controls,
                    p.control_state_bytes_bound()?,
                    "width controls too large",
                )?;
            }
            workspace_bytes = checked_add(
                workspace_bytes,
                controls.checked_mul(16).ok_or_else(|| {
                    EngineError::new("RESOURCE_LIMIT", "fader worker storage overflow")
                })?,
                "fader worker storage too large",
            )?;
            let total = checked_add(total, controls, "route control state too large")?;

            let compensation = node.inputs.iter().try_fold(0_usize, |sum, input| {
                checked_add(
                    sum,
                    input
                        .compensation
                        .state_bytes_bound(storage)
                        .saturating_add(serde_json::to_vec(&input_identity(&input.source))?.len())
                        .saturating_add(64),
                    "audition state is too large",
                )
            })?;
            let duck = node.duck.as_ref().map_or(0, |duck| {
                duck.program_compensation
                    .state_bytes_bound(storage)
                    .saturating_add(duck.detector_compensation.state_bytes_bound(storage))
                    .saturating_add(DUCK_STATE_BYTES_BOUND)
            });
            let width = if node.width.is_some() {
                WIDTH_STATE_BYTES_BOUND
            } else {
                0
            };
            let metadata = serde_json::to_vec(&node.bus_id)?.len().saturating_add(512);
            let detector_identity_bytes = node
                .duck
                .as_ref()
                .map(|duck| {
                    serde_json::to_vec(&detector_identity(&duck.detector)).map(|bytes| bytes.len())
                })
                .transpose()?
                .unwrap_or(0);
            checked_add(
                total,
                node.chain
                    .state_bytes_bound()
                    .saturating_add(compensation)
                    .saturating_add(duck)
                    .saturating_add(width)
                    .saturating_add(metadata)
                    .saturating_add(detector_identity_bytes),
                "audition state is too large",
            )
        })?;
        if workspace_bytes > 64 * 1024 * 1024 {
            return Err(EngineError::new(
                "RESOURCE_LIMIT",
                "route workspace exceeds 64 MiB",
            ));
        }
        if let Some(reservation) = &mut reservation {
            reservation.reserve(workspace_bytes - workspace_before_controls)?;
        }
        if state_bytes_bound > MAX_CHECKPOINT_STATE_BYTES {
            return Err(EngineError::new(
                "RESOURCE_LIMIT",
                "audition route state exceeds 16 MiB",
            ));
        }
        if plan.nodes.iter().any(|node| !node.chain.is_empty())
            && crate::render::workers::count() > 1
        {
            crate::render::workers::prepare()?;
        }
        let mut route = Self {
            solo_targets: BTreeSet::new(),
            rendered: (0..nodes.len())
                .map(|_| RenderedBus {
                    pre_fader: empty(sample_rate, crate::audio::buffer::BLOCK_SIZE),
                    post_fader: empty(sample_rate, crate::audio::buffer::BLOCK_SIZE),
                })
                .collect(),
            scratch: empty(sample_rate, crate::audio::buffer::BLOCK_SIZE),
            detector_scratch: empty(sample_rate, crate::audio::buffer::BLOCK_SIZE),
            nodes,
            levels,
            workers: crate::render::workers::count(),
            #[cfg(test)]
            parallel_batches: 0,
            root: plan.root,
            state_bytes_bound,
            workspace_bytes_bound: workspace_bytes,
            limiter_count,
        };
        route.initialize(0)?;
        Ok(route)
    }

    pub(crate) fn latency_frames(&self) -> usize {
        self.nodes[self.root].latency_frames
    }

    pub(crate) fn output_active_end(&self) -> usize {
        self.nodes[self.root].output_active_end
    }

    pub(crate) fn workspace_bytes_bound(&self) -> usize {
        self.workspace_bytes_bound
    }

    pub(crate) fn state_bytes_bound(&self) -> usize {
        self.state_bytes_bound
    }

    pub(crate) fn limiter_count(&self) -> usize {
        self.limiter_count
    }

    pub(crate) fn retained_frames(&self) -> usize {
        self.nodes
            .iter()
            .map(|node| node.chain.retained_frames())
            .sum()
    }

    pub(crate) fn limiter_retained_frames(&self) -> usize {
        self.nodes
            .iter()
            .map(|node| node.chain.limiter_retained_frames())
            .sum()
    }

    pub(crate) fn checkpoint(&self, frame: usize) -> Value {
        json!({
            "kind": "retained-audition-route",
            "version": "1",
            "frame": frame,
            "root": self.root,
            "nodes": self.nodes.iter().enumerate().map(|(index, node)| RetainedBusCheckpoint {
                fader: node.fader.stochastic_checkpoint(),
                index,
                bus_id: node.bus_id.clone(),
                latency_frames: node.latency_frames,
                output_active_end: node.output_active_end,
                inputs: node.inputs.iter().enumerate().map(|(index, input)| RouteInputCheckpoint {
                    fader: input.send_level.as_ref().and_then(|(fader,_)| fader.stochastic_checkpoint()),
                    index,
                    source: input_identity(&input.source),
                    compensation: input.compensation.checkpoint(),
                }).collect(),
                chain: node.chain.checkpoint(frame),
                duck: node.duck.as_ref().map(|duck| RetainedDuckCheckpoint {
                    detector: detector_identity(&duck.detector),
                    program_compensation: duck.program_compensation.checkpoint(),
                    detector_compensation: duck.detector_compensation.checkpoint(),
                    processor: duck.processor.checkpoint(),
                }),
                width: node.width.as_ref().map(|width| match width {
                    RetainedWidth::Stateful(processor) => RetainedWidthCheckpoint {
                        kind: "stateful".to_owned(),
                        config: None,
                        state: Some(processor.checkpoint()),
                    },
                    RetainedWidth::Stateless {config, ..} => RetainedWidthCheckpoint {
                        kind: "stateless".to_owned(),
                        config: Some(width_identity(config)),
                        state: None,
                    },
                }),
            }).collect::<Vec<_>>(),
        })
    }

    pub(crate) fn restore_checkpoint(&mut self, value: &Value, frame: usize) -> Result<()> {
        let state: RouteCheckpoint = serde_json::from_value(value.clone()).map_err(|_| {
            EngineError::new(
                "INVALID_CHECKPOINT",
                "audition route checkpoint state is malformed",
            )
        })?;
        if state.kind != "retained-audition-route"
            || state.version != "1"
            || state.frame != frame
            || state.root != self.root
            || state.nodes.len() != self.nodes.len()
        {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "audition route checkpoint identity or topology is incompatible",
            ));
        }
        for (index, (node, checkpoint)) in self.nodes.iter_mut().zip(state.nodes).enumerate() {
            if checkpoint.index != index
                || checkpoint.bus_id != node.bus_id
                || checkpoint.latency_frames != node.latency_frames
                || checkpoint.output_active_end != node.output_active_end
                || checkpoint.inputs.len() != node.inputs.len()
                || checkpoint.duck.is_some() != node.duck.is_some()
                || checkpoint.width.is_some() != node.width.is_some()
            {
                return Err(EngineError::new(
                    "INVALID_CHECKPOINT",
                    "audition route checkpoint bus linkage is incompatible",
                ));
            }
            for (input_index, (input, input_checkpoint)) in
                node.inputs.iter_mut().zip(checkpoint.inputs).enumerate()
            {
                if input_checkpoint.index != input_index
                    || input_checkpoint.source != input_identity(&input.source)
                {
                    return Err(EngineError::new(
                        "INVALID_CHECKPOINT",
                        "audition route checkpoint input linkage is incompatible",
                    ));
                }
                if let Some((fader, _)) = &mut input.send_level {
                    fader.restore_stochastic(input_checkpoint.fader.as_ref())?;
                } else if input_checkpoint.fader.is_some() {
                    return Err(EngineError::new(
                        "INVALID_CHECKPOINT",
                        "unexpected send fader state",
                    ));
                }
                input
                    .compensation
                    .restore_checkpoint(input_checkpoint.compensation)?;
            }
            node.fader.restore_stochastic(checkpoint.fader.as_ref())?;
            node.chain.restore_checkpoint(&checkpoint.chain, frame)?;
            if let (Some(duck), Some(duck_checkpoint)) = (&mut node.duck, checkpoint.duck) {
                if duck_checkpoint.detector != detector_identity(&duck.detector) {
                    return Err(EngineError::new(
                        "INVALID_CHECKPOINT",
                        "audition route checkpoint detector linkage is incompatible",
                    ));
                }
                duck.program_compensation
                    .restore_checkpoint(duck_checkpoint.program_compensation)?;
                duck.detector_compensation
                    .restore_checkpoint(duck_checkpoint.detector_compensation)?;
                duck.processor
                    .restore_checkpoint(&duck_checkpoint.processor)?;
            }
            match (&mut node.width, checkpoint.width) {
                (Some(RetainedWidth::Stateful(processor)), Some(width))
                    if width.kind == "stateful"
                        && width.config.is_none()
                        && width.state.is_some() =>
                {
                    processor
                        .restore_checkpoint(width.state.as_ref().expect("state was checked"))?;
                }
                (Some(RetainedWidth::Stateless { config, .. }), Some(width))
                    if width.kind == "stateless"
                        && width.state.is_none()
                        && width.config == Some(width_identity(config)) => {}
                (None, None) => {}
                _ => {
                    return Err(EngineError::new(
                        "INVALID_CHECKPOINT",
                        "audition route checkpoint width topology is incompatible",
                    ));
                }
            }
        }
        Ok(())
    }

    pub(crate) fn contains_bus(&self, id: &str) -> bool {
        self.nodes.iter().any(|node| node.bus_id == id)
    }

    // A sidechain can still be processing when its own output is excluded by solo.
    pub(crate) fn audible_sources(&self) -> impl Iterator<Item = &SourceContribution> {
        self.nodes
            .iter()
            .filter(|node| node.audible)
            .flat_map(|node| &node.inputs)
            .flat_map(|input| &input.solo_sources)
    }

    pub(crate) fn bus_outputs(&self) -> impl Iterator<Item = (&str, usize, &DecodedAudio)> {
        // The root fader is applied by the session after the route returns.
        self.nodes
            .iter()
            .zip(&self.rendered)
            .enumerate()
            .filter(|(index, (node, _))| *index != self.root && node.audible)
            .map(|(_, (node, output))| {
                (
                    node.bus_id.as_str(),
                    node.latency_frames,
                    &output.post_fader,
                )
            })
    }

    pub(crate) fn prepare_audition_gains(
        &self,
        values: &BTreeMap<String, (f64, bool, bool)>,
        rate: u32,
        frame: usize,
        immediate: bool,
    ) -> Result<Vec<AuditionGain>> {
        self.nodes
            .iter()
            .map(|node| {
                let (trim, mute, _) = values
                    .get(&node.bus_id)
                    .copied()
                    .unwrap_or((0.0, false, false));
                node.audition_gain
                    .prepare(trim, mute, rate, frame, immediate)
            })
            .collect()
    }

    pub(crate) fn configure_source_solo(
        &mut self,
        targets: &BTreeSet<MixTarget>,
        audible: &BTreeSet<MixTarget>,
        reservation: Option<&mut crate::render::preparation::PlanReservation>,
    ) -> Result<()> {
        let count: usize = self
            .nodes
            .iter()
            .flat_map(|node| &node.inputs)
            .map(|input| match &input.source {
                RouteInputSource::Arrangement => audible.len(),
                RouteInputSource::Playable(patterns) => patterns.len(),
                RouteInputSource::Clip(_) => 1,
                _ => 0,
            })
            .sum();
        if count > 16384 {
            return Err(EngineError::new(
                "RESOURCE_LIMIT",
                "source solo routing exceeds 16384 contributions",
            ));
        }
        if let Some(reservation) = reservation {
            reservation.reserve(count * 512 + targets.len() * 256)?;
        }
        self.state_bytes_bound = checked_add(
            self.state_bytes_bound,
            count * 256
                + targets
                    .iter()
                    .map(|target| target.id.len() + 128)
                    .sum::<usize>(),
            "source solo state exceeds bounds",
        )?;
        self.solo_targets = targets.clone();
        for node in &mut self.nodes {
            for input in &mut node.inputs {
                let targets: Vec<MixTarget> = match &input.source {
                    RouteInputSource::Arrangement => audible.iter().cloned().collect(),
                    RouteInputSource::Playable(patterns) => patterns
                        .iter()
                        .map(|id| MixTarget {
                            kind: MixKind::Pattern,
                            id: id.clone(),
                        })
                        .collect(),
                    RouteInputSource::Clip(id) => vec![MixTarget {
                        kind: MixKind::Clip,
                        id: id.clone(),
                    }],
                    _ => vec![],
                };
                input.solo_sources = targets
                    .into_iter()
                    .map(|target| SourceContribution {
                        target,
                        gain: AuditionGain::default(),
                    })
                    .collect();
            }
        }
        Ok(())
    }

    pub(crate) fn prepare_solo_gains(
        &self,
        values: &BTreeMap<MixTarget, (f64, bool, bool)>,
        rate: u32,
        frame: usize,
        immediate: bool,
    ) -> Result<PreparedSolo> {
        let indices: BTreeMap<MixTarget, usize> = self
            .solo_targets
            .iter()
            .cloned()
            .enumerate()
            .map(|(index, target)| (target, index))
            .collect();
        let base = indices.len();
        let index_for = |target: &MixTarget| {
            indices.get(target).copied().ok_or_else(|| {
                EngineError::new(
                    "INVALID_IR",
                    "solo source is absent from prepared native inventory",
                )
            })
        };
        let mut inputs = vec![vec![None]; base];
        let mut detectors = vec![vec![]; base];
        let mut solos: BTreeSet<usize> = indices
            .iter()
            .filter_map(|(target, index)| {
                values
                    .get(target)
                    .is_some_and(|value| value.2)
                    .then_some(*index)
            })
            .collect();
        for (index, node) in self.nodes.iter().enumerate() {
            let mut edges = Vec::new();
            for input in &node.inputs {
                match &input.source {
                    RouteInputSource::Bus(id) | RouteInputSource::Send { bus: id, .. } => {
                        edges.push(Some(base + id))
                    }
                    _ => {
                        for source in &input.solo_sources {
                            edges.push(Some(index_for(&source.target)?));
                        }
                    }
                }
            }
            inputs.push(edges);
            let dependencies = match &node.duck {
                Some(RetainedDuck {
                    detector: RouteDuckDetector::Bus(index),
                    ..
                }) => vec![base + index],
                Some(RetainedDuck {
                    detector: RouteDuckDetector::Patterns(patterns),
                    ..
                }) => patterns
                    .iter()
                    .map(|id| {
                        index_for(&MixTarget {
                            kind: MixKind::Pattern,
                            id: id.clone(),
                        })
                    })
                    .collect::<Result<Vec<_>>>()?,
                _ => vec![],
            };
            detectors.push(dependencies);
            if values
                .get(&MixTarget {
                    kind: MixKind::Bus,
                    id: node.bus_id.clone(),
                })
                .is_some_and(|value| value.2)
            {
                solos.insert(base + index);
            }
        }
        let (edges, audible) = crate::dsp::audition_solo::select_edges(&inputs, &detectors, &solos);
        let mut gains = Vec::new();
        for (node, row) in self.nodes.iter().zip(&edges[base..]) {
            let mut row_index = 0;
            let mut prepared = Vec::new();
            for input in &node.inputs {
                if matches!(
                    input.source,
                    RouteInputSource::Bus(_) | RouteInputSource::Send { .. }
                ) {
                    let gain =
                        input
                            .solo_gain
                            .prepare(0.0, !row[row_index], rate, frame, immediate)?;
                    row_index += 1;
                    prepared.push((gain, vec![]));
                } else {
                    let mut sources = Vec::new();
                    for source in &input.solo_sources {
                        sources.push(SourceContribution {
                            target: source.target.clone(),
                            gain: source.gain.prepare(
                                0.0,
                                !row[row_index],
                                rate,
                                frame,
                                immediate,
                            )?,
                        });
                        row_index += 1;
                    }
                    prepared.push((AuditionGain::default(), sources));
                }
            }
            gains.push(prepared);
        }
        Ok(PreparedSolo {
            gains,
            audible: audible[base..].to_vec(),
        })
    }

    pub(crate) fn adopt_solo_gains(&mut self, gains: PreparedSolo) {
        for ((node, row), audible) in self.nodes.iter_mut().zip(gains.gains).zip(gains.audible) {
            node.audible = audible;
            for (input, (gain, sources)) in node.inputs.iter_mut().zip(row) {
                input.solo_gain = gain;
                input.solo_sources = sources;
            }
        }
    }

    pub(crate) fn adopt_audition_gains(&mut self, gains: Vec<AuditionGain>) {
        assert_eq!(gains.len(), self.nodes.len());
        for (node, gain) in self.nodes.iter_mut().zip(gains) {
            node.audition_gain = gain;
        }
    }

    pub(crate) fn process(
        &mut self,
        source: RouteSourceBlock,
        sample_rate: u32,
        frames: usize,
        absolute_start: usize,
        reused_pre_fader: &BTreeMap<usize, DecodedAudio>,
        capture_pre_fader: &BTreeSet<usize>,
    ) -> Result<RouteProcessBlock> {
        if frames > crate::audio::buffer::BLOCK_SIZE || sample_rate != self.scratch.sample_rate {
            return Err(EngineError::new(
                "INVALID_BLOCK",
                "retained route requires bounded blocks at its prepared rate",
            ));
        }
        let source_has_frames = source.sum.frames() > 0;
        let mut captured_pre_fader = BTreeMap::new();
        let mut effect_frames = 0_usize;
        let mut limiter_frames = 0_usize;
        let audio = &mut self.scratch;
        let detector = &mut self.detector_scratch;
        for level in 0..=self.levels.iter().copied().max().unwrap_or(0) {
            for (node_index, node) in self.nodes.iter_mut().enumerate() {
                if self.levels[node_index] != level {
                    continue;
                }
                let (previous, current) = self.rendered.split_at_mut(node_index);
                let rendered = &mut current[0];
                let output = &mut rendered.post_fader;
                clear_workspace(output, frames);
                if let Some(reused) = reused_pre_fader.get(&node_index) {
                    if reused.channels != 2
                        || reused.sample_rate != sample_rate
                        || reused.frames() != frames
                        || reused.data.len() != 2
                    {
                        return Err(EngineError::new(
                            "SESSION_DISCONTINUITY",
                            "reused route branch has an incompatible PCM shape",
                        ));
                    }
                    copy_workspace(&mut rendered.pre_fader, reused, frames)?;
                    copy_workspace(output, reused, frames)?;
                    node.fader.process_range(
                        output,
                        0,
                        frames,
                        absolute_start,
                        node.latency_frames,
                    )?;
                    node.audition_gain.process(output, absolute_start);
                    continue;
                }
                for input in &mut node.inputs {
                    clear_workspace(audio, frames);
                    if has_selection(&input.solo_sources, absolute_start) {
                        mix_sources(audio, &source, &input.solo_sources, absolute_start)?;
                    } else {
                        match &input.source {
                            RouteInputSource::Arrangement => {
                                copy_workspace(audio, &source.sum, frames)?
                            }
                            RouteInputSource::Playable(patterns) => {
                                for pattern in patterns {
                                    if let Some(tap) = source.playable_taps.get(pattern) {
                                        sum_padded(audio, tap)?;
                                    } else if source_has_frames {
                                        return Err(EngineError::new(
                                            "SESSION_DISCONTINUITY",
                                            format!(
                                                "audition route is missing playable tap: {pattern}"
                                            ),
                                        ));
                                    }
                                }
                            }
                            RouteInputSource::Clip(clip) => {
                                if let Some(tap) = source.clip_taps.get(clip) {
                                    copy_workspace(audio, tap, frames)?;
                                } else if source_has_frames {
                                    return Err(EngineError::new(
                                        "SESSION_DISCONTINUITY",
                                        format!("audition route is missing clip tap: {clip}"),
                                    ));
                                }
                            }
                            RouteInputSource::Bus(index) => {
                                copy_workspace(audio, &previous[*index].post_fader, frames)?
                            }
                            RouteInputSource::Send { bus, pre_fader, .. } => {
                                let tap = if *pre_fader {
                                    &previous[*bus].pre_fader
                                } else {
                                    &previous[*bus].post_fader
                                };
                                copy_workspace(audio, tap, frames)?;
                                let (level, latency) =
                                    input.send_level.as_ref().expect("send level was prepared");
                                level.process_range(audio, 0, frames, absolute_start, *latency)?;
                            }
                        }
                    }
                    input.compensation.process(audio);
                    input.solo_gain.process(audio, absolute_start);
                    sum_into(output, audio)?;
                }
            }
            // Inputs are ready for every node in this level. Mutable chain and
            // output owners are disjoint; no worker accesses another bus.
            let jobs: Vec<_> = self
                .nodes
                .iter_mut()
                .zip(&mut self.rendered)
                .enumerate()
                .filter(|(index, (node, _))| {
                    self.levels[*index] == level
                        && !reused_pre_fader.contains_key(index)
                        && node.chain.effect_count() > 0
                })
                .map(|(_, pair)| pair)
                .collect();
            if frames >= 128 && self.workers > 1 && !jobs.is_empty() {
                #[cfg(test)]
                {
                    self.parallel_batches += 1;
                }
                crate::render::workers::for_each_ordered(jobs, |(node, rendered)| {
                    node.chain.process(&mut rendered.post_fader, absolute_start)
                })?;
            } else {
                for (node, rendered) in jobs {
                    node.chain
                        .process(&mut rendered.post_fader, absolute_start)?;
                }
            }
            // Publish pre/post-fader taps before processing dependent levels.
            for (node_index, node) in self.nodes.iter_mut().enumerate() {
                if self.levels[node_index] != level || reused_pre_fader.contains_key(&node_index) {
                    continue;
                }
                let (previous, current) = self.rendered.split_at_mut(node_index);
                let rendered = &mut current[0];
                let output = &mut rendered.post_fader;
                effect_frames += frames * node.chain.effect_count();
                limiter_frames += frames * node.chain.limiter_count();
                if let Some(duck) = &mut node.duck {
                    clear_workspace(detector, frames);
                    match &duck.detector {
                        RouteDuckDetector::Bus(index) => {
                            copy_workspace(detector, &previous[*index].post_fader, frames)?
                        }
                        RouteDuckDetector::Patterns(patterns) => {
                            for pattern in patterns {
                                if let Some(tap) = source.playable_taps.get(pattern) {
                                    sum_padded(detector, tap)?;
                                } else if source_has_frames {
                                    return Err(EngineError::new(
                                        "SESSION_DISCONTINUITY",
                                        format!(
                                            "audition route is missing detector tap: {pattern}"
                                        ),
                                    ));
                                }
                            }
                        }
                    }
                    duck.program_compensation.process(output);
                    duck.detector_compensation.process(detector);
                    duck.processor.process(output, detector)?;
                    effect_frames += frames;
                }
                if let Some(width) = &mut node.width {
                    let (RetainedWidth::Stateful(processor)
                    | RetainedWidth::Stateless { processor, .. }) = width;
                    processor.process_range_at(
                        output,
                        0,
                        frames,
                        absolute_start,
                        node.latency_frames,
                    )?;
                    effect_frames += frames;
                }
                copy_workspace(&mut rendered.pre_fader, output, frames)?;
                node.fader
                    .process_range(output, 0, frames, absolute_start, node.latency_frames)?;
                node.audition_gain.process(output, absolute_start);
                if capture_pre_fader.contains(&node_index) {
                    captured_pre_fader.insert(node_index, rendered.pre_fader.clone());
                }
            }
        }
        // Only published output leaves the prepared workspace. Intermediate
        // fan-in, send and detector buffers are reused on the next block.
        Ok(RouteProcessBlock {
            root_pre_fader: self.rendered[self.root].pre_fader.clone(),
            captured_pre_fader,
            effect_frames,
            limiter_frames,
        })
    }
}

#[cfg(test)]
mod state_bound_tests {
    use super::*;

    #[test]
    fn compensation_admission_counts_serialized_bits_and_empty_record_headers() {
        for frames in [0, 1, 800, 8192] {
            let mut delay = StereoDelay::new(frames);
            delay.left.fill(-0.1234567);
            delay.right.fill(-1e-30);
            let state = serde_json::to_value(delay.checkpoint()).unwrap();
            let bytes = crate::ir::canonical::canonical_json(&state).unwrap().len();
            assert!(bytes <= delay.state_bytes_bound(HistoryStorage::Checkpoint));
            assert_eq!(
                delay.state_bytes_bound(HistoryStorage::Live),
                frames * 8 + 128
            );
            if frames > 0 {
                assert!(
                    bytes > frames * 8,
                    "raw PCM byte count cannot bound JSON bit strings"
                );
            }
        }
    }
}

#[cfg(test)]
mod lifecycle_tests {
    use super::*;
    use crate::ir::load::load_project;
    use std::path::PathBuf;

    fn source(project: &ProjectIr, start: usize, frames: usize) -> RouteSourceBlock {
        let audio = DecodedAudio {
            channels: 2,
            sample_rate: 48_000,
            data: vec![
                (start..start + frames)
                    .map(|n| ((n % 29) as f32 - 14.0) * 0.04)
                    .collect(),
                (start..start + frames)
                    .map(|n| ((n % 37) as f32 - 18.0) * -0.025)
                    .collect(),
            ],
        };
        RouteSourceBlock {
            sum: audio.clone(),
            playable_taps: project
                .patterns
                .keys()
                .map(|id| (id.clone(), audio.clone()))
                .collect(),
            clip_taps: project
                .clips
                .keys()
                .map(|id| (id.clone(), audio.clone()))
                .collect(),
        }
    }

    #[test]
    fn parallel_route_levels_preserve_pcm_capture_counters_and_restored_state() {
        use crate::audio::buffer::encode_planar_pcm;
        use crate::render::audit;
        for fixture in [
            "checkpoint-arrangement-parallel-bus-effects-project.ir.json",
            "arrangement-effect-controls.ir.json",
            "arrangement-send.ir.json",
            "arrangement-ghost-duck.ir.json",
        ] {
            let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("tests/fixtures")
                .join(fixture);
            let (project, _, _) = load_project(&path).unwrap();
            for rate in [44_100, 48_000, 96_000] {
                let make = || {
                    RetainedAuditionRoute::new(
                        0,
                        &project,
                        &project.masters[&project.roots.master].input,
                        rate,
                        rate as usize * 4,
                        Some(120.0),
                        None,
                    )
                    .unwrap()
                };
                let mut parallel = make();
                let mut serial = make();
                parallel.workers = 4;
                serial.workers = 1;
                let capture = (0..parallel.nodes.len()).collect();
                let mut at = 0;
                for frames in [1, 127, 128, 511, 509] {
                    let input = || {
                        let mut value = source(&project, at, frames);
                        value.sum.sample_rate = rate;
                        for tap in value
                            .playable_taps
                            .values_mut()
                            .chain(value.clip_taps.values_mut())
                        {
                            tap.sample_rate = rate;
                        }
                        value
                    };
                    audit::begin(true);
                    let a = parallel
                        .process(input(), rate, frames, at, &BTreeMap::new(), &capture)
                        .unwrap();
                    let mut aw = audit::finish().unwrap();
                    audit::begin(true);
                    let b = serial
                        .process(input(), rate, frames, at, &BTreeMap::new(), &capture)
                        .unwrap();
                    let mut bw = audit::finish().unwrap();
                    aw.scope_ms.clear();
                    bw.scope_ms.clear();
                    assert_eq!(
                        serde_json::to_value(aw).unwrap(),
                        serde_json::to_value(bw).unwrap()
                    );
                    assert_eq!(
                        encode_planar_pcm(&a.root_pre_fader),
                        encode_planar_pcm(&b.root_pre_fader)
                    );
                    assert_eq!(
                        (a.effect_frames, a.limiter_frames),
                        (b.effect_frames, b.limiter_frames)
                    );
                    for (index, audio) in a.captured_pre_fader {
                        assert_eq!(
                            encode_planar_pcm(&audio),
                            encode_planar_pcm(&b.captured_pre_fader[&index])
                        );
                    }
                    at += frames;
                    let checkpoint = parallel.checkpoint(at);
                    assert_eq!(checkpoint, serial.checkpoint(at), "{fixture} {rate} {at}");
                    let mut restored = make();
                    restored.workers = 4;
                    restored.parallel_batches = parallel.parallel_batches;
                    restored.restore_checkpoint(&checkpoint, at).unwrap();
                    parallel = restored;
                }
                if fixture.contains("parallel-bus") {
                    assert!(parallel.parallel_batches > 0);
                }
            }
        }
    }

    #[test]
    fn prepared_route_initialization_clears_complete_effect_and_detector_groups() {
        let mut covered = BTreeSet::new();
        for fixture in [
            "arrangement-effect-controls.ir.json",
            "arrangement-distortion.ir.json",
            "arrangement-limiter.ir.json",
            "arrangement-ghost-duck.ir.json",
            "arrangement-width.ir.json",
            "checkpoint-arrangement-parallel-bus-effects-project.ir.json",
        ] {
            let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("tests/fixtures")
                .join(fixture);
            let (project, _, _) = load_project(&path).unwrap();
            let root = &project.masters[&project.roots.master].input;
            let make = || {
                RetainedAuditionRoute::new(
                    0,
                    &project,
                    root,
                    48_000,
                    48_000 * 240,
                    Some(120.0),
                    None,
                )
                .unwrap()
            };
            let mut used = make();
            for node in &used.nodes {
                if node.duck.is_some() {
                    covered.insert("duck".to_owned());
                }
                if node.width.is_some() {
                    covered.insert("width".to_owned());
                }
                for stage in used.checkpoint(0)["nodes"].as_array().unwrap() {
                    for effect in stage["chain"]["stages"].as_array().unwrap() {
                        covered.insert(effect["effectKind"].as_str().unwrap().to_owned());
                    }
                }
            }
            for anchor in [0, 17, 48_000 * 90, 0] {
                used.initialize(0).unwrap();
                for start in (0..2049).step_by(512) {
                    let frames = (2049 - start).min(512);
                    used.process(
                        source(&project, start, frames),
                        48_000,
                        frames,
                        start,
                        &BTreeMap::new(),
                        &BTreeSet::new(),
                    )
                    .unwrap();
                }
                used.initialize(anchor).unwrap();
                let mut fresh = make();
                fresh.initialize(anchor).unwrap();
                let mut expected = [Vec::new(), Vec::new()];
                for offset in (0..2049).step_by(512) {
                    let frames = (2049 - offset).min(512);
                    let audio = fresh
                        .process(
                            source(&project, anchor + offset, frames),
                            48_000,
                            frames,
                            anchor + offset,
                            &BTreeMap::new(),
                            &BTreeSet::new(),
                        )
                        .unwrap()
                        .root_pre_fader;
                    for (destination, channel) in expected.iter_mut().zip(audio.data) {
                        destination.extend(channel);
                    }
                }
                let mut actual = [Vec::new(), Vec::new()];
                let mut cursor = anchor;
                for frames in [1, 17, 511, 509, 511, 500] {
                    let audio = used
                        .process(
                            source(&project, cursor, frames),
                            48_000,
                            frames,
                            cursor,
                            &BTreeMap::new(),
                            &BTreeSet::new(),
                        )
                        .unwrap()
                        .root_pre_fader;
                    for (destination, channel) in actual.iter_mut().zip(audio.data) {
                        destination.extend(channel);
                    }
                    cursor += frames;
                }
                assert_eq!(
                    actual.as_slice(),
                    expected.as_slice(),
                    "{fixture} at {anchor}"
                );
                assert!(actual.iter().flatten().all(|sample| sample.is_finite()));
            }
        }
        for kind in [
            "eq-effect",
            "compressor",
            "limiter-envelope",
            "delay-effect",
            "reverb-effect",
            "distortion",
            "duck",
            "width",
        ] {
            assert!(
                covered.contains(kind),
                "fixture coverage missing {kind}: {covered:?}"
            );
        }
    }
}
