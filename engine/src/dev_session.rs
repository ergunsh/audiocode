//! Framed, dev-owned native source session shared by retained graph, playable,
//! arrangement, and routed audition backends.

use crate::artifact::cache::{CacheContext, CheckpointObject, DependencyObject, Lookup};
use crate::artifact::paths::require_absolute_root;
use crate::audio::buffer::{
    BLOCK_SIZE, DecodedAudio, decode_planar_pcm, encode_planar_pcm, hash_pcm,
};
use crate::audio::wav::encode_wav;
use crate::cli::args::{parse_args, required, required_path};
use crate::dsp::audition_gain::AuditionGain;
use crate::dsp::audition_solo::{SourceContribution, has_selection, mix_sources};
use crate::dsp::audition_source::{MixKind, MixTarget, SourceGains};
use crate::dsp::route_fader::RouteFader;
use crate::dsp::{
    audition_chain::RetainedAuditionChain,
    audition_route::{AuthoredRoutePlan, RetainedAuditionRoute, RouteSourceBlock},
    runtime::RetainedGraphExecution,
};
use crate::error::{EngineError, Result};
use crate::ir::canonical::{canonical_json, sha256_prefixed};
use crate::ir::load::{load_prepared_project, load_project};
use crate::ir::plan::compile_plan;
use crate::ir::types::BusInputIr;
use crate::render::checkpoint;
use crate::render::engine::{
    ArrangementSession, ArrangementSessionBlock, PlayableSession, arrangement_duration_frames,
    arrangement_session_voice_state_reservation, graph_tail_frames, open_arrangement_execution,
    open_playable_session, playable_duration_frames, playable_session_voice_state_reservation,
    prepare_graph_execution, resolve_duration,
};
use crate::render::manifest::engine_profile;
use crate::render::request::{RenderOptions, validate_render_options};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::env;
use std::fs;
use std::io::{self, Read, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, mpsc};
use std::thread;

#[path = "dev_levels.rs"]
mod levels;
#[path = "dev_mix.rs"]
mod mix;
#[path = "dev_revision.rs"]
mod revision;

const PROTOCOL: &str = "native-dev-session-v19";
const EXACT_PROFILE: &str = "exact-playback-v1";
const FAST_PROFILE: &str = "limiter-envelope-audition-v1";
const INTERACTIVE_PROFILE: &str = "interactive-audition-v3";
const INTERACTIVE_POLICY: &str = "interactive-reset-v3";
const MAX_HEADER_BYTES: usize = 64 * 1024;
const MAX_PAYLOAD_BYTES: usize = 1024 * 1024;
const WAV_F32_STEREO_HEADER_BYTES: usize = 44;
const MAX_COMPLETE_CHECKPOINTS: usize = 128;
const MAX_DEPENDENCY_BLOCKS: usize = 128;

fn max_advance_frames(sample_rate: u32) -> usize {
    let two_seconds = usize::try_from(sample_rate).unwrap_or(48_000) * 2;
    two_seconds.min((MAX_PAYLOAD_BYTES - WAV_F32_STEREO_HEADER_BYTES) / 8)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum PlaybackMode {
    Exact,
    Fast,
    Interactive,
}

impl PlaybackMode {
    fn parse(mode: &str, profile: &str) -> Result<Self> {
        match (mode, profile) {
            ("exact", EXACT_PROFILE) => Ok(Self::Exact),
            ("fast", FAST_PROFILE) => Ok(Self::Fast),
            ("interactive", INTERACTIVE_PROFILE) => Ok(Self::Interactive),
            ("exact" | "fast" | "interactive", _) => Err(EngineError::new(
                "INVALID_PLAYBACK_PROFILE",
                "playback mode and audition profile are incompatible",
            )),
            _ => Err(EngineError::new(
                "INVALID_PLAYBACK_MODE",
                "playback mode must be exact, fast or interactive",
            )),
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Exact => "exact",
            Self::Fast => "fast",
            Self::Interactive => "interactive",
        }
    }

    fn profile(self) -> &'static str {
        match self {
            Self::Exact => EXACT_PROFILE,
            Self::Fast => FAST_PROFILE,
            Self::Interactive => INTERACTIVE_PROFILE,
        }
    }
}

#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Command {
    RestoreMix {
        protocol: String,
        request_id: String,
        project_hash: String,
        generation: u64,
        graph_identity: Option<String>,
        adjustments: Vec<mix::MixAdjustment>,
    },
    ApplyMix {
        protocol: String,
        request_id: String,
        project_hash: String,
        expected_generation: u64,
        generation: u64,
        adjustments: Vec<mix::MixAdjustment>,
    },
    PrepareRevision {
        protocol: String,
        request_id: String,
        generation: u64,
        project_hash: String,
        ir: String,
        options: String,
        target: String,
    },
    CandidateStatus {
        protocol: String,
        request_id: String,
        generation: u64,
    },
    ApplyRevision {
        protocol: String,
        request_id: String,
        generation: u64,
        application_frame: Option<usize>,
        #[serde(default)]
        preview_notes: bool,
    },
    NormalizeRange {
        protocol: String,
        request_id: String,
        start_seconds: f64,
        end_seconds: f64,
    },
    Advance {
        protocol: String,
        request_id: String,
        start_frame: usize,
        end_frame: usize,
    },
    Seek {
        protocol: String,
        request_id: String,
        target_frame: usize,
    },
    Cancel {
        protocol: String,
        request_id: String,
        target_request_id: String,
    },
    Close {
        protocol: String,
        request_id: String,
    },
}

struct SourceSession {
    root_bus_id: String,
    audition_gain: AuditionGain,
    mix_generation: u64,
    mix_hash: String,
    source_graph_identity: Option<String>,
    listening_mix: BTreeMap<MixTarget, (f64, bool, bool)>,
    source_targets: BTreeSet<MixTarget>,
    source_gains: SourceGains,
    direct_solo: Vec<SourceContribution>,
    meters: Option<levels::Meters>,
    project_hash: String,
    parameter_compatibility_hash: Option<String>,
    fader_compatibility_hash: Option<String>,
    note_compatibility_hash: Option<String>,
    clip_compatibility_hash: Option<String>,
    profile_hash: String,
    engine_profile_hash: String,
    playback_mode: PlaybackMode,
    take_id: Option<String>,
    initialization: Option<Value>,
    sample_rate: u32,
    source_duration_frames: usize,
    source_latency_frames: usize,
    complete_state_bytes_bound: usize,
    effect_workspace_bytes_bound: usize,
    preparation_bytes_bound: usize,
    pending_pcm_bytes_bound: usize,
    assets: crate::audio::playback_cache::SharedPlaybackCache,
    source_processing_end_frames: usize,
    duration_frames: usize,
    cursor: usize,
    source_cursor: usize,
    processing_cursor: usize,
    backend: SourceBackend,
    route: Option<RetainedAuditionRoute>,
    root_chain: RetainedAuditionChain,
    master_chain: RetainedAuditionChain,
    fader: RouteFader,
    fader_latency_frames: usize,
    artifact_root: PathBuf,
    schema_version: String,
    seed: i64,
    checkpoint_target_hash: Option<String>,
    pre_fader_dependency: Option<PreFaderDependency>,
    dependency_accumulator: Option<DependencyAccumulator>,
    dependency_detached: bool,
    branch_dependencies: Vec<RoutedBranchDependency>,
    branch_accumulators: BTreeMap<usize, DependencyAccumulator>,
    detached_branches: BTreeSet<usize>,
}

fn empty_block(sample_rate: u32, frames: usize) -> DecodedAudio {
    DecodedAudio {
        channels: 2,
        sample_rate,
        data: vec![vec![0.0; frames], vec![0.0; frames]],
    }
}

enum SourceBackend {
    Graph(RetainedGraphExecution),
    Playable(PlayableSession),
    Arrangement(Box<ArrangementSession>),
}

struct AdvanceResult {
    start: usize,
    end: usize,
    channel_peaks: Option<levels::Peaks>,
    wav: Vec<u8>,
    source_frames: usize,
    timeline_frames: usize,
    clip_frames: usize,
    limiter_frames: usize,
    limiter_retained_frames: usize,
    effect_frames: usize,
    effect_retained_frames: usize,
    effect_state_bytes_bound: usize,
    dependency_hash: Option<String>,
    dependency_object_hashes: Vec<String>,
    dependency_reused_frames: usize,
    dependency_published_frames: usize,
    processed_from: usize,
    branch_dependencies: Vec<RoutedBranchProvenance>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RoutedBranchProvenance {
    bus_id: String,
    dependency_hash: String,
    object_hashes: Vec<String>,
    reused_frames: usize,
    published_frames: usize,
}

struct SeekResult {
    cursor: usize,
    restored_frame: Option<usize>,
    checkpoint_hash: Option<String>,
    checkpoint_state_bytes: usize,
    dependency_hash: Option<String>,
    dependency_object_hashes: Vec<String>,
}

#[derive(Clone)]
struct PreFaderDependency {
    structural_hash: String,
    dependency_hash: String,
    interval_frames: usize,
    replay_master: bool,
}

struct DependencyAccumulator {
    start_frame: usize,
    audio: DecodedAudio,
}

#[derive(Clone)]
struct RoutedBranchDependency {
    node_index: usize,
    bus_id: String,
    structural_hash: String,
    dependency_hash: String,
    interval_frames: usize,
}

#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RoutedBranchDependencyManifest {
    kind: String,
    version: String,
    object_hash: String,
    dependency_hash: String,
    structural_hash: String,
    bus_id: String,
    node_index: usize,
    start_frame: usize,
    end_frame: usize,
    interval_frames: usize,
    retention_blocks: usize,
    sample_rate: u32,
    channels: usize,
    sample_format: String,
    playback_mode: String,
    playback_profile: String,
    schema_version: String,
    engine_profile_hash: String,
    seed: i64,
    pcm_hash: String,
    pcm_bytes: usize,
}

#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PreFaderDependencyManifest {
    kind: String,
    version: String,
    object_hash: String,
    dependency_hash: String,
    structural_hash: String,
    start_frame: usize,
    end_frame: usize,
    interval_frames: usize,
    retention_blocks: usize,
    sample_rate: u32,
    channels: usize,
    sample_format: String,
    playback_mode: String,
    playback_profile: String,
    schema_version: String,
    engine_profile_hash: String,
    seed: i64,
    pcm_hash: String,
    pcm_bytes: usize,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CompleteSessionCheckpoint {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    stochastic_fader: Option<Value>,
    kind: String,
    version: String,
    checkpoint_frame: usize,
    source_cursor: usize,
    processing_cursor: usize,
    route_latency_frames: usize,
    source_processing_end_frames: usize,
    duration_frames: usize,
    interval_frames: usize,
    retention_checkpoints: usize,
    source: Value,
    route: Option<Value>,
    root_chain: Value,
    master_chain: Value,
}

fn root_pre_fader_dependency(
    project: &crate::ir::types::ProjectIr,
    project_value: &Value,
    root_bus: &str,
    sample_rate: u32,
    seed: i64,
    playback_mode: PlaybackMode,
    engine_profile_hash: &str,
) -> Result<Option<PreFaderDependency>> {
    if playback_mode == PlaybackMode::Interactive {
        return Ok(None);
    }
    let master = &project.masters[&project.roots.master];
    let replay_master = !master.chain.is_empty();
    let version = if replay_master { "2" } else { "1" };
    let mut neutralized = project_value.clone();
    let bus = neutralized
        .as_object_mut()
        .and_then(|root| root.get_mut("buses"))
        .and_then(Value::as_object_mut)
        .and_then(|buses| buses.get_mut(root_bus))
        .and_then(Value::as_object_mut)
        .ok_or_else(|| EngineError::new("INVALID_IR", "root bus dependency is missing"))?;
    if !bus.contains_key("gainDb") || !bus.contains_key("pan") {
        return Err(EngineError::new(
            "INVALID_IR",
            "root bus dependency lacks its static fader",
        ));
    }
    bus.insert("gainDb".to_owned(), json!(0.0));
    bus.insert("pan".to_owned(), json!(0.0));
    let structural_hash = sha256_prefixed(
        canonical_json(&json!({
            "kind": "root-pre-fader-structure",
            "version": version,
            "neutralizedProject": neutralized,
        }))?
        .as_bytes(),
    );
    let dependency_hash = sha256_prefixed(
        canonical_json(&json!({
            "kind": "root-pre-fader-dependency",
            "version": version,
            "structuralHash": structural_hash,
            "sampleRate": sample_rate,
            "seed": seed,
            "playbackMode": playback_mode.as_str(),
            "playbackProfile": playback_mode.profile(),
            "schemaVersion": project.schema_version,
            "engineProfileHash": engine_profile_hash,
        }))?
        .as_bytes(),
    );
    Ok(Some(PreFaderDependency {
        structural_hash,
        dependency_hash,
        interval_frames: sample_rate as usize * checkpoint::INTERVAL_SECONDS,
        replay_master,
    }))
}

fn routed_branch_dependencies(
    project: &crate::ir::types::ProjectIr,
    project_value: &Value,
    root_bus: &str,
    sample_rate: u32,
    seed: i64,
    playback_mode: PlaybackMode,
    engine_profile_hash: &str,
) -> Result<Vec<RoutedBranchDependency>> {
    if playback_mode != PlaybackMode::Fast
        || !project.masters[&project.roots.master].chain.is_empty()
    {
        return Ok(vec![]);
    }
    let plan = AuthoredRoutePlan::compile(project, root_bus)?;
    plan.disjoint_branch_dependencies(project, project_value)?
        .into_iter()
        .map(|branch| {
            let dependency_hash = sha256_prefixed(
                canonical_json(&json!({
                    "kind": "routed-branch-pre-fader-pcm-dependency",
                    "version": "2",
                    "structuralHash": branch.structural_hash,
                    "busId": branch.bus_id,
                    "nodeIndex": branch.node_index,
                    "sampleRate": sample_rate,
                    "seed": seed,
                    "playbackMode": playback_mode.as_str(),
                    "playbackProfile": playback_mode.profile(),
                    "schemaVersion": project.schema_version,
                    "engineProfileHash": engine_profile_hash,
                }))?
                .as_bytes(),
            );
            Ok(RoutedBranchDependency {
                node_index: branch.node_index,
                bus_id: branch.bus_id,
                structural_hash: branch.structural_hash,
                dependency_hash,
                interval_frames: sample_rate as usize * checkpoint::INTERVAL_SECONDS,
            })
        })
        .collect()
}

impl SourceSession {
    fn open() -> Result<Self> {
        Self::open_prepared(
            parse_args(env::args().skip(2).collect())?,
            crate::audio::playback_cache::SharedPlaybackCache::default(),
        )
    }

    /// Candidate preparation supplies owned immutable configuration and the
    /// active session's shared asset reservation without changing process args.
    fn open_prepared(
        options: BTreeMap<String, String>,
        assets: crate::audio::playback_cache::SharedPlaybackCache,
    ) -> Result<Self> {
        let ir_path = required_path(&options, "--ir")?;
        let target = required(&options, "--target")?;
        let project_root = required_path(&options, "--project-root")?;
        let artifact_root = required_path(&options, "--artifact-root")?;
        let options_path = required_path(&options, "--options")?;
        let playback_mode = PlaybackMode::parse(
            required(&options, "--playback-mode")?,
            required(&options, "--playback-profile")?,
        )?;
        require_absolute_root(&project_root, "project root")?;
        require_absolute_root(&artifact_root, "artifact root")?;
        let (project, mut project_value, project_hash) =
            if playback_mode == PlaybackMode::Interactive {
                load_prepared_project(&ir_path)?
            } else {
                load_project(&ir_path)?
            };
        let render_options: RenderOptions = serde_json::from_slice(&fs::read(options_path)?)?;
        validate_render_options(&render_options)?;
        if target != project.roots.master {
            return Err(unsupported("DL-3a sessions require the master target"));
        }
        if !matches!(
            project.standalone.source_kind.as_str(),
            "signal" | "buffer" | "materialization" | "playable" | "arrangement"
        ) {
            return Err(unsupported(
                "native sessions support standalone signal, buffer, materialization, playable, or arrangement sources only",
            ));
        }
        let expected_tail = match playback_mode {
            PlaybackMode::Exact => "truncate",
            PlaybackMode::Fast | PlaybackMode::Interactive => "auto",
        };
        if render_options.intent != "preview"
            || render_options.quality != "preview"
            || render_options.encoding != "wav-f32"
            || render_options.tail.as_str() != Some(expected_tail)
        {
            return Err(unsupported(
                "native session tail policy does not match its playback mode",
            ));
        }
        let master = project
            .masters
            .get(&project.roots.master)
            .ok_or_else(|| EngineError::new("INVALID_IR", "master root is missing"))?;
        let bus = project
            .buses
            .get(&master.input)
            .ok_or_else(|| EngineError::new("INVALID_IR", "master input bus is missing"))?;
        let fast_arrangement =
            playback_mode != PlaybackMode::Exact && project.standalone.source_kind == "arrangement";
        if !fast_arrangement && (bus.width.as_ref().is_some() || bus.duck.as_ref().is_some()) {
            return Err(unsupported(
                "native ducking and width require Fast arrangement audition",
            ));
        }
        if playback_mode == PlaybackMode::Exact
            && (!bus.chain.is_empty() || !master.chain.is_empty())
        {
            return Err(unsupported(
                "Exact native sessions do not support authored processing",
            ));
        }
        let chain_effects = |ids: &[String]| -> Result<Vec<crate::ir::types::EffectIr>> {
            ids.iter()
                .map(|effect_id| {
                    project.effects.get(effect_id).cloned().ok_or_else(|| {
                        EngineError::new(
                            "INVALID_IR",
                            format!("processor chain refers to missing effect: {effect_id}"),
                        )
                    })
                })
                .collect()
        };
        let mut preparation = if playback_mode == PlaybackMode::Interactive {
            use crate::render::preparation::{PlanReservation, field_bytes, multiply, value_bytes};
            let mut reservation = PlanReservation::default();
            // Route plans/faders retain controls independently of source IR.
            // Effects may be referenced repeatedly; charge each actual chain
            // occurrence before cloning and parsing its processor configuration.
            for bus in project.buses.values() {
                let raw = &project_value["buses"][&bus.id];
                reservation.reserve(multiply(value_bytes(raw)?, 2)?)?;
                // Compatibility hashing removes these from the temporary JSON.
                for key in ["gainDb", "pan"] {
                    if let Some(value) = raw.get(key) {
                        reservation.reserve(field_bytes(key, value)?)?;
                    }
                }
            }
            for chain in project
                .buses
                .values()
                .map(|bus| &bus.chain)
                .chain(project.masters.values().map(|master| &master.chain))
            {
                for id in chain {
                    reservation
                        .reserve(multiply(value_bytes(&project_value["effects"][id])?, 2)?)?;
                }
            }
            Some(reservation)
        } else {
            None
        };
        let master_effects = chain_effects(&master.chain)?;
        let profile = engine_profile()?;
        let engine_profile_hash =
            sha256_prefixed(canonical_json(&serde_json::to_value(profile)?)?.as_bytes());
        let profile_hash = sha256_prefixed(
            canonical_json(&json!({
                "kind": "dev-playback-profile",
                "version": "1",
                "engineProfileHash": engine_profile_hash,
                "playbackMode": playback_mode.as_str(),
                "auditionAlgorithm": playback_mode.profile(),
            }))?
            .as_bytes(),
        );
        let pre_fader_dependency = root_pre_fader_dependency(
            &project,
            &project_value,
            &master.input,
            render_options.sample_rate,
            render_options.seed,
            playback_mode,
            &engine_profile_hash,
        )?;
        let mut branch_dependencies = if project.standalone.source_kind == "arrangement" {
            routed_branch_dependencies(
                &project,
                &project_value,
                &master.input,
                render_options.sample_rate,
                render_options.seed,
                playback_mode,
                &engine_profile_hash,
            )?
        } else {
            vec![]
        };
        // These digests depend only on validated IR. Consume faders and event
        // arrays before compiling the timeline, keeping the original hash order.
        let (parameter_compatibility_hash, fader_compatibility_hash, note_compatibility_hash) =
            if let Some(reservation) = &mut preparation {
                let parameter = revision::parameter_compatibility_hash(&mut project_value)?;
                let fader = revision::fader_compatibility_hash(&mut project_value)?;
                let note = revision::note_compatibility_hash(&mut project_value)?;
                reservation.reserve(crate::render::preparation::value_bytes(&project_value)?)?;
                reservation.reserve(crate::render::preparation::source_event_bytes(&project)?)?;
                (parameter, Some(fader), Some(note))
            } else {
                (None, None, None)
            };
        let mut cache = CacheContext::new(
            &artifact_root,
            &project.schema_version,
            &engine_profile_hash,
        );
        cache.playback = assets.clone();
        cache.decoded_assets_read_only = playback_mode == PlaybackMode::Interactive;
        cache.materializations_read_only = playback_mode == PlaybackMode::Interactive;
        cache.preparation = preparation.take();
        let (
            mut backend,
            source_duration_frames,
            source_processing_end_frames,
            checkpoint_target_hash,
            source_latency_frames,
        ) = match project.standalone.source_kind.as_str() {
            "signal" | "buffer" | "materialization" => {
                let (graph_id, root_id) = match bus.inputs.as_slice() {
                    [BusInputIr::Graph { graph, root }] => (graph, root),
                    _ => {
                        return Err(unsupported(
                            "graph-backed sessions require one direct graph bus input",
                        ));
                    }
                };
                let graph = project
                    .dsp_graphs
                    .get(graph_id)
                    .ok_or_else(|| EngineError::new("INVALID_IR", "session graph is missing"))?;
                if &graph.root != root_id {
                    return Err(EngineError::new(
                        "INVALID_IR",
                        "session bus root differs from graph root",
                    ));
                }
                let plan = compile_plan(graph, root_id)?;
                let source_latency = crate::dsp::graph_timing::latency_frames(&plan)?;
                let consumes_seed = plan.nodes.iter().any(|node| node.ir.purity == "seeded");
                let seed = if consumes_seed {
                    render_options.seed
                } else {
                    0
                };
                let duration_seconds =
                    resolve_duration(&project, graph, &mut cache, render_options.sample_rate)?;
                let duration_frames = crate::value::round_ties_even(
                    duration_seconds * f64::from(render_options.sample_rate),
                )? as usize;
                let graph_tail = graph_tail_frames(
                    &project,
                    graph,
                    root_id,
                    render_options.sample_rate,
                    &mut cache,
                )?;
                let processing_end = if playback_mode != PlaybackMode::Exact {
                    duration_frames.checked_add(graph_tail).ok_or_else(|| {
                        EngineError::new("RESOURCE_LIMIT", "session graph extent is too large")
                    })?
                } else {
                    duration_frames
                };
                let execution = prepare_graph_execution(
                    plan,
                    &project,
                    render_options.sample_rate,
                    seed,
                    duration_frames,
                    &mut cache,
                )?;
                let target_hash = execution.target_structural_hash().to_owned();
                (
                    SourceBackend::Graph(execution),
                    duration_frames,
                    processing_end.checked_add(source_latency).ok_or_else(|| {
                        EngineError::new("RESOURCE_LIMIT", "graph session extent is too large")
                    })?,
                    Some(target_hash),
                    source_latency,
                )
            }
            "playable" => {
                let playable = project.standalone.playable.as_ref().ok_or_else(|| {
                    EngineError::new("INVALID_IR", "playable source lacks metadata")
                })?;
                let routed_patterns = match bus.inputs.as_slice() {
                    [BusInputIr::Playable { patterns }] => patterns,
                    _ => {
                        return Err(unsupported(
                            "playable sessions require one direct playable bus input",
                        ));
                    }
                };
                let source_patterns = playable
                    .sources
                    .iter()
                    .map(|source| &source.pattern)
                    .collect::<Vec<_>>();
                if routed_patterns.iter().collect::<Vec<_>>() != source_patterns {
                    return Err(unsupported(
                        "playable session routing must include every source in canonical order",
                    ));
                }
                if playable_session_voice_state_reservation(
                    &project,
                    render_options.sample_rate,
                    playback_mode == PlaybackMode::Interactive,
                )? > crate::dsp::processor::MAX_CHECKPOINT_STATE_BYTES
                {
                    return Err(session_state_limit(
                        "playable voice state reservation exceeds 16 MiB",
                    ));
                }
                let duration_frames =
                    playable_duration_frames(&project, render_options.sample_rate)?;
                let session = open_playable_session(
                    &project,
                    render_options.sample_rate,
                    render_options.seed,
                    &mut cache,
                )?;
                let latency = session.latency_frames();
                (
                    SourceBackend::Playable(session),
                    duration_frames,
                    duration_frames.checked_add(latency).ok_or_else(|| {
                        EngineError::new("RESOURCE_LIMIT", "playable session extent is too large")
                    })?,
                    Some(format!("{project_hash}:playable")),
                    latency,
                )
            }
            "arrangement" => {
                if playback_mode == PlaybackMode::Exact {
                    match bus.inputs.as_slice() {
                        [BusInputIr::Arrangement { arrangement }]
                            if arrangement == &project.roots.arrangement => {}
                        _ => {
                            return Err(unsupported(
                                "Exact arrangement sessions require one direct arrangement input",
                            ));
                        }
                    }
                }
                if arrangement_session_voice_state_reservation(
                    &project,
                    render_options.sample_rate,
                    playback_mode == PlaybackMode::Interactive,
                )? > crate::dsp::processor::MAX_CHECKPOINT_STATE_BYTES
                {
                    return Err(session_state_limit(
                        "arrangement voice state reservation exceeds 16 MiB",
                    ));
                }
                let duration_frames =
                    arrangement_duration_frames(&project, render_options.sample_rate)?;
                let session = open_arrangement_execution(
                    &project,
                    render_options.sample_rate,
                    render_options.seed,
                    &mut cache,
                )?;
                let latency = session.latency_frames();
                (
                    SourceBackend::Arrangement(Box::new(session)),
                    duration_frames,
                    duration_frames.checked_add(latency).ok_or_else(|| {
                        EngineError::new(
                            "RESOURCE_LIMIT",
                            "arrangement session extent is too large",
                        )
                    })?,
                    Some(format!("{project_hash}:arrangement")),
                    latency,
                )
            }
            _ => unreachable!("source kind was checked above"),
        };
        preparation = cache.preparation.take();
        drop(cache);
        let tempo_bpm = crate::render::engine::constant_tempo_bpm(&project)?;
        let direct_arrangement = matches!(
            bus.inputs.as_slice(),
            [BusInputIr::Arrangement { arrangement }]
                if arrangement == &project.roots.arrangement
        );
        let uses_general_route = fast_arrangement
            && (!direct_arrangement || bus.duck.as_ref().is_some() || bus.width.as_ref().is_some());
        if let Some(reservation) = &mut preparation {
            // Reserve before constructing owned ID sets. The temporary source-ID
            // inventory and retained set may coexist; conservatively include all
            // declared IDs, even if a source is not in the prepared route.
            let bytes = project
                .patterns
                .keys()
                .chain(project.clips.keys())
                .chain(project.dsp_graphs.keys())
                .try_fold(262144_usize, |total, id| {
                    total.checked_add(4 * (id.len() + 128)).ok_or_else(|| {
                        EngineError::new("RESOURCE_LIMIT", "mix target reservation overflow")
                    })
                })?;
            reservation.reserve(bytes)?;
        }
        let mut source_targets = BTreeSet::new();
        match &backend {
            SourceBackend::Graph(_) => {
                if let [BusInputIr::Graph { graph, .. }] = bus.inputs.as_slice() {
                    source_targets.insert(MixTarget {
                        kind: MixKind::Graph,
                        id: graph.clone(),
                    });
                }
            }
            SourceBackend::Playable(owner) => {
                source_targets.extend(owner.source_ids().into_iter().map(|id| MixTarget {
                    kind: MixKind::Pattern,
                    id,
                }));
            }
            SourceBackend::Arrangement(owner) => {
                let (patterns, clips) = owner.source_ids();
                source_targets.extend(patterns.into_iter().map(|id| MixTarget {
                    kind: MixKind::Pattern,
                    id,
                }));
                source_targets.extend(clips.into_iter().map(|id| MixTarget {
                    kind: MixKind::Clip,
                    id,
                }));
            }
        }
        let source_graph_identity = if let [BusInputIr::Graph { graph, .. }] = bus.inputs.as_slice()
        {
            let graph = &project.dsp_graphs[graph];
            let aliases: Vec<_> = graph
                .aliases
                .iter()
                .filter_map(|(id, node)| (node == &graph.root).then_some(id))
                .collect();
            Some(sha256_prefixed(
                canonical_json(&if aliases.is_empty() {
                    json!({"generatedRoot":graph.root})
                } else {
                    json!({"authoredRoots":aliases})
                })?
                .as_bytes(),
            ))
        } else {
            None
        };
        let audible_source_targets = match &backend {
            SourceBackend::Arrangement(owner) => {
                let (patterns, clips) = owner.audible_source_ids();
                patterns
                    .into_iter()
                    .map(|id| MixTarget {
                        kind: MixKind::Pattern,
                        id,
                    })
                    .chain(clips.into_iter().map(|id| MixTarget {
                        kind: MixKind::Clip,
                        id,
                    }))
                    .collect()
            }
            _ => source_targets.clone(),
        };
        let mut route = if uses_general_route {
            Some(RetainedAuditionRoute::new(
                render_options.seed,
                &project,
                &master.input,
                render_options.sample_rate,
                source_duration_frames,
                tempo_bpm,
                preparation.as_mut(),
            )?)
        } else {
            None
        };
        if playback_mode == PlaybackMode::Interactive
            && let Some(route) = &mut route
        {
            route.configure_source_solo(
                &source_targets,
                &audible_source_targets,
                preparation.as_mut(),
            )?;
        }
        let direct_solo = if route.is_none() && playback_mode == PlaybackMode::Interactive {
            audible_source_targets
                .into_iter()
                .map(|target| SourceContribution {
                    target,
                    gain: AuditionGain::default(),
                })
                .collect()
        } else {
            Vec::new()
        };
        let root_effects = if route.is_some() {
            Vec::new()
        } else {
            chain_effects(&bus.chain)?
        };
        let root_input_active_end = route
            .as_ref()
            .map(RetainedAuditionRoute::output_active_end)
            .unwrap_or(source_processing_end_frames);
        let root_chain = RetainedAuditionChain::new(
            render_options.seed,
            root_effects,
            render_options.sample_rate,
            route
                .as_ref()
                .map(RetainedAuditionRoute::latency_frames)
                .unwrap_or(source_latency_frames),
            root_input_active_end,
            tempo_bpm,
            preparation.as_mut(),
        )?;
        let master_chain = RetainedAuditionChain::new(
            render_options.seed,
            master_effects,
            render_options.sample_rate,
            route
                .as_ref()
                .map(RetainedAuditionRoute::latency_frames)
                .unwrap_or(source_latency_frames)
                .checked_add(root_chain.latency_frames())
                .ok_or_else(|| {
                    EngineError::new("RESOURCE_LIMIT", "audition origin is too large")
                })?,
            root_chain.output_active_end(),
            tempo_bpm,
            preparation.as_mut(),
        )?;
        let limiter_count = root_chain
            .limiter_count()
            .checked_add(master_chain.limiter_count())
            .and_then(|value| {
                value.checked_add(
                    route
                        .as_ref()
                        .map(RetainedAuditionRoute::limiter_count)
                        .unwrap_or(0),
                )
            })
            .ok_or_else(|| {
                EngineError::new("RESOURCE_LIMIT", "audition effect count is too large")
            })?;
        if playback_mode == PlaybackMode::Fast && limiter_count > 1 {
            return Err(unsupported("Fast audition supports at most one limiter"));
        }
        let route_state_bytes = route
            .as_ref()
            .map(RetainedAuditionRoute::state_bytes_bound)
            .unwrap_or(0);
        let fader_control_bytes =
            crate::dsp::prepared_control::parameters_bytes(&json!([bus.gain_db, bus.pan]))?;
        let effect_state_bytes_bound = root_chain
            .state_bytes_bound()
            .checked_add(master_chain.state_bytes_bound())
            .and_then(|value| value.checked_add(route_state_bytes))
            .and_then(|value| value.checked_add(fader_control_bytes))
            .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "audition state is too large"))?;
        let effect_workspace_bytes = root_chain
            .workspace_bytes_bound()
            .checked_add(master_chain.workspace_bytes_bound())
            .and_then(|value| value.checked_add(fader_control_bytes.checked_mul(16)?))
            .and_then(|bytes| {
                bytes.checked_add(
                    route
                        .as_ref()
                        .map_or(0, RetainedAuditionRoute::workspace_bytes_bound),
                )
            })
            .filter(|bytes| *bytes <= 64 * 1024 * 1024)
            .ok_or_else(|| {
                EngineError::new("RESOURCE_LIMIT", "combined effect workspace exceeds 64 MiB")
            })?;
        // One command processes at a time. Interactive never accumulates
        // checkpoints/dependencies; queued commands contain headers only.
        // Reserve output PCM, WAV and framed delivery plus source tap storage.
        let source_delivery = match &backend {
            SourceBackend::Arrangement(session) => session.delivery_workspace_bytes_bound()?,
            SourceBackend::Playable(_) => (source_targets.len() + 8)
                .checked_mul(BLOCK_SIZE * 8 + 256)
                .ok_or_else(|| {
                    EngineError::new(
                        "RESOURCE_LIMIT",
                        "playable solo tap delivery exceeds bounds",
                    )
                })?,
            _ => 8 * (BLOCK_SIZE * 8 + 256),
        };
        let pending_pcm_bytes_bound = source_delivery
            .checked_add(3 * MAX_PAYLOAD_BYTES)
            .ok_or_else(|| {
                EngineError::new("RESOURCE_LIMIT", "pending PCM reservation overflow")
            })?;
        if playback_mode == PlaybackMode::Interactive && pending_pcm_bytes_bound > 16 * 1024 * 1024
        {
            return Err(EngineError {
                code: "RESOURCE_LIMIT",
                message: "Interactive pending output workspace exceeds 16 MiB".into(),
                details: Some(json!({
                    "reason": "session-output-limit",
                    "pendingPcmBytesBound": pending_pcm_bytes_bound,
                    "limitBytes": 16 * 1024 * 1024,
                })),
            });
        }
        let source_state_bytes_bound = match &backend {
            SourceBackend::Graph(execution) if playback_mode == PlaybackMode::Interactive => {
                execution.prepared_state_bytes_bound()?
            }
            SourceBackend::Playable(session) if playback_mode == PlaybackMode::Interactive => {
                session.prepared_state_bytes_bound()?
            }
            SourceBackend::Arrangement(session) if playback_mode == PlaybackMode::Interactive => {
                session.prepared_state_bytes_bound()?
            }
            SourceBackend::Graph(execution) => execution.checkpoint_state_bytes_bound()?,
            SourceBackend::Playable(session) => session.checkpoint_state_bytes_bound()?,
            SourceBackend::Arrangement(session) => session.checkpoint_state_bytes_bound()?,
        };
        let mix_state_bytes = if playback_mode == PlaybackMode::Interactive {
            // Transitioning gains, target IDs and the peak windows for each tap.
            65536
                + (source_targets.len() + project.buses.len()) * 320
                + direct_solo
                    .iter()
                    .map(|source| source.target.id.len() + 64)
                    .sum::<usize>()
                + source_targets
                    .iter()
                    .map(|target| target.id.len() + 128)
                    .sum::<usize>()
        } else {
            0
        };
        let complete_state_bytes_bound = source_state_bytes_bound
            .checked_add(effect_state_bytes_bound)
            .and_then(|value| value.checked_add(4096 + mix_state_bytes))
            .ok_or_else(|| {
                EngineError::new("RESOURCE_LIMIT", "complete audition state is too large")
            })?;
        if complete_state_bytes_bound > crate::dsp::processor::MAX_CHECKPOINT_STATE_BYTES {
            return Err(EngineError {
                code: "RESOURCE_LIMIT",
                message: "complete audition source and effect state exceeds 16 MiB".into(),
                details: Some(json!({
                    "reason": "session-state-limit",
                    "sourceStateBytesBound": source_state_bytes_bound,
                    "effectStateBytesBound": effect_state_bytes_bound,
                    "mixStateBytesBound": mix_state_bytes,
                    "completeStateBytesBound": complete_state_bytes_bound,
                    "limitBytes": crate::dsp::processor::MAX_CHECKPOINT_STATE_BYTES,
                })),
            });
        }
        let upstream_latency_frames = route
            .as_ref()
            .map(RetainedAuditionRoute::latency_frames)
            .unwrap_or(source_latency_frames);
        let route_latency_frames = root_chain
            .latency_frames()
            .checked_add(master_chain.latency_frames())
            .and_then(|value| value.checked_add(upstream_latency_frames))
            .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "audition latency is too large"))?;
        if route_latency_frames != source_latency_frames {
            branch_dependencies.clear();
        }
        let duration_frames = master_chain
            .output_active_end()
            .checked_sub(route_latency_frames)
            .ok_or_else(|| EngineError::new("INVALID_IR", "audition route extent is invalid"))?;
        crate::dsp::stochastic_admission::project(
            &project,
            render_options.sample_rate,
            duration_frames
                .checked_add(route_latency_frames)
                .ok_or_else(|| {
                    EngineError::new("RESOURCE_LIMIT", "stochastic route extent overflow")
                })?,
        )?;
        let fader_latency_frames = upstream_latency_frames + root_chain.latency_frames();
        let fader = RouteFader::new_seeded(render_options.seed, &bus.gain_db, &bus.pan)?;
        if playback_mode == PlaybackMode::Interactive
            && route_latency_frames > (render_options.sample_rate as usize / 20)
        {
            return Err(EngineError {
                code: "RESOURCE_LIMIT",
                message: "Interactive algorithmic lead exceeds 50 ms".into(),
                details: Some(json!({
                    "reason": "session-latency-limit",
                    "latencyFrames": route_latency_frames,
                    "limitFrames": render_options.sample_rate / 20,
                })),
            });
        }
        let take_id =
            if playback_mode == PlaybackMode::Interactive {
                Some(sha256_prefixed(canonical_json(&json!({
                "kind": "interactive-take", "version": "3", "policy": INTERACTIVE_POLICY,
                "projectHash": project_hash, "profileHash": profile_hash,
                "sampleRate": render_options.sample_rate, "seed": render_options.seed,
                "commands": [{"type": "initialize", "destinationFrame": 0, "anchorFrame": 0}]
            }))?.as_bytes()))
            } else {
                None
            };
        let clip_compatibility_hash =
            if let (SourceBackend::Arrangement(arrangement), Some(reservation)) =
                (&mut backend, &mut preparation)
            {
                let (hash, bindings) =
                    revision::clip_compatibility(&mut project_value, reservation)?;
                arrangement.bind_clip_migration(&bindings, reservation)?;
                Some(hash)
            } else {
                None
            };
        let preparation_bytes_bound = preparation
            .as_ref()
            .map_or(0, |reservation| reservation.bytes());
        let mix_hash = mix::mix_hash(&project_hash, &BTreeMap::new())?;
        Ok(Self {
            root_bus_id: bus.id.clone(),
            audition_gain: AuditionGain::default(),
            mix_generation: 0,
            mix_hash,
            source_graph_identity,
            listening_mix: BTreeMap::new(),
            source_targets,
            source_gains: SourceGains::default(),
            direct_solo,
            meters: (playback_mode == PlaybackMode::Interactive)
                .then(|| levels::Meters::new(render_options.sample_rate)),
            project_hash,
            parameter_compatibility_hash,
            fader_compatibility_hash,
            note_compatibility_hash,
            clip_compatibility_hash,
            profile_hash,
            engine_profile_hash,
            playback_mode,
            take_id,
            initialization: None,
            sample_rate: render_options.sample_rate,
            source_duration_frames,
            source_latency_frames,
            complete_state_bytes_bound,
            effect_workspace_bytes_bound: effect_workspace_bytes,
            preparation_bytes_bound,
            pending_pcm_bytes_bound,
            assets,
            source_processing_end_frames,
            duration_frames,
            cursor: 0,
            source_cursor: 0,
            processing_cursor: 0,
            backend,
            route,
            root_chain,
            master_chain,
            fader,
            fader_latency_frames,
            artifact_root,
            schema_version: project.schema_version.clone(),
            seed: render_options.seed,
            checkpoint_target_hash: if playback_mode == PlaybackMode::Interactive {
                None
            } else {
                checkpoint_target_hash
            },
            pre_fader_dependency,
            dependency_accumulator: None,
            dependency_detached: false,
            branch_dependencies,
            branch_accumulators: BTreeMap::new(),
            detached_branches: BTreeSet::new(),
        })
    }

    fn max_advance_at(&self, start: usize) -> usize {
        if self.playback_mode == PlaybackMode::Interactive {
            (self.sample_rate as usize * if start == 0 { 75 } else { 100 }).div_ceil(1000)
        } else {
            max_advance_frames(self.sample_rate)
        }
    }

    fn max_advance(&self) -> usize {
        self.max_advance_at(self.cursor)
    }

    fn opened(&self) -> Value {
        json!({
            "ok": true,
            "protocol": PROTOCOL,
            "type": "opened",
            "projectHash": self.project_hash,
            "mixState": (self.playback_mode==PlaybackMode::Interactive).then(||self.mix_state()),
            "profileHash": self.profile_hash,
            "engineProfileHash": self.engine_profile_hash,
            "playbackMode": self.playback_mode.as_str(),
            "playbackProfile": self.playback_mode.profile(),
            "sampleRate": self.sample_rate,
            "channels": 2,
            "sourceDurationFrames": self.source_duration_frames,
            "durationFrames": self.duration_frames,
            "cursorFrame": self.cursor,
            "capability": match &self.backend {
                SourceBackend::Graph(_) => "standalone-graph-v2",
                SourceBackend::Playable(_) => "playable-timeline-v1",
                SourceBackend::Arrangement(_) => "arrangement-timeline-v1",
            },
            "maxAdvanceFrames": if self.playback_mode == PlaybackMode::Interactive { self.sample_rate as usize / 10 } else { max_advance_frames(self.sample_rate) },
            "firstAdvanceFrames": self.max_advance(),
            "takeId": self.take_id,
            "transportPolicy": (self.playback_mode == PlaybackMode::Interactive).then_some(INTERACTIVE_POLICY),
            "routeLatencyFrames": self.route_latency_frames(),
            "routeTailFrames": self.duration_frames - self.source_duration_frames,
            "effectStateBytesBound": self.effect_state_bytes_bound(),
            "completeStateBytesBound": self.complete_state_bytes_bound,
            "effectWorkspaceBytesBound": self.effect_workspace_bytes_bound,
            "preparationBytesBound": self.preparation_bytes_bound,
            "pendingPcmBytesBound": self.pending_pcm_bytes_bound,
            "preparedPcmBytes": self.assets.reserved_bytes().0,
            "preparedKernelBytes": self.assets.reserved_bytes().1,
            "preFaderDependencyHash": self.pre_fader_dependency.as_ref().map(|value| &value.dependency_hash),
            "preFaderIntervalFrames": self.pre_fader_dependency.as_ref().map(|value| value.interval_frames),
            "routedBranchDependencies": self.branch_dependencies.iter().map(|value| json!({
                "busId": value.bus_id,
                "dependencyHash": value.dependency_hash,
                "intervalFrames": value.interval_frames,
            })).collect::<Vec<_>>(),
        })
    }

    fn dependency_replays_master(&self) -> bool {
        self.pre_fader_dependency
            .as_ref()
            .is_some_and(|value| value.replay_master)
    }

    // v2 blocks are indexed in emitted coordinates, but contain physical
    // pre-master input. Block zero additionally owns the complete startup
    // prefix; subsequent boundaries are shifted by the total route latency.
    // This preserves every input sample without inventing zero history.
    fn dependency_latency(&self) -> usize {
        if self.dependency_replays_master() {
            self.route_latency_frames()
        } else {
            0
        }
    }

    fn dependency_physical_start(&self, start_frame: usize) -> usize {
        if start_frame == 0 {
            0
        } else {
            start_frame + self.dependency_latency()
        }
    }

    fn dependency_block_identity(&self, start_frame: usize, end_frame: usize) -> Result<Value> {
        let dependency = self.pre_fader_dependency.as_ref().ok_or_else(|| {
            EngineError::new("INVALID_DEPENDENCY", "pre-fader dependency is unavailable")
        })?;
        Ok(json!({
            "kind": "root-pre-fader-pcm-block",
            "version": if dependency.replay_master { "2" } else { "1" },
            "dependencyHash": dependency.dependency_hash,
            "startFrame": start_frame,
            "endFrame": end_frame,
        }))
    }

    fn dependency_manifest(
        &self,
        start_frame: usize,
        end_frame: usize,
        object_hash: String,
        audio: &DecodedAudio,
    ) -> Result<PreFaderDependencyManifest> {
        let dependency = self.pre_fader_dependency.as_ref().ok_or_else(|| {
            EngineError::new("INVALID_DEPENDENCY", "pre-fader dependency is unavailable")
        })?;
        let pcm_bytes = audio
            .frames()
            .checked_mul(2)
            .and_then(|samples| samples.checked_mul(4))
            .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "dependency PCM is too large"))?;
        Ok(PreFaderDependencyManifest {
            kind: "root-pre-fader-pcm-block".to_owned(),
            version: if dependency.replay_master { "2" } else { "1" }.to_owned(),
            object_hash,
            dependency_hash: dependency.dependency_hash.clone(),
            structural_hash: dependency.structural_hash.clone(),
            start_frame,
            end_frame,
            interval_frames: dependency.interval_frames,
            retention_blocks: MAX_DEPENDENCY_BLOCKS,
            sample_rate: self.sample_rate,
            channels: 2,
            sample_format: "planar-f32le".to_owned(),
            playback_mode: self.playback_mode.as_str().to_owned(),
            playback_profile: self.playback_mode.profile().to_owned(),
            schema_version: self.schema_version.clone(),
            engine_profile_hash: self.engine_profile_hash.clone(),
            seed: self.seed,
            pcm_hash: hash_pcm(audio),
            pcm_bytes,
        })
    }

    fn validate_dependency_object(
        &self,
        object: &DependencyObject,
        start_frame: usize,
        end_frame: usize,
        object_hash: &str,
    ) -> Result<DecodedAudio> {
        let frames =
            end_frame + self.dependency_latency() - self.dependency_physical_start(start_frame);
        let audio = decode_planar_pcm(&object.pcm, 2, self.sample_rate, frames)?;
        let expected =
            self.dependency_manifest(start_frame, end_frame, object_hash.to_owned(), &audio)?;
        let actual: PreFaderDependencyManifest =
            serde_json::from_slice(&object.manifest).map_err(|_| {
                EngineError::new("CACHE_CORRUPT", "dependency manifest JSON is malformed")
            })?;
        if actual != expected || actual.pcm_bytes != object.pcm.len() {
            return Err(EngineError::new(
                "CACHE_CORRUPT",
                "dependency manifest does not match its identity or PCM",
            ));
        }
        Ok(audio)
    }

    fn load_dependency_block(&self, start_frame: usize) -> Result<Option<(DecodedAudio, String)>> {
        let Some(dependency) = &self.pre_fader_dependency else {
            return Ok(None);
        };
        let end_frame = start_frame
            .checked_add(dependency.interval_frames)
            .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "dependency frame is too large"))?
            .min(self.duration_frames);
        if start_frame >= end_frame {
            return Ok(None);
        }
        let identity = self.dependency_block_identity(start_frame, end_frame)?;
        let object_hash = sha256_prefixed(canonical_json(&identity)?.as_bytes());
        let cache = CacheContext::new(
            &self.artifact_root,
            &self.schema_version,
            &self.engine_profile_hash,
        );
        let guard = cache.dependency_guard(&object_hash)?;
        match guard.lookup()? {
            Lookup::Miss => Ok(None),
            Lookup::Hit(object) => {
                match self.validate_dependency_object(&object, start_frame, end_frame, &object_hash)
                {
                    Ok(audio) => Ok(Some((audio, object_hash))),
                    Err(error) => {
                        guard.quarantine(&error.message)?;
                        Ok(None)
                    }
                }
            }
            Lookup::Corrupt(reason) => {
                guard.quarantine(&reason)?;
                Ok(None)
            }
        }
    }

    fn load_dependency_range(
        &self,
        start_frame: usize,
        end_frame: usize,
    ) -> Result<Option<(DecodedAudio, Vec<String>)>> {
        let Some(dependency) = &self.pre_fader_dependency else {
            return Ok(None);
        };
        let interval = dependency.interval_frames;
        let mut cursor = start_frame;
        let mut audio = empty_block(self.sample_rate, 0);
        let mut object_hashes = Vec::new();
        while cursor < end_frame {
            let block_start = cursor / interval * interval;
            let Some((block, object_hash)) = self.load_dependency_block(block_start)? else {
                return Ok(None);
            };
            let copy_end = end_frame
                .min(block_start + interval)
                .min(self.duration_frames);
            let physical_start = self.dependency_physical_start(block_start);
            let local_start = self.dependency_physical_start(cursor) - physical_start;
            let local_end = copy_end + self.dependency_latency() - physical_start;
            audio.data[0].extend_from_slice(&block.data[0][local_start..local_end]);
            audio.data[1].extend_from_slice(&block.data[1][local_start..local_end]);
            object_hashes.push(object_hash);
            cursor = copy_end;
        }
        Ok(Some((audio, object_hashes)))
    }

    fn publish_dependency_block(&self, start_frame: usize, audio: &DecodedAudio) -> Result<bool> {
        let Some(dependency) = &self.pre_fader_dependency else {
            return Ok(false);
        };
        let end_frame = self.dependency_physical_start(start_frame) + audio.frames()
            - self.dependency_latency();
        let identity = self.dependency_block_identity(start_frame, end_frame)?;
        let object_hash = sha256_prefixed(canonical_json(&identity)?.as_bytes());
        let manifest =
            self.dependency_manifest(start_frame, end_frame, object_hash.clone(), audio)?;
        let object = DependencyObject {
            pcm: encode_planar_pcm(audio),
            manifest: format!("{}\n", canonical_json(&serde_json::to_value(manifest)?)?)
                .into_bytes(),
        };
        let cache = CacheContext::new(
            &self.artifact_root,
            &self.schema_version,
            &self.engine_profile_hash,
        );
        let guard = cache.dependency_guard(&object_hash)?;
        let published = match guard.lookup()? {
            Lookup::Miss => {
                guard.publish(&object)?;
                true
            }
            Lookup::Hit(existing) => match self.validate_dependency_object(
                &existing,
                start_frame,
                end_frame,
                &object_hash,
            ) {
                Ok(_) => false,
                Err(error) => {
                    guard.quarantine(&error.message)?;
                    guard.publish(&object)?;
                    true
                }
            },
            Lookup::Corrupt(reason) => {
                guard.quarantine(&reason)?;
                guard.publish(&object)?;
                true
            }
        };
        let retained_span = dependency
            .interval_frames
            .checked_mul(MAX_DEPENDENCY_BLOCKS)
            .ok_or_else(|| {
                EngineError::new("RESOURCE_LIMIT", "dependency retention is too large")
            })?;
        if start_frame >= retained_span {
            let expired_start = start_frame - retained_span;
            let expired_end =
                (expired_start + dependency.interval_frames).min(self.duration_frames);
            let expired_identity = self.dependency_block_identity(expired_start, expired_end)?;
            let expired_hash = sha256_prefixed(canonical_json(&expired_identity)?.as_bytes());
            cache.dependency_guard(&expired_hash)?.retire()?;
        }
        Ok(published)
    }

    fn record_dependency_audio(
        &mut self,
        start_frame: usize,
        audio: &DecodedAudio,
    ) -> Result<usize> {
        let Some(dependency) = self.pre_fader_dependency.clone() else {
            return Ok(0);
        };
        let mut cursor = start_frame;
        let mut local = 0_usize;
        let mut published_frames = 0_usize;
        while local < audio.frames() {
            let block_start = cursor.saturating_sub(self.dependency_latency())
                / dependency.interval_frames
                * dependency.interval_frames;
            let physical_start = self.dependency_physical_start(block_start);
            let block_end = (block_start + dependency.interval_frames).min(self.duration_frames)
                + self.dependency_latency();
            if self.dependency_accumulator.is_none() {
                if cursor != physical_start {
                    let skipped = (block_end - cursor).min(audio.frames() - local);
                    cursor += skipped;
                    local += skipped;
                    continue;
                }
                self.dependency_accumulator = Some(DependencyAccumulator {
                    start_frame: block_start,
                    audio: empty_block(self.sample_rate, 0),
                });
            }
            let accumulator = self.dependency_accumulator.as_mut().expect("initialized");
            if physical_start + accumulator.audio.frames() != cursor {
                self.dependency_accumulator = None;
                continue;
            }
            let take = (block_end - cursor).min(audio.frames() - local);
            accumulator.audio.data[0].extend_from_slice(&audio.data[0][local..local + take]);
            accumulator.audio.data[1].extend_from_slice(&audio.data[1][local..local + take]);
            cursor += take;
            local += take;
            if cursor == block_end {
                let completed = self.dependency_accumulator.take().expect("completed block");
                if self.publish_dependency_block(completed.start_frame, &completed.audio)? {
                    published_frames += (completed.start_frame + dependency.interval_frames)
                        .min(self.duration_frames)
                        - completed.start_frame;
                }
            }
        }
        Ok(published_frames)
    }

    fn branch_block_identity(
        &self,
        branch: &RoutedBranchDependency,
        start_frame: usize,
        end_frame: usize,
    ) -> Value {
        json!({
            "kind": "routed-branch-pre-fader-pcm-block",
            "version": "2",
            "dependencyHash": branch.dependency_hash,
            "busId": branch.bus_id,
            "nodeIndex": branch.node_index,
            "startFrame": start_frame,
            "endFrame": end_frame,
        })
    }

    fn branch_manifest(
        &self,
        branch: &RoutedBranchDependency,
        start_frame: usize,
        end_frame: usize,
        object_hash: String,
        audio: &DecodedAudio,
    ) -> Result<RoutedBranchDependencyManifest> {
        let pcm_bytes = (end_frame - start_frame)
            .checked_mul(2)
            .and_then(|samples| samples.checked_mul(4))
            .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "branch PCM is too large"))?;
        Ok(RoutedBranchDependencyManifest {
            kind: "routed-branch-pre-fader-pcm-block".to_owned(),
            version: "2".to_owned(),
            object_hash,
            dependency_hash: branch.dependency_hash.clone(),
            structural_hash: branch.structural_hash.clone(),
            bus_id: branch.bus_id.clone(),
            node_index: branch.node_index,
            start_frame,
            end_frame,
            interval_frames: branch.interval_frames,
            retention_blocks: MAX_DEPENDENCY_BLOCKS,
            sample_rate: self.sample_rate,
            channels: 2,
            sample_format: "planar-f32le".to_owned(),
            playback_mode: self.playback_mode.as_str().to_owned(),
            playback_profile: self.playback_mode.profile().to_owned(),
            schema_version: self.schema_version.clone(),
            engine_profile_hash: self.engine_profile_hash.clone(),
            seed: self.seed,
            pcm_hash: hash_pcm(audio),
            pcm_bytes,
        })
    }

    fn validate_branch_object(
        &self,
        branch: &RoutedBranchDependency,
        object: &DependencyObject,
        start_frame: usize,
        end_frame: usize,
        object_hash: &str,
    ) -> Result<DecodedAudio> {
        let audio = decode_planar_pcm(&object.pcm, 2, self.sample_rate, end_frame - start_frame)?;
        let expected = self.branch_manifest(
            branch,
            start_frame,
            end_frame,
            object_hash.to_owned(),
            &audio,
        )?;
        let actual: RoutedBranchDependencyManifest = serde_json::from_slice(&object.manifest)
            .map_err(|_| {
                EngineError::new("CACHE_CORRUPT", "branch dependency manifest is malformed")
            })?;
        if actual != expected || actual.pcm_bytes != object.pcm.len() {
            return Err(EngineError::new(
                "CACHE_CORRUPT",
                "branch dependency manifest does not match its identity or PCM",
            ));
        }
        Ok(audio)
    }

    fn load_branch_block(
        &self,
        branch: &RoutedBranchDependency,
        start_frame: usize,
    ) -> Result<Option<(DecodedAudio, String)>> {
        let end_frame = (start_frame + branch.interval_frames).min(self.duration_frames);
        if start_frame >= end_frame {
            return Ok(None);
        }
        let identity = self.branch_block_identity(branch, start_frame, end_frame);
        let object_hash = sha256_prefixed(canonical_json(&identity)?.as_bytes());
        let cache = CacheContext::new(
            &self.artifact_root,
            &self.schema_version,
            &self.engine_profile_hash,
        );
        let guard = cache.dependency_guard(&object_hash)?;
        match guard.lookup()? {
            Lookup::Miss => Ok(None),
            Lookup::Hit(object) => match self.validate_branch_object(
                branch,
                &object,
                start_frame,
                end_frame,
                &object_hash,
            ) {
                Ok(audio) => Ok(Some((audio, object_hash))),
                Err(error) => {
                    guard.quarantine(&error.message)?;
                    Ok(None)
                }
            },
            Lookup::Corrupt(reason) => {
                guard.quarantine(&reason)?;
                Ok(None)
            }
        }
    }

    fn load_branch_range(
        &self,
        branch: &RoutedBranchDependency,
        start_frame: usize,
        end_frame: usize,
    ) -> Result<Option<(DecodedAudio, Vec<String>)>> {
        let mut cursor = start_frame;
        let mut audio = empty_block(self.sample_rate, 0);
        let mut object_hashes = Vec::new();
        while cursor < end_frame {
            let block_start = cursor / branch.interval_frames * branch.interval_frames;
            let Some((block, object_hash)) = self.load_branch_block(branch, block_start)? else {
                return Ok(None);
            };
            let copy_end = end_frame.min(block_start + block.frames());
            let local_start = cursor - block_start;
            let local_end = copy_end - block_start;
            audio.data[0].extend_from_slice(&block.data[0][local_start..local_end]);
            audio.data[1].extend_from_slice(&block.data[1][local_start..local_end]);
            object_hashes.push(object_hash);
            cursor = copy_end;
        }
        Ok(Some((audio, object_hashes)))
    }

    fn publish_branch_block(
        &self,
        branch: &RoutedBranchDependency,
        start_frame: usize,
        audio: &DecodedAudio,
    ) -> Result<bool> {
        let end_frame = start_frame + audio.frames();
        let identity = self.branch_block_identity(branch, start_frame, end_frame);
        let object_hash = sha256_prefixed(canonical_json(&identity)?.as_bytes());
        let manifest =
            self.branch_manifest(branch, start_frame, end_frame, object_hash.clone(), audio)?;
        let object = DependencyObject {
            pcm: encode_planar_pcm(audio),
            manifest: format!("{}\n", canonical_json(&serde_json::to_value(manifest)?)?)
                .into_bytes(),
        };
        let cache = CacheContext::new(
            &self.artifact_root,
            &self.schema_version,
            &self.engine_profile_hash,
        );
        let guard = cache.dependency_guard(&object_hash)?;
        let published = match guard.lookup()? {
            Lookup::Miss => {
                guard.publish(&object)?;
                true
            }
            Lookup::Hit(existing) => match self.validate_branch_object(
                branch,
                &existing,
                start_frame,
                end_frame,
                &object_hash,
            ) {
                Ok(_) => false,
                Err(error) => {
                    guard.quarantine(&error.message)?;
                    guard.publish(&object)?;
                    true
                }
            },
            Lookup::Corrupt(reason) => {
                guard.quarantine(&reason)?;
                guard.publish(&object)?;
                true
            }
        };
        let retained_span = branch
            .interval_frames
            .checked_mul(MAX_DEPENDENCY_BLOCKS)
            .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "branch retention is too large"))?;
        if start_frame >= retained_span {
            let expired_start = start_frame - retained_span;
            let expired_end = (expired_start + branch.interval_frames).min(self.duration_frames);
            let expired_identity = self.branch_block_identity(branch, expired_start, expired_end);
            let expired_hash = sha256_prefixed(canonical_json(&expired_identity)?.as_bytes());
            cache.dependency_guard(&expired_hash)?.retire()?;
        }
        Ok(published)
    }

    fn record_branch_audio(
        &mut self,
        branch: &RoutedBranchDependency,
        start_frame: usize,
        audio: &DecodedAudio,
    ) -> Result<usize> {
        let mut cursor = start_frame;
        let mut local = 0_usize;
        let mut published_frames = 0_usize;
        while local < audio.frames() {
            let block_start = cursor / branch.interval_frames * branch.interval_frames;
            let block_end = (block_start + branch.interval_frames).min(self.duration_frames);
            if !self.branch_accumulators.contains_key(&branch.node_index) {
                if cursor != block_start {
                    let skipped = (block_end - cursor).min(audio.frames() - local);
                    cursor += skipped;
                    local += skipped;
                    continue;
                }
                self.branch_accumulators.insert(
                    branch.node_index,
                    DependencyAccumulator {
                        start_frame: block_start,
                        audio: empty_block(self.sample_rate, 0),
                    },
                );
            }
            let accumulator = self
                .branch_accumulators
                .get_mut(&branch.node_index)
                .expect("initialized");
            if accumulator.start_frame + accumulator.audio.frames() != cursor {
                self.branch_accumulators.remove(&branch.node_index);
                continue;
            }
            let take = (block_end - cursor).min(audio.frames() - local);
            accumulator.audio.data[0].extend_from_slice(&audio.data[0][local..local + take]);
            accumulator.audio.data[1].extend_from_slice(&audio.data[1][local..local + take]);
            cursor += take;
            local += take;
            if cursor == block_end {
                let completed = self
                    .branch_accumulators
                    .remove(&branch.node_index)
                    .expect("completed block");
                if self.publish_branch_block(branch, completed.start_frame, &completed.audio)? {
                    published_frames += completed.audio.frames();
                }
            }
        }
        Ok(published_frames)
    }

    fn complete_checkpoint_interval(&self) -> Option<usize> {
        self.checkpoint_target_hash
            .is_some()
            .then_some(self.sample_rate as usize * checkpoint::INTERVAL_SECONDS)
    }

    fn complete_checkpoint_identity(&self, frame: usize) -> Result<Value> {
        let target_hash = self.checkpoint_target_hash.as_deref().ok_or_else(|| {
            EngineError::new(
                "INVALID_CHECKPOINT",
                "session source does not expose a complete graph checkpoint identity",
            )
        })?;
        Ok(checkpoint::session_identity(
            &self.project_hash,
            match self.backend {
                SourceBackend::Graph(_) => "graph",
                SourceBackend::Playable(_) => "playable",
                SourceBackend::Arrangement(_) => "arrangement",
            },
            target_hash,
            frame,
            self.sample_rate,
            self.seed,
            self.playback_mode.as_str(),
            self.playback_mode.profile(),
            &self.schema_version,
            &self.engine_profile_hash,
        ))
    }

    fn publish_complete_checkpoint(&self, frame: usize) -> Result<()> {
        if self.dependency_detached || !self.detached_branches.is_empty() {
            return Ok(());
        }
        if self.complete_checkpoint_interval().is_none() {
            return Ok(());
        }
        let route_latency = self.route_latency_frames();
        let expected_processing_cursor = frame.checked_add(route_latency).ok_or_else(|| {
            EngineError::new("RESOURCE_LIMIT", "session checkpoint frame is too large")
        })?;
        let expected_source_cursor =
            expected_processing_cursor.min(self.source_processing_end_frames);
        if self.cursor > frame
            || self.processing_cursor != expected_processing_cursor
            || self.source_cursor != expected_source_cursor
        {
            return Err(EngineError::new(
                "SESSION_DISCONTINUITY",
                "session checkpoint cursors do not describe one public emission boundary",
            ));
        }
        let source = match &self.backend {
            SourceBackend::Graph(execution) => {
                serde_json::from_slice(&execution.capture_complete_checkpoint(self.source_cursor)?)
                    .map_err(|_| {
                        EngineError::new(
                            "INVALID_CHECKPOINT",
                            "graph session checkpoint JSON is malformed",
                        )
                    })?
            }
            SourceBackend::Playable(session) => {
                serde_json::to_value(session.capture_checkpoint(self.source_cursor)?)?
            }
            SourceBackend::Arrangement(session) => {
                serde_json::to_value(session.capture_checkpoint(self.source_cursor)?)?
            }
        };
        let record = CompleteSessionCheckpoint {
            stochastic_fader: self.fader.stochastic_checkpoint(),
            kind: "complete-dev-session".to_owned(),
            version: "1".to_owned(),
            checkpoint_frame: frame,
            source_cursor: self.source_cursor,
            processing_cursor: self.processing_cursor,
            route_latency_frames: route_latency,
            source_processing_end_frames: self.source_processing_end_frames,
            duration_frames: self.duration_frames,
            interval_frames: self
                .complete_checkpoint_interval()
                .expect("checkpoint interval was checked"),
            retention_checkpoints: MAX_COMPLETE_CHECKPOINTS,
            source,
            route: self
                .route
                .as_ref()
                .map(|route| route.checkpoint(self.processing_cursor)),
            root_chain: self.root_chain.checkpoint(self.processing_cursor),
            master_chain: self.master_chain.checkpoint(self.processing_cursor),
        };
        let state = format!("{}\n", canonical_json(&serde_json::to_value(record)?)?).into_bytes();
        if state.len() > self.complete_state_bytes_bound
            || state.len() > crate::dsp::processor::MAX_CHECKPOINT_STATE_BYTES
        {
            return Err(EngineError {
                code: "RESOURCE_LIMIT",
                message: "complete audition checkpoint exceeded its admitted state bound"
                    .to_owned(),
                details: Some(
                    json!({"stateBytes": state.len(), "admittedBytes": self.complete_state_bytes_bound,
                    "maximumBytes": crate::dsp::processor::MAX_CHECKPOINT_STATE_BYTES}),
                ),
            });
        }
        let identity = self.complete_checkpoint_identity(frame)?;
        let hash = checkpoint::hash(&identity)?;
        let object = checkpoint::object(&identity, &hash, state)?;
        let cache = CacheContext::new(
            &self.artifact_root,
            &self.schema_version,
            &self.engine_profile_hash,
        );
        let guard = cache.checkpoint_guard(&hash)?;
        let publication = match guard.lookup()? {
            Lookup::Miss => guard.publish(&object),
            Lookup::Hit(existing) => match checkpoint::validate_object(&existing, &identity, &hash)
            {
                Ok(()) => Ok(()),
                Err(reason) => {
                    guard.quarantine(&reason)?;
                    guard.publish(&object)
                }
            },
            Lookup::Corrupt(reason) => {
                guard.quarantine(&reason)?;
                guard.publish(&object)
            }
        };
        publication?;
        self.retire_expired_checkpoint(frame)
    }

    fn load_complete_checkpoint(&self, frame: usize) -> Result<Option<(String, CheckpointObject)>> {
        let identity = self.complete_checkpoint_identity(frame)?;
        let hash = checkpoint::hash(&identity)?;
        let cache = CacheContext::new(
            &self.artifact_root,
            &self.schema_version,
            &self.engine_profile_hash,
        );
        let guard = cache.checkpoint_guard(&hash)?;
        match guard.lookup()? {
            Lookup::Miss => Ok(None),
            Lookup::Hit(object) => match checkpoint::validate_object(&object, &identity, &hash) {
                Ok(()) => Ok(Some((hash, object))),
                Err(reason) => {
                    guard.quarantine(&reason)?;
                    Ok(None)
                }
            },
            Lookup::Corrupt(reason) => {
                guard.quarantine(&reason)?;
                Ok(None)
            }
        }
    }

    fn quarantine_complete_checkpoint(&self, hash: &str, reason: &str) -> Result<()> {
        let cache = CacheContext::new(
            &self.artifact_root,
            &self.schema_version,
            &self.engine_profile_hash,
        );
        let guard = cache.checkpoint_guard(hash)?;
        if !matches!(guard.lookup()?, Lookup::Miss) {
            guard.quarantine(reason)?;
        }
        Ok(())
    }

    fn retire_expired_checkpoint(&self, frame: usize) -> Result<()> {
        let interval = self
            .complete_checkpoint_interval()
            .expect("checkpoint interval was checked");
        let retained_span = interval
            .checked_mul(MAX_COMPLETE_CHECKPOINTS)
            .ok_or_else(|| {
                EngineError::new(
                    "RESOURCE_LIMIT",
                    "session checkpoint retention is too large",
                )
            })?;
        if frame <= retained_span {
            return Ok(());
        }
        let expired_frame = frame - retained_span;
        let identity = self.complete_checkpoint_identity(expired_frame)?;
        let hash = checkpoint::hash(&identity)?;
        let cache = CacheContext::new(
            &self.artifact_root,
            &self.schema_version,
            &self.engine_profile_hash,
        );
        cache.checkpoint_guard(&hash)?.retire()?;
        Ok(())
    }

    fn restore_complete_checkpoint(&mut self, state: &[u8], frame: usize) -> Result<()> {
        let checkpoint: CompleteSessionCheckpoint =
            serde_json::from_slice(state).map_err(|_| {
                EngineError::new(
                    "INVALID_CHECKPOINT",
                    "complete session checkpoint JSON is malformed",
                )
            })?;
        let route_latency = self.route_latency_frames();
        let processing_cursor = frame.checked_add(route_latency).ok_or_else(|| {
            EngineError::new(
                "INVALID_CHECKPOINT",
                "session checkpoint frame is too large",
            )
        })?;
        let source_cursor = processing_cursor.min(self.source_processing_end_frames);
        if checkpoint.kind != "complete-dev-session"
            || checkpoint.version != "1"
            || checkpoint.checkpoint_frame != frame
            || checkpoint.source_cursor != source_cursor
            || checkpoint.processing_cursor != processing_cursor
            || checkpoint.route_latency_frames != route_latency
            || checkpoint.source_processing_end_frames != self.source_processing_end_frames
            || checkpoint.duration_frames != self.duration_frames
            || checkpoint.interval_frames
                != self.complete_checkpoint_interval().ok_or_else(|| {
                    EngineError::new(
                        "INVALID_CHECKPOINT",
                        "session checkpoint retention metadata is unavailable",
                    )
                })?
            || checkpoint.retention_checkpoints != MAX_COMPLETE_CHECKPOINTS
            || checkpoint.route.is_some() != self.route.is_some()
        {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "complete session checkpoint identity or cursor is incompatible",
            ));
        }
        match &mut self.backend {
            SourceBackend::Graph(execution) => execution.restore_complete_checkpoint(
                &serde_json::to_vec(&checkpoint.source)?,
                source_cursor,
            )?,
            SourceBackend::Playable(session) => session.restore_checkpoint(
                &serde_json::from_value(checkpoint.source).map_err(|_| {
                    EngineError::new(
                        "INVALID_CHECKPOINT",
                        "playable session checkpoint JSON is malformed",
                    )
                })?,
                source_cursor,
            )?,
            SourceBackend::Arrangement(session) => session.restore_checkpoint(
                &serde_json::from_value(checkpoint.source).map_err(|_| {
                    EngineError::new(
                        "INVALID_CHECKPOINT",
                        "arrangement session checkpoint JSON is malformed",
                    )
                })?,
                source_cursor,
            )?,
        }
        if let (Some(route), Some(route_state)) = (&mut self.route, checkpoint.route) {
            route.restore_checkpoint(&route_state, processing_cursor)?;
        }
        self.fader
            .restore_stochastic(checkpoint.stochastic_fader.as_ref())?;
        self.root_chain
            .restore_checkpoint(&checkpoint.root_chain, processing_cursor)?;
        self.master_chain
            .restore_checkpoint(&checkpoint.master_chain, processing_cursor)?;
        self.cursor = frame;
        self.source_cursor = source_cursor;
        self.processing_cursor = processing_cursor;
        self.dependency_accumulator = None;
        self.dependency_detached = false;
        self.branch_accumulators.clear();
        self.detached_branches.clear();
        Ok(())
    }

    fn seek(
        &mut self,
        target: usize,
        request_id: &str,
        cancelled: &Mutex<BTreeSet<String>>,
    ) -> Result<SeekResult> {
        if target > self.duration_frames {
            return Err(EngineError::new(
                "INVALID_TIME_RANGE",
                "session seek target is outside the project",
            ));
        }
        if self.playback_mode == PlaybackMode::Interactive {
            self.initialization = None;
            if target != self.cursor {
                let anchor = target.saturating_sub(self.sample_rate as usize / 4);
                let source_anchor = anchor.min(self.source_processing_end_frames);
                let identity = json!({
                    "kind":"interactive-take", "version":"3", "policy":INTERACTIVE_POLICY,
                    "projectHash":self.project_hash, "profileHash":self.profile_hash,
                    "sampleRate":self.sample_rate, "seed":self.seed,
                    "previousTakeId":self.take_id, "command":"seek",
                    "destinationFrame":target, "anchorFrame":anchor,
                    "group":"complete-source-route-master", "warmupFrames":target-anchor,
                    "lookaheadFrames":self.route_latency_frames(),
                });
                let take = sha256_prefixed(canonical_json(&identity)?.as_bytes());
                let visited = match &mut self.backend {
                    SourceBackend::Graph(graph) => {
                        graph.initialize(source_anchor)?;
                        0
                    }
                    SourceBackend::Playable(playable) => playable.initialize(source_anchor)?,
                    SourceBackend::Arrangement(arrangement) => {
                        arrangement.initialize(source_anchor)?
                    }
                };
                if let Some(route) = &mut self.route {
                    route.initialize(anchor)?;
                }
                self.fader.clear_transition();
                self.audition_gain.settle();
                self.source_gains.settle();
                for source in &mut self.direct_solo {
                    source.gain.settle();
                }
                self.root_chain.initialize(anchor)?;
                self.master_chain.initialize(anchor)?;
                self.cursor = anchor;
                self.source_cursor = source_anchor;
                self.processing_cursor = anchor;
                if let Some(meters) = &mut self.meters {
                    meters.reset(anchor);
                }
                let mut source_frames = 0;
                let mut effect_frames = 0;
                let mut timeline_frames = 0;
                let mut clip_frames = 0;
                let mut limiter_frames = 0;
                while self.cursor < target {
                    let end = target.min(self.cursor + self.max_advance());
                    let work = self.advance_impl(self.cursor, end, request_id, cancelled, false)?;
                    source_frames += work.source_frames;
                    effect_frames += work.effect_frames;
                    timeline_frames += work.timeline_frames;
                    clip_frames += work.clip_frames;
                    limiter_frames += work.limiter_frames;
                }
                self.take_id = Some(take);
                self.initialization = Some(json!({"anchorFrame":anchor,"destinationFrame":target,
                    "warmupFrames":target-anchor,"lookaheadFrames":self.route_latency_frames(),
                    "sourceFrames":source_frames,"effectFrames":effect_frames,"timelineFrames":timeline_frames,
                    "clipFrames":clip_frames,"limiterFrames":limiter_frames,"indexNodesVisited":visited}));
            }
            return Ok(SeekResult {
                cursor: self.cursor,
                restored_frame: None,
                checkpoint_hash: None,
                checkpoint_state_bytes: 0,
                dependency_hash: None,
                dependency_object_hashes: vec![],
            });
        }
        let Some(interval) = self.complete_checkpoint_interval() else {
            if target < self.cursor {
                *self = SourceSession::open()?;
            }
            return Ok(SeekResult {
                cursor: self.cursor,
                restored_frame: None,
                checkpoint_hash: None,
                checkpoint_state_bytes: 0,
                dependency_hash: None,
                dependency_object_hashes: vec![],
            });
        };
        let baseline = if target >= self.cursor {
            self.cursor
        } else {
            0
        };
        let mut candidate = target / interval * interval;
        let mut searched = 0_usize;
        while candidate > baseline && searched < 32 {
            if let Some((hash, object)) = self.load_complete_checkpoint(candidate)? {
                let mut replacement = SourceSession::open()?;
                let restore = replacement.restore_complete_checkpoint(&object.state, candidate);
                match restore {
                    Ok(()) => {
                        let state_bytes = object.state.len();
                        *self = replacement;
                        return Ok(SeekResult {
                            cursor: candidate,
                            restored_frame: Some(candidate),
                            checkpoint_hash: Some(hash),
                            checkpoint_state_bytes: state_bytes,
                            dependency_hash: None,
                            dependency_object_hashes: vec![],
                        });
                    }
                    Err(error) => {
                        self.quarantine_complete_checkpoint(&hash, &error.message)?;
                    }
                }
            }
            candidate = candidate.saturating_sub(interval);
            searched += 1;
        }
        if target < self.duration_frames {
            let probe_end = (target + 1).min(self.duration_frames);
            if !self.dependency_replays_master()
                && let Some((_, object_hashes)) = self.load_dependency_range(target, probe_end)?
            {
                self.cursor = target;
                self.dependency_accumulator = None;
                self.dependency_detached = true;
                return Ok(SeekResult {
                    cursor: target,
                    restored_frame: None,
                    checkpoint_hash: None,
                    checkpoint_state_bytes: 0,
                    dependency_hash: self
                        .pre_fader_dependency
                        .as_ref()
                        .map(|value| value.dependency_hash.clone()),
                    dependency_object_hashes: object_hashes,
                });
            }
            if !self.branch_dependencies.is_empty()
                && self
                    .branch_dependencies
                    .iter()
                    .map(|branch| self.load_branch_range(branch, target, probe_end))
                    .collect::<Result<Vec<_>>>()?
                    .iter()
                    .all(Option::is_some)
            {
                self.cursor = target;
                self.processing_cursor = target
                    .checked_add(self.route_latency_frames())
                    .ok_or_else(|| {
                        EngineError::new("RESOURCE_LIMIT", "branch seek extent is too large")
                    })?;
                self.dependency_accumulator = None;
                self.branch_accumulators.clear();
                self.detached_branches = self
                    .branch_dependencies
                    .iter()
                    .map(|branch| branch.node_index)
                    .collect();
                return Ok(SeekResult {
                    cursor: target,
                    restored_frame: None,
                    checkpoint_hash: None,
                    checkpoint_state_bytes: 0,
                    dependency_hash: None,
                    dependency_object_hashes: vec![],
                });
            }
        }
        if target < self.cursor || (self.dependency_detached && !self.dependency_replays_master()) {
            *self = SourceSession::open()?;
        }
        Ok(SeekResult {
            cursor: self.cursor,
            restored_frame: None,
            checkpoint_hash: None,
            checkpoint_state_bytes: 0,
            dependency_hash: None,
            dependency_object_hashes: vec![],
        })
    }

    fn source_block(&mut self, frames: usize) -> Result<(RouteSourceBlock, usize, usize)> {
        let _timing = crate::render::audit::ScopeTimer::new("source");
        if frames == 0 || self.source_cursor + frames > self.source_processing_end_frames {
            return Err(EngineError::new(
                "SESSION_DISCONTINUITY",
                "native source advance exceeds its finite timeline",
            ));
        }
        let selecting = has_selection(&self.direct_solo, self.source_cursor);
        let (mut block, timeline_work, clip_work) = match &mut self.backend {
            SourceBackend::Graph(execution) => {
                if execution.cursor() != self.source_cursor {
                    return Err(EngineError::new(
                        "SESSION_DISCONTINUITY",
                        "graph execution cursor diverged from source cursor",
                    ));
                }
                let mut block = execution.advance(frames)?;
                for gain in self.source_gains.graphs.values() {
                    gain.process(&mut block, self.source_cursor);
                }
                (
                    RouteSourceBlock {
                        sum: block,
                        playable_taps: BTreeMap::new(),
                        clip_taps: BTreeMap::new(),
                    },
                    0,
                    0,
                )
            }
            SourceBackend::Playable(session) => {
                if session.cursor() != self.source_cursor {
                    return Err(EngineError::new(
                        "SESSION_DISCONTINUITY",
                        "playable scheduler cursor diverged from source cursor",
                    ));
                }
                let sources = session.advance_sources(
                    frames,
                    Some(&self.source_gains.patterns),
                    self.meters.is_some() || selecting,
                )?;
                (
                    RouteSourceBlock {
                        sum: sources.sum,
                        playable_taps: sources.playable_taps,
                        clip_taps: sources.clip_taps,
                    },
                    frames,
                    0,
                )
            }
            SourceBackend::Arrangement(session) => {
                if session.cursor() != self.source_cursor {
                    return Err(EngineError::new(
                        "SESSION_DISCONTINUITY",
                        "arrangement scheduler cursor diverged from source cursor",
                    ));
                }
                let ArrangementSessionBlock {
                    sum,
                    playable_taps,
                    clip_taps,
                } = session.advance_with_source_gains(
                    frames,
                    &self.source_gains,
                    self.meters.is_some() || self.route.is_some() || selecting,
                )?;
                (
                    RouteSourceBlock {
                        sum,
                        playable_taps,
                        clip_taps,
                    },
                    frames,
                    session.last_clip_frames(),
                )
            }
        };
        if let Some(meters) = &mut self.meters {
            let routed = self
                .route
                .iter()
                .flat_map(RetainedAuditionRoute::audible_sources);
            for source in self.direct_solo.iter().chain(routed) {
                if let Some(tap) = source.tap(&block) {
                    meters.record(
                        source.target.kind,
                        &source.target.id,
                        tap,
                        self.source_cursor,
                        self.source_latency_frames,
                        source.gain,
                    );
                }
            }
        }
        if selecting {
            let mut selected = empty_block(self.sample_rate, frames);
            mix_sources(&mut selected, &block, &self.direct_solo, self.source_cursor)?;
            block.sum = selected;
        }
        self.source_cursor += frames;
        Ok((block, timeline_work, clip_work))
    }

    fn route_latency_frames(&self) -> usize {
        self.route
            .as_ref()
            .map(RetainedAuditionRoute::latency_frames)
            .unwrap_or(self.source_latency_frames)
            + self.root_chain.latency_frames()
            + self.master_chain.latency_frames()
    }

    fn effect_state_bytes_bound(&self) -> usize {
        self.root_chain.state_bytes_bound()
            + self.master_chain.state_bytes_bound()
            + self
                .route
                .as_ref()
                .map(RetainedAuditionRoute::state_bytes_bound)
                .unwrap_or(0)
    }

    fn normalize_range(&self, start_seconds: f64, end_seconds: f64) -> Result<(usize, usize)> {
        if !start_seconds.is_finite() || !end_seconds.is_finite() {
            return Err(EngineError::new(
                "INVALID_TIME_RANGE",
                "session range must be finite",
            ));
        }
        let start =
            crate::value::round_ties_even(start_seconds * f64::from(self.sample_rate))? as usize;
        let end =
            crate::value::round_ties_even(end_seconds * f64::from(self.sample_rate))? as usize;
        let max = self.max_advance_at(start);
        if end <= start || end > self.duration_frames || end - start > max {
            return Err(EngineError::new(
                "INVALID_TIME_RANGE",
                "session range must be non-empty, inside the project, and within the framed payload bound",
            ));
        }
        Ok((start, end))
    }

    fn advance_impl(
        &mut self,
        start: usize,
        end: usize,
        request_id: &str,
        cancelled: &Mutex<BTreeSet<String>>,
        allow_dependency_reuse: bool,
    ) -> Result<AdvanceResult> {
        if start != self.cursor {
            return Err(EngineError::new(
                "SESSION_DISCONTINUITY",
                format!(
                    "advance starts at {start}, but the session cursor is {}",
                    self.cursor
                ),
            ));
        }
        let max = self.max_advance();
        if end <= start || end > self.duration_frames || end - start > max {
            return Err(EngineError::new(
                "INVALID_TIME_RANGE",
                "session advance must be non-empty, inside the project, and within the framed payload bound",
            ));
        }
        if allow_dependency_reuse
            && let Some((mut audio, object_hashes)) = self.load_dependency_range(start, end)?
        {
            let (effect_frames, limiter_frames) = if self.dependency_replays_master() {
                let physical_start = self.dependency_physical_start(start);
                if self.processing_cursor != physical_start {
                    return Err(EngineError::new(
                        "SESSION_DISCONTINUITY",
                        "master dependency history is discontinuous",
                    ));
                }
                let physical_frames = audio.frames();
                let is_cancelled = || {
                    cancelled
                        .lock()
                        .expect("session cancellation lock poisoned")
                        .contains(request_id)
                };
                self.fader.process_prepared(
                    &mut audio,
                    physical_start,
                    self.fader_latency_frames,
                    &is_cancelled,
                )?;
                let extra_effect_frames = self.master_chain.process_prepared(
                    &mut audio,
                    physical_start,
                    &is_cancelled,
                )?;
                let skip = (start + self.route_latency_frames())
                    .saturating_sub(physical_start)
                    .min(physical_frames);
                for channel in &mut audio.data {
                    channel.drain(..skip);
                }
                self.processing_cursor = end + self.route_latency_frames();
                (
                    physical_frames * self.master_chain.effect_count() + extra_effect_frames,
                    physical_frames * self.master_chain.limiter_count(),
                )
            } else {
                self.fader
                    .process_range(&mut audio, 0, end - start, start, 0)?;
                (0, 0)
            };
            self.cursor = end;
            self.dependency_accumulator = None;
            self.dependency_detached = true;
            return Ok(AdvanceResult {
                start,
                end,
                channel_peaks: None,
                wav: {
                    let _timing = crate::render::audit::ScopeTimer::new("encoding");
                    encode_wav(&audio, "wav-f32")?
                },
                source_frames: 0,
                timeline_frames: 0,
                clip_frames: 0,
                limiter_frames,
                limiter_retained_frames: self.master_chain.limiter_retained_frames(),
                effect_frames,
                effect_retained_frames: self.master_chain.retained_frames(),
                effect_state_bytes_bound: self.effect_state_bytes_bound(),
                dependency_hash: self
                    .pre_fader_dependency
                    .as_ref()
                    .map(|value| value.dependency_hash.clone()),
                dependency_object_hashes: object_hashes,
                dependency_reused_frames: end - start,
                dependency_published_frames: 0,
                processed_from: start,
                branch_dependencies: vec![],
            });
        }
        let mut branch_reuse_ranges = BTreeMap::<usize, (DecodedAudio, Vec<String>)>::new();
        if allow_dependency_reuse && !self.dependency_detached {
            for branch in &self.branch_dependencies {
                if let Some(value) = self.load_branch_range(branch, start, end)? {
                    branch_reuse_ranges.insert(branch.node_index, value);
                }
            }
        }
        let detached_branch_miss = self
            .detached_branches
            .iter()
            .any(|node_index| !branch_reuse_ranges.contains_key(node_index));
        if self.dependency_detached || detached_branch_miss {
            let mut replacement = SourceSession::open()?;
            let mut source_frames = 0_usize;
            let mut timeline_frames = 0_usize;
            let mut clip_frames = 0_usize;
            let mut limiter_frames = 0_usize;
            let mut effect_frames = 0_usize;
            let mut dependency_published_frames = 0_usize;
            let mut branch_published_frames = BTreeMap::<String, usize>::new();
            while replacement.cursor < start {
                let chunk_start = replacement.cursor;
                let chunk_end =
                    start.min(chunk_start + max_advance_frames(replacement.sample_rate));
                let result = replacement.advance_impl(
                    chunk_start,
                    chunk_end,
                    request_id,
                    cancelled,
                    false,
                )?;
                source_frames += result.source_frames;
                timeline_frames += result.timeline_frames;
                clip_frames += result.clip_frames;
                limiter_frames += result.limiter_frames;
                effect_frames += result.effect_frames;
                dependency_published_frames += result.dependency_published_frames;
                for branch in result.branch_dependencies {
                    *branch_published_frames.entry(branch.bus_id).or_default() +=
                        branch.published_frames;
                }
            }
            let mut result = replacement.advance_impl(start, end, request_id, cancelled, false)?;
            result.source_frames += source_frames;
            result.timeline_frames += timeline_frames;
            result.clip_frames += clip_frames;
            result.limiter_frames += limiter_frames;
            result.effect_frames += effect_frames;
            result.dependency_published_frames += dependency_published_frames;
            for branch in &mut result.branch_dependencies {
                branch.published_frames += branch_published_frames
                    .get(&branch.bus_id)
                    .copied()
                    .unwrap_or(0);
            }
            result.processed_from = 0;
            *self = replacement;
            return Ok(result);
        }
        let mut audio = DecodedAudio {
            channels: 2,
            sample_rate: self.sample_rate,
            data: vec![
                Vec::with_capacity(end - start),
                Vec::with_capacity(end - start),
            ],
        };
        let mut source_frames = 0_usize;
        let mut timeline_frames = 0_usize;
        let mut clip_frames = 0_usize;
        let mut limiter_frames = 0_usize;
        let mut effect_frames = 0_usize;
        let mut dependency_published_frames = 0_usize;
        let mut branch_published_frames = BTreeMap::<usize, usize>::new();
        let all_branch_sources_reused = !self.branch_dependencies.is_empty()
            && branch_reuse_ranges.len() == self.branch_dependencies.len();
        let route_latency = self.route_latency_frames();
        let checkpoint_interval = self.complete_checkpoint_interval();
        let processing_end = end.checked_add(route_latency).ok_or_else(|| {
            EngineError::new("RESOURCE_LIMIT", "Fast audition extent is too large")
        })?;
        while self.processing_cursor < processing_end {
            if cancelled
                .lock()
                .expect("session cancellation lock poisoned")
                .contains(request_id)
            {
                return Err(EngineError::new(
                    "CANCELLED",
                    "native session advance was cancelled",
                ));
            }
            let mut frames = (processing_end - self.processing_cursor).min(BLOCK_SIZE);
            if let Some(interval) = checkpoint_interval {
                let public_cursor = self.processing_cursor.saturating_sub(route_latency);
                let next_public_checkpoint = (public_cursor / interval + 1)
                    .checked_mul(interval)
                    .ok_or_else(|| {
                    EngineError::new("RESOURCE_LIMIT", "session checkpoint frame is too large")
                })?;
                let next_processing_checkpoint = next_public_checkpoint
                    .checked_add(route_latency)
                    .ok_or_else(|| {
                        EngineError::new("RESOURCE_LIMIT", "session checkpoint frame is too large")
                    })?;
                if next_processing_checkpoint > self.processing_cursor {
                    frames = frames.min(next_processing_checkpoint - self.processing_cursor);
                }
            }
            let available_source = self
                .source_processing_end_frames
                .saturating_sub(self.source_cursor);
            let source_count = if all_branch_sources_reused {
                0
            } else {
                frames.min(available_source)
            };
            let (source_block, timeline_work, clip_work) = if source_count > 0 {
                self.source_block(source_count)?
            } else {
                (
                    RouteSourceBlock {
                        sum: empty_block(self.sample_rate, 0),
                        playable_taps: BTreeMap::new(),
                        clip_taps: BTreeMap::new(),
                    },
                    0,
                    0,
                )
            };
            source_frames += source_count;
            timeline_frames += timeline_work;
            clip_frames += clip_work;
            let block_start = self.processing_cursor;
            let mut reused_blocks = BTreeMap::new();
            for (node_index, (range, _)) in &branch_reuse_ranges {
                // Dependency blocks use compensated public coordinates. The
                // physical startup prefix is zero, exactly as for live sources.
                let mut reused = empty_block(self.sample_rate, frames);
                let first = block_start.max(start + route_latency);
                let last = (block_start + frames).min(end + route_latency);
                if first < last {
                    let from = first - route_latency - start;
                    let destination = first - block_start;
                    for channel in 0..2 {
                        reused.data[channel][destination..destination + last - first]
                            .copy_from_slice(&range.data[channel][from..from + last - first]);
                    }
                }
                reused_blocks.insert(*node_index, reused);
            }
            let capture_indices = self
                .branch_dependencies
                .iter()
                .map(|branch| branch.node_index)
                .collect::<BTreeSet<_>>();
            let (mut block, captured_branches, route_effect_frames, route_limiter_frames) =
                if let Some(route) = &mut self.route {
                    let result = route.process(
                        source_block,
                        self.sample_rate,
                        frames,
                        block_start,
                        &reused_blocks,
                        &capture_indices,
                    )?;
                    if let Some(meters) = &mut self.meters {
                        for (id, latency, output) in route.bus_outputs() {
                            meters.record(
                                MixKind::Bus,
                                id,
                                output,
                                block_start,
                                latency,
                                AuditionGain::default(),
                            );
                        }
                    }
                    (
                        result.root_pre_fader,
                        result.captured_pre_fader,
                        result.effect_frames,
                        result.limiter_frames,
                    )
                } else {
                    let mut block = source_block.sum;
                    block.data[0].resize(frames, 0.0);
                    block.data[1].resize(frames, 0.0);
                    (block, BTreeMap::new(), 0, 0)
                };
            for (node_index, captured) in captured_branches {
                let branch = self
                    .branch_dependencies
                    .iter()
                    .find(|branch| branch.node_index == node_index)
                    .cloned()
                    .expect("captured branch is planned");
                let skip = route_latency.saturating_sub(block_start).min(frames);
                if skip < frames {
                    let public_audio = DecodedAudio {
                        channels: 2,
                        sample_rate: self.sample_rate,
                        data: captured
                            .data
                            .iter()
                            .map(|channel| channel[skip..].to_vec())
                            .collect(),
                    };
                    let published = self.record_branch_audio(
                        &branch,
                        block_start + skip - route_latency,
                        &public_audio,
                    )?;
                    *branch_published_frames.entry(node_index).or_default() += published;
                }
            }
            for node_index in reused_blocks.keys() {
                self.detached_branches.insert(*node_index);
            }
            self.root_chain.process(&mut block, block_start)?;
            let pre_fader = block.clone();
            if self.dependency_replays_master() {
                dependency_published_frames +=
                    self.record_dependency_audio(block_start, &pre_fader)?;
            }
            self.fader.process_range(
                &mut block,
                0,
                frames,
                block_start,
                self.fader_latency_frames,
            )?;
            self.audition_gain.process(&mut block, block_start);
            if let Some(meters) = &mut self.meters {
                meters.record(
                    MixKind::Bus,
                    &self.root_bus_id,
                    &block,
                    block_start,
                    self.fader_latency_frames,
                    AuditionGain::default(),
                );
            }
            self.master_chain.process(&mut block, block_start)?;
            limiter_frames += route_limiter_frames
                + frames * (self.root_chain.limiter_count() + self.master_chain.limiter_count());
            effect_frames += route_effect_frames
                + frames * (self.root_chain.effect_count() + self.master_chain.effect_count());
            let processed = block;
            let block_end = block_start + frames;
            let emitted_start = start + route_latency;
            let emitted_end = end + route_latency;
            let copy_start = block_start.max(emitted_start);
            let copy_end = block_end.min(emitted_end);
            if copy_start < copy_end {
                let local_start = copy_start - block_start;
                let local_end = copy_end - block_start;
                let dependency_audio = DecodedAudio {
                    channels: 2,
                    sample_rate: self.sample_rate,
                    data: vec![
                        pre_fader.data[0][local_start..local_end].to_vec(),
                        pre_fader.data[1][local_start..local_end].to_vec(),
                    ],
                };
                if !self.dependency_replays_master() {
                    dependency_published_frames += self
                        .record_dependency_audio(copy_start - route_latency, &dependency_audio)?;
                }
                audio.data[0].extend_from_slice(&processed.data[0][local_start..local_end]);
                audio.data[1].extend_from_slice(&processed.data[1][local_start..local_end]);
            }
            self.processing_cursor = block_end;
            if checkpoint_interval.is_some_and(|interval| {
                block_end >= route_latency && (block_end - route_latency).is_multiple_of(interval)
            }) {
                self.publish_complete_checkpoint(block_end - route_latency)?;
            }
        }
        if audio.frames() != end - start {
            return Err(EngineError::new(
                "SESSION_DISCONTINUITY",
                "native route emitted a discontinuous project range",
            ));
        }
        self.cursor = end;
        Ok(AdvanceResult {
            start,
            end,
            channel_peaks: self.meters.as_mut().map(|meters| meters.finish(end)),
            wav: {
                let _timing = crate::render::audit::ScopeTimer::new("encoding");
                encode_wav(&audio, "wav-f32")?
            },
            source_frames,
            timeline_frames,
            clip_frames,
            limiter_frames,
            limiter_retained_frames: self.root_chain.limiter_retained_frames()
                + self.master_chain.limiter_retained_frames()
                + self
                    .route
                    .as_ref()
                    .map(RetainedAuditionRoute::limiter_retained_frames)
                    .unwrap_or(0),
            effect_frames,
            effect_retained_frames: self.root_chain.retained_frames()
                + self.master_chain.retained_frames()
                + self
                    .route
                    .as_ref()
                    .map(RetainedAuditionRoute::retained_frames)
                    .unwrap_or(0),
            effect_state_bytes_bound: self.effect_state_bytes_bound(),
            dependency_hash: self
                .pre_fader_dependency
                .as_ref()
                .map(|value| value.dependency_hash.clone()),
            dependency_object_hashes: vec![],
            dependency_reused_frames: 0,
            dependency_published_frames,
            processed_from: start,
            branch_dependencies: self
                .branch_dependencies
                .iter()
                .map(|branch| {
                    let reused = branch_reuse_ranges.get(&branch.node_index);
                    RoutedBranchProvenance {
                        bus_id: branch.bus_id.clone(),
                        dependency_hash: branch.dependency_hash.clone(),
                        object_hashes: reused.map(|(_, hashes)| hashes.clone()).unwrap_or_default(),
                        reused_frames: reused.map_or(0, |_| end - start),
                        published_frames: branch_published_frames
                            .get(&branch.node_index)
                            .copied()
                            .unwrap_or(0),
                    }
                })
                .collect(),
        })
    }

    fn advance(
        &mut self,
        start: usize,
        end: usize,
        request_id: &str,
        cancelled: &Mutex<BTreeSet<String>>,
    ) -> Result<AdvanceResult> {
        let _timing = crate::render::audit::ScopeTimer::new("advance");
        self.advance_impl(start, end, request_id, cancelled, true)
    }
}

fn session_state_limit(message: &str) -> EngineError {
    EngineError {
        code: "RESOURCE_LIMIT",
        message: message.into(),
        details: Some(json!({"reason": "session-state-limit"})),
    }
}

fn unsupported(message: impl Into<String>) -> EngineError {
    EngineError::new("UNSUPPORTED_DEV_SESSION", message)
}

fn read_frame(reader: &mut impl Read) -> Result<Option<Vec<u8>>> {
    let mut size = [0_u8; 4];
    let first = reader.read(&mut size)?;
    if first == 0 {
        return Ok(None);
    }
    reader.read_exact(&mut size[first..])?;
    let header_bytes = u32::from_be_bytes(size) as usize;
    if header_bytes == 0 || header_bytes > MAX_HEADER_BYTES {
        return Err(EngineError::new(
            "RESOURCE_LIMIT",
            "session header exceeds 64 KiB",
        ));
    }
    let mut header = vec![0_u8; header_bytes];
    reader.read_exact(&mut header)?;
    let mut payload_size = [0_u8; 4];
    reader.read_exact(&mut payload_size)?;
    if u32::from_be_bytes(payload_size) != 0 {
        return Err(EngineError::new(
            "INVALID_SESSION_FRAME",
            "commands cannot carry a payload",
        ));
    }
    Ok(Some(header))
}

fn write_frame(writer: &mut impl Write, header: &Value, payload: &[u8]) -> Result<()> {
    let header = serde_json::to_vec(header)?;
    if header.is_empty() || header.len() > MAX_HEADER_BYTES || payload.len() > MAX_PAYLOAD_BYTES {
        return Err(EngineError::new(
            "RESOURCE_LIMIT",
            "session response frame is too large",
        ));
    }
    writer.write_all(&(header.len() as u32).to_be_bytes())?;
    writer.write_all(&header)?;
    writer.write_all(&(payload.len() as u32).to_be_bytes())?;
    writer.write_all(payload)?;
    writer.flush()?;
    Ok(())
}

fn error_frame(request_id: &str, error: &EngineError) -> Value {
    json!({
        "ok": false,
        "protocol": PROTOCOL,
        "type": "error",
        "requestId": request_id,
        "error": { "code": error.code, "message": error.message, "details": error.details },
    })
}

fn check_protocol(protocol: &str) -> Result<()> {
    if protocol == PROTOCOL {
        Ok(())
    } else {
        Err(EngineError::new(
            "INVALID_SESSION_PROTOCOL",
            "native session protocol mismatch",
        ))
    }
}

pub fn run_stdio() -> Result<()> {
    let session = SourceSession::open()?;
    let preparation = if session.playback_mode == PlaybackMode::Interactive {
        Some(revision::Preparation::new(
            parse_args(env::args().skip(2).collect())?,
            session.assets.clone(),
        )?)
    } else {
        None
    };
    let stdout = io::stdout();
    let mut writer = stdout.lock();
    write_frame(&mut writer, &session.opened(), &[])?;
    drop(writer);

    let cancelled = Arc::new(Mutex::new(BTreeSet::<String>::new()));
    let (sender, receiver) = mpsc::sync_channel::<Command>(32);
    let worker_cancelled = Arc::clone(&cancelled);
    let worker = thread::spawn(move || -> Result<()> {
        let stdout = io::stdout();
        let mut writer = stdout.lock();
        let mut session = session;
        for command in receiver {
            match command {
                Command::RestoreMix {
                    protocol,
                    request_id,
                    project_hash,
                    generation,
                    graph_identity,
                    adjustments,
                } => {
                    let result = check_protocol(&protocol).and_then(|()| {
                        session.restore_mix(&project_hash, generation, graph_identity, adjustments)
                    });
                    let header = match result {
                        Ok(applied) => {
                            json!({"ok":true,"protocol":PROTOCOL,"type":"mix-restored","requestId":request_id,"applied":applied})
                        }
                        Err(error) => error_frame(&request_id, &error),
                    };
                    write_frame(&mut writer, &header, &[])?;
                }
                Command::ApplyMix {
                    protocol,
                    request_id,
                    project_hash,
                    expected_generation,
                    generation,
                    adjustments,
                } => {
                    let result = check_protocol(&protocol).and_then(|()| {
                        session.apply_mix(
                            &project_hash,
                            expected_generation,
                            generation,
                            adjustments,
                        )
                    });
                    let header = match result {
                        Ok(applied) => {
                            json!({"ok":true,"protocol":PROTOCOL,"type":"mix-applied","requestId":request_id,"applied":applied})
                        }
                        Err(error) => error_frame(&request_id, &error),
                    };
                    write_frame(&mut writer, &header, &[])?;
                }
                Command::PrepareRevision {
                    protocol,
                    request_id,
                    generation,
                    project_hash,
                    ir,
                    options,
                    target,
                } => {
                    let result = check_protocol(&protocol)
                        .and_then(|()| {
                            preparation.as_ref().ok_or_else(|| {
                                unsupported("candidate preparation requires Interactive playback")
                            })
                        })
                        .and_then(|owner| {
                            owner.request(revision::Request {
                                generation,
                                project_hash,
                                ir,
                                options,
                                target,
                            })
                        });
                    let header = match result {
                        Ok(()) => json!({"ok":true,"protocol":PROTOCOL,"type":"revision-queued",
                            "requestId":request_id,"generation":generation}),
                        Err(error) => error_frame(&request_id, &error),
                    };
                    write_frame(&mut writer, &header, &[])?;
                }
                Command::CandidateStatus {
                    protocol,
                    request_id,
                    generation,
                } => {
                    let result = check_protocol(&protocol)
                        .and_then(|()| {
                            preparation.as_ref().ok_or_else(|| {
                                unsupported("candidate preparation requires Interactive playback")
                            })
                        })
                        .and_then(|owner| owner.status(generation));
                    let header = match result {
                        Ok(status) => {
                            json!({"ok":true,"protocol":PROTOCOL,"type":"candidate-status",
                            "requestId":request_id,"generation":generation,"status":status})
                        }
                        Err(error) => error_frame(&request_id, &error),
                    };
                    write_frame(&mut writer, &header, &[])?;
                }
                Command::ApplyRevision {
                    protocol,
                    request_id,
                    generation,
                    application_frame,
                    preview_notes,
                } => {
                    let result = check_protocol(&protocol)
                        .and_then(|()| {
                            preparation.as_ref().ok_or_else(|| {
                                unsupported("candidate preparation requires Interactive playback")
                            })
                        })
                        .and_then(|owner| {
                            owner.apply(
                                &mut session,
                                generation,
                                application_frame,
                                preview_notes,
                                &request_id,
                                &worker_cancelled,
                            )
                        });
                    let header = match result {
                        Ok(applied) => {
                            json!({"ok":true,"protocol":PROTOCOL,"type":"revision-applied",
                            "requestId":request_id,"applied":applied})
                        }
                        Err(error) => error_frame(&request_id, &error),
                    };
                    write_frame(&mut writer, &header, &[])?;
                }
                Command::NormalizeRange {
                    protocol,
                    request_id,
                    start_seconds,
                    end_seconds,
                } => {
                    let header = match check_protocol(&protocol)
                        .and_then(|()| session.normalize_range(start_seconds, end_seconds))
                    {
                        Ok((start_frame, end_frame)) => json!({
                            "ok": true,
                            "protocol": PROTOCOL,
                            "type": "range-normalized",
                            "requestId": request_id,
                            "startFrame": start_frame,
                            "endFrame": end_frame,
                            "frames": end_frame - start_frame,
                            "sampleRate": session.sample_rate,
                            "durationFrames": session.duration_frames,
                            "cursorFrame": session.cursor,
                        }),
                        Err(error) => error_frame(&request_id, &error),
                    };
                    write_frame(&mut writer, &header, &[])?;
                }
                Command::Advance {
                    protocol,
                    request_id,
                    start_frame,
                    end_frame,
                } => {
                    if let Err(error) = check_protocol(&protocol) {
                        write_frame(&mut writer, &error_frame(&request_id, &error), &[])?;
                        continue;
                    }
                    crate::render::audit::begin_from_environment();
                    let result =
                        session.advance(start_frame, end_frame, &request_id, &worker_cancelled);
                    let execution_audit = crate::render::audit::finish().map(|work| {
                        json!({"version": crate::render::audit::VERSION, "work": work,
                            "peakRssBytes": crate::render::audit::peak_rss_bytes()})
                    });
                    match result {
                        Ok(result) => {
                            let mut header = json!({
                                "ok": true,
                                "protocol": PROTOCOL,
                                "type": "audio-ready",
                                "takeId": session.take_id,
                                "transportPolicy": (session.playback_mode == PlaybackMode::Interactive).then_some(INTERACTIVE_POLICY),
                                "requestId": request_id,
                                "startFrame": result.start,
                                "endFrame": result.end,
                                "frames": result.end - result.start,
                                "processedFromFrame": result.processed_from,
                                "processedToFrame": session.cursor,
                                "cursorFrame": session.cursor,
                                "sampleRate": session.sample_rate,
                                "channels": 2,
                                "sourceDurationFrames": session.source_duration_frames,
                                "durationFrames": session.duration_frames,
                                "encoding": "wav-f32",
                                "payloadBytes": result.wav.len(),
                                "contentHash": sha256_prefixed(&result.wav),
                                "profileHash": session.profile_hash,
                                "engineProfileHash": session.engine_profile_hash,
                                "playbackMode": session.playback_mode.as_str(),
                                "playbackProfile": session.playback_mode.profile(),
                                "work": {
                                    "sourceFrames": result.source_frames,
                                    "timelineFrames": result.timeline_frames,
                                    "clipFrames": result.clip_frames,
                                    "limiterFrames": result.limiter_frames,
                                    "limiterRetainedFrames": result.limiter_retained_frames,
                                    "effectFrames": result.effect_frames,
                                    "effectRetainedFrames": result.effect_retained_frames,
                                    "effectStateBytesBound": result.effect_state_bytes_bound,
                                    "dependencyReusedFrames": result.dependency_reused_frames,
                                    "dependencyPublishedFrames": result.dependency_published_frames,
                                    "branchReusedFrames": result.branch_dependencies.iter().map(|value| value.reused_frames).sum::<usize>(),
                                    "branchPublishedFrames": result.branch_dependencies.iter().map(|value| value.published_frames).sum::<usize>(),
                                },
                                "preFaderDependencyHash": result.dependency_hash,
                                "preFaderDependencyObjects": result.dependency_object_hashes,
                                "routedBranchDependencies": result.branch_dependencies,
                                "executionAudit": execution_audit,
                            });
                            if let Some(peaks) = result.channel_peaks {
                                header["channelPeaks"] = serde_json::to_value(peaks)?;
                            }
                            write_frame(&mut writer, &header, &result.wav)?;
                        }
                        Err(error) => {
                            write_frame(&mut writer, &error_frame(&request_id, &error), &[])?
                        }
                    }
                    worker_cancelled
                        .lock()
                        .expect("session cancellation lock poisoned")
                        .remove(&request_id);
                }
                Command::Seek {
                    protocol,
                    request_id,
                    target_frame,
                } => {
                    let header = match check_protocol(&protocol)
                        .and_then(|()| session.seek(target_frame, &request_id, &worker_cancelled))
                    {
                        Ok(result) => json!({
                            "ok": true,
                            "protocol": PROTOCOL,
                            "type": "seeked",
                            "takeId": session.take_id,
                            "transportPolicy": if session.playback_mode == PlaybackMode::Interactive {Some(INTERACTIVE_POLICY)} else {None},
                            "initialization": session.initialization,
                            "requestId": request_id,
                            "targetFrame": target_frame,
                            "cursorFrame": result.cursor,
                            "restoredFrame": result.restored_frame,
                            "checkpointHash": result.checkpoint_hash,
                            "checkpointStateBytes": result.checkpoint_state_bytes,
                            "preFaderDependencyHash": result.dependency_hash,
                            "preFaderDependencyObjects": result.dependency_object_hashes,
                        }),
                        Err(error) => error_frame(&request_id, &error),
                    };
                    write_frame(&mut writer, &header, &[])?;
                }
                Command::Cancel {
                    protocol,
                    request_id,
                    target_request_id,
                } => {
                    worker_cancelled
                        .lock()
                        .expect("session cancellation lock poisoned")
                        .remove(&target_request_id);
                    let result = check_protocol(&protocol);
                    let header = match result {
                        Ok(()) => json!({
                            "ok": true,
                            "protocol": PROTOCOL,
                            "type": "cancelled",
                            "requestId": request_id,
                            "targetRequestId": target_request_id,
                            "cursorFrame": session.cursor,
                        }),
                        Err(error) => error_frame(&request_id, &error),
                    };
                    write_frame(&mut writer, &header, &[])?;
                }
                Command::Close {
                    protocol,
                    request_id,
                } => {
                    let header = match check_protocol(&protocol) {
                        Ok(()) => {
                            json!({ "ok": true, "protocol": PROTOCOL, "type": "closed", "requestId": request_id, "cursorFrame": session.cursor })
                        }
                        Err(error) => error_frame(&request_id, &error),
                    };
                    write_frame(&mut writer, &header, &[])?;
                    break;
                }
            }
        }
        Ok(())
    });

    let stdin = io::stdin();
    let mut reader = stdin.lock();
    while let Some(header) = read_frame(&mut reader)? {
        let command: Command = serde_json::from_slice(&header)
            .map_err(|error| EngineError::new("INVALID_SESSION_FRAME", error.to_string()))?;
        if let Command::Cancel {
            target_request_id, ..
        } = &command
        {
            cancelled
                .lock()
                .expect("session cancellation lock poisoned")
                .insert(target_request_id.clone());
        }
        let closing = matches!(command, Command::Close { .. });
        sender
            .send(command)
            .map_err(|_| EngineError::new("SESSION_CLOSED", "native session worker closed"))?;
        if closing {
            break;
        }
    }
    drop(sender);
    worker
        .join()
        .map_err(|_| EngineError::new("SESSION_CRASH", "native session worker panicked"))??;
    Ok(())
}
