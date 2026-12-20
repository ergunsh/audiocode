//! Framed, dev-owned native source session shared by retained graph, playable,
//! arrangement, and routed audition backends.

use crate::artifact::cache::CacheContext;
use crate::artifact::paths::require_absolute_root;
use crate::audio::buffer::{BLOCK_SIZE, DecodedAudio};
use crate::audio::wav::encode_wav;
use crate::cli::args::{parse_args, required, required_path};
use crate::dsp::audition_gain::AuditionGain;
use crate::dsp::audition_solo::{SourceContribution, has_selection, mix_sources};
use crate::dsp::audition_source::{MixKind, MixTarget, SourceGains};
use crate::dsp::route_fader::RouteFader;
use crate::dsp::{
    audition_chain::RetainedAuditionChain,
    audition_route::{RetainedAuditionRoute, RouteSourceBlock},
    runtime::RetainedGraphExecution,
};
use crate::error::{EngineError, Result};
use crate::ir::canonical::{canonical_json, sha256_prefixed};
use crate::ir::load::load_bounded_project;
use crate::ir::plan::compile_plan;
use crate::ir::types::BusInputIr;
use crate::render::engine::{
    ArrangementSession, ArrangementSessionBlock, PlayableSession, SourceTapSelection,
    arrangement_duration_frames, graph_tail_frames, open_arrangement_execution,
    open_playable_session, playable_duration_frames, prepare_graph_execution, resolve_duration,
};
use crate::render::manifest::engine_profile;
use crate::render::request::{RenderOptions, validate_render_options};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::env;
use std::fs;
use std::io::{self, Read, Write};
use std::sync::{Arc, Mutex, mpsc};
use std::thread;

#[path = "dev_levels.rs"]
mod levels;
#[path = "dev_mix.rs"]
mod mix;
#[path = "dev_revision.rs"]
mod revision;

const PROTOCOL: &str = "native-dev-session-v21";
const INTERACTIVE_MODE: &str = "interactive";
const INTERACTIVE_PROFILE: &str = "interactive-audition-v3";
const INTERACTIVE_POLICY: &str = "interactive-reset-v3";
const DEFAULT_RESOURCE_BUDGET: usize = 256 * 1024 * 1024;
const MAX_RESOURCE_BUDGET: usize = 1024 * 1024 * 1024;
const MAX_HEADER_BYTES: usize = 64 * 1024;
const MAX_PAYLOAD_BYTES: usize = 1024 * 1024;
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
        #[serde(default)]
        responsive_canvas: bool,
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
    meters: levels::Meters,
    project_hash: String,
    parameter_compatibility_hash: Option<String>,
    fader_compatibility_hash: String,
    note_compatibility_hash: String,
    clip_compatibility_hash: Option<String>,
    profile_hash: String,
    engine_profile_hash: String,
    take_id: String,
    initialization: Option<Value>,
    sample_rate: u32,
    source_duration_frames: usize,
    source_latency_frames: usize,
    complete_state_bytes_bound: usize,
    effect_workspace_bytes_bound: usize,
    preparation_bytes_bound: usize,
    resource_budget_bytes: usize,
    private_bytes: usize,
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
    seed: i64,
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
}

impl SourceSession {
    fn open() -> Result<Self> {
        Self::open_prepared(
            parse_args(env::args().skip(2).collect())?,
            crate::audio::playback_cache::SharedPlaybackCache::default(),
            0,
            &|| Ok(()),
        )
    }

    /// Candidate preparation supplies owned immutable configuration and the
    /// active session's shared asset reservation without changing process args.
    fn open_prepared(
        options: BTreeMap<String, String>,
        assets: crate::audio::playback_cache::SharedPlaybackCache,
        active_bytes: usize,
        check_current: &dyn Fn() -> Result<()>,
    ) -> Result<Self> {
        check_current()?;
        let ir_path = required_path(&options, "--ir")?;
        let target = required(&options, "--target")?;
        let project_root = required_path(&options, "--project-root")?;
        let artifact_root = required_path(&options, "--artifact-root")?;
        let options_path = required_path(&options, "--options")?;
        if required(&options, "--playback-mode")? != INTERACTIVE_MODE {
            return Err(EngineError::new(
                "INVALID_PLAYBACK_MODE",
                "native sessions require interactive playback",
            ));
        }
        if required(&options, "--playback-profile")? != INTERACTIVE_PROFILE {
            return Err(EngineError::new(
                "INVALID_PLAYBACK_PROFILE",
                "incompatible Interactive playback profile",
            ));
        }
        let resource_budget_bytes = match options.get("--resource-budget-bytes") {
            None => DEFAULT_RESOURCE_BUDGET,
            Some(raw) => raw
                .parse::<usize>()
                .ok()
                .filter(|n| (1..=MAX_RESOURCE_BUDGET).contains(n))
                .ok_or_else(|| {
                    EngineError::new(
                        "INVALID_COMMAND",
                        "resource budget must be positive and at most 1 GiB",
                    )
                })?,
        };
        let input_budget = assets.begin_session(resource_budget_bytes, active_bytes)?;
        require_absolute_root(&project_root, "project root")?;
        require_absolute_root(&artifact_root, "artifact root")?;
        let (project, mut project_value, project_hash) =
            crate::render::manifest::with_engine_profile(|| {
                load_bounded_project(&ir_path, Some(input_budget))
            })?;
        check_current()?;
        let render_options: RenderOptions = serde_json::from_slice(&fs::read(options_path)?)?;
        validate_render_options(&render_options)?;
        if target != project.roots.master {
            return Err(unsupported("native sessions require the master target"));
        }
        if !matches!(
            project.standalone.source_kind.as_str(),
            "signal" | "buffer" | "materialization" | "playable" | "arrangement"
        ) {
            return Err(unsupported(
                "native sessions support standalone signal, buffer, materialization, playable, or arrangement sources only",
            ));
        }
        if render_options.intent != "preview"
            || render_options.quality != "preview"
            || render_options.encoding != "wav-f32"
            || render_options.tail.as_str() != Some("auto")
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
        let is_arrangement = project.standalone.source_kind == "arrangement";
        if !is_arrangement && (bus.width.as_ref().is_some() || bus.duck.as_ref().is_some()) {
            return Err(unsupported(
                "native ducking and width require arrangement audition",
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
        use crate::render::preparation::{PlanReservation, field_bytes, multiply, value_bytes};
        let mut reservation = PlanReservation::for_session(assets.clone());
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
                reservation.reserve(multiply(value_bytes(&project_value["effects"][id])?, 2)?)?;
            }
        }
        let master_effects = chain_effects(&master.chain)?;
        let profile = engine_profile()?;
        let engine_profile_hash =
            sha256_prefixed(canonical_json(&serde_json::to_value(profile)?)?.as_bytes());
        let profile_hash = sha256_prefixed(
            canonical_json(&json!({
                "kind": "dev-playback-profile",
                "version": "1",
                "engineProfileHash": engine_profile_hash,
                "playbackMode": INTERACTIVE_MODE,
                "auditionAlgorithm": INTERACTIVE_PROFILE,
            }))?
            .as_bytes(),
        );
        // These digests depend only on validated IR. Consume faders and event
        // arrays before compiling the timeline, keeping the original hash order.
        let parameter_compatibility_hash =
            revision::parameter_compatibility_hash(&mut project_value)?;
        let fader_compatibility_hash = revision::fader_compatibility_hash(&mut project_value)?;
        let note_compatibility_hash = revision::note_compatibility_hash(&mut project_value)?;
        reservation.reserve(value_bytes(&project_value)?)?;
        reservation.reserve(crate::render::preparation::source_event_bytes(&project)?)?;
        check_current()?;
        let mut cache = CacheContext::new(
            &artifact_root,
            &project.schema_version,
            &engine_profile_hash,
        );
        cache.playback = assets.clone();
        cache.decoded_assets_read_only = true;
        cache.materializations_read_only = true;
        cache.preparation = Some(reservation);
        let (
            mut backend,
            source_duration_frames,
            source_processing_end_frames,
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
                let processing_end = duration_frames.checked_add(graph_tail).ok_or_else(|| {
                    EngineError::new("RESOURCE_LIMIT", "session graph extent is too large")
                })?;
                let execution = prepare_graph_execution(
                    plan,
                    &project,
                    render_options.sample_rate,
                    seed,
                    duration_frames,
                    &mut cache,
                )?;
                (
                    SourceBackend::Graph(execution),
                    duration_frames,
                    processing_end.checked_add(source_latency).ok_or_else(|| {
                        EngineError::new("RESOURCE_LIMIT", "graph session extent is too large")
                    })?,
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
                    latency,
                )
            }
            "arrangement" => {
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
                    latency,
                )
            }
            _ => unreachable!("source kind was checked above"),
        };
        let mut reservation = cache
            .preparation
            .take()
            .expect("prepared session reservation");
        drop(cache);
        check_current()?;
        let source_state_bytes_bound = match &backend {
            SourceBackend::Graph(execution) => execution.prepared_state_bytes_bound()?,
            SourceBackend::Playable(session) => session.prepared_state_bytes_bound()?,
            SourceBackend::Arrangement(session) => session.prepared_state_bytes_bound()?,
        };
        reservation.set_state(source_state_bytes_bound)?;
        let tempo_bpm = crate::render::engine::constant_tempo_bpm(&project)?;
        let direct_arrangement = matches!(
            bus.inputs.as_slice(),
            [BusInputIr::Arrangement { arrangement }]
                if arrangement == &project.roots.arrangement
        );
        let uses_general_route = is_arrangement
            && (!direct_arrangement || bus.duck.as_ref().is_some() || bus.width.as_ref().is_some());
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
                Some(&mut reservation),
            )?)
        } else {
            None
        };
        if let Some(route) = &mut route {
            route.configure_source_solo(
                &source_targets,
                &audible_source_targets,
                Some(&mut reservation),
            )?;
        }
        let direct_solo = if route.is_none() {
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
            Some(&mut reservation),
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
            Some(&mut reservation),
        )?;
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
        // Only one command processes at a time. Queued commands contain headers only.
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
        if pending_pcm_bytes_bound > 16 * 1024 * 1024 {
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
        let upstream_latency_frames = route
            .as_ref()
            .map(RetainedAuditionRoute::latency_frames)
            .unwrap_or(source_latency_frames);
        let route_latency_frames = root_chain
            .latency_frames()
            .checked_add(master_chain.latency_frames())
            .and_then(|value| value.checked_add(upstream_latency_frames))
            .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "audition latency is too large"))?;
        let meters = levels::Meters::new(render_options.sample_rate, route_latency_frames);
        let mix_state_bytes =
            // Transitioning gains, target IDs and the peak windows for each tap.
            65536
                + (source_targets.len() + project.buses.len()) * (320 + meters.bytes_per_row())
                + direct_solo
                    .iter()
                    .map(|source| source.target.id.len() + 64)
                    .sum::<usize>()
                + source_targets
                    .iter()
                    .map(|target| target.id.len() + 128)
                    .sum::<usize>()
;
        let complete_state_bytes_bound = source_state_bytes_bound
            .checked_add(effect_state_bytes_bound)
            .and_then(|value| value.checked_add(4096 + mix_state_bytes))
            .ok_or_else(|| {
                EngineError::new("RESOURCE_LIMIT", "complete audition state is too large")
            })?;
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
        let take_id = sha256_prefixed(
            canonical_json(&json!({
                "kind": "interactive-take", "version": "3", "policy": INTERACTIVE_POLICY,
                "projectHash": project_hash, "profileHash": profile_hash,
                "sampleRate": render_options.sample_rate, "seed": render_options.seed,
                "commands": [{"type": "initialize", "destinationFrame": 0, "anchorFrame": 0}]
            }))?
            .as_bytes(),
        );
        let clip_compatibility_hash = if let SourceBackend::Arrangement(arrangement) = &mut backend
        {
            let (hash, bindings) =
                revision::clip_compatibility(&mut project_value, &mut reservation)?;
            arrangement.bind_clip_migration(&bindings, &mut reservation)?;
            Some(hash)
        } else {
            None
        };
        // The plan already reserves all chain and routed workspace. Include
        // the direct fader workers once and account for delivery separately.
        reservation.reserve(multiply(fader_control_bytes, 16)?)?;
        let state_and_output =
            crate::render::preparation::add(complete_state_bytes_bound, pending_pcm_bytes_bound)?;
        reservation.set_state(state_and_output)?;
        let preparation_bytes_bound = reservation.bytes();
        let private_bytes =
            crate::render::preparation::add(preparation_bytes_bound, state_and_output)?;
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
            meters,
            project_hash,
            parameter_compatibility_hash,
            fader_compatibility_hash,
            note_compatibility_hash,
            clip_compatibility_hash,
            profile_hash,
            engine_profile_hash,
            take_id,
            initialization: None,
            sample_rate: render_options.sample_rate,
            source_duration_frames,
            source_latency_frames,
            complete_state_bytes_bound,
            effect_workspace_bytes_bound: effect_workspace_bytes,
            preparation_bytes_bound,
            resource_budget_bytes,
            private_bytes,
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
            seed: render_options.seed,
        })
    }

    fn max_advance_at(&self, start: usize) -> usize {
        (self.sample_rate as usize * if start == 0 { 75 } else { 100 }).div_ceil(1000)
    }

    fn max_advance(&self) -> usize {
        self.max_advance_at(self.cursor)
    }

    fn opened(&self) -> Value {
        self.opened_with_active(0)
    }

    fn opened_with_active(&self, active_bytes: usize) -> Value {
        let (pcm_bytes, kernel_bytes) = self.assets.reserved_bytes();
        json!({
            "ok": true,
            "protocol": PROTOCOL,
            "type": "opened",
            "projectHash": self.project_hash,
            "mixState": self.mix_state(),
            "profileHash": self.profile_hash,
            "engineProfileHash": self.engine_profile_hash,
            "playbackMode": INTERACTIVE_MODE,
            "playbackProfile": INTERACTIVE_PROFILE,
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
            "maxAdvanceFrames": self.sample_rate as usize / 10,
            "firstAdvanceFrames": self.max_advance(),
            "takeId": self.take_id,
            "transportPolicy": INTERACTIVE_POLICY,
            "routeLatencyFrames": self.route_latency_frames(),
            "routeTailFrames": self.duration_frames - self.source_duration_frames,
            "effectStateBytesBound": self.effect_state_bytes_bound(),
            "completeStateBytesBound": self.complete_state_bytes_bound,
            "effectWorkspaceBytesBound": self.effect_workspace_bytes_bound,
            "preparationBytesBound": self.preparation_bytes_bound,
            "pendingPcmBytesBound": self.pending_pcm_bytes_bound,
            "preparedPcmBytes": pcm_bytes,
            "preparedKernelBytes": kernel_bytes,
            "resourceBudgetBytes": self.resource_budget_bytes,
            "reservedResourceBytes": active_bytes + self.private_bytes + pcm_bytes + kernel_bytes,
        })
    }

    fn seek(
        &mut self,
        target: usize,
        request_id: &str,
        cancelled: &Mutex<BTreeSet<String>>,
    ) -> Result<()> {
        self.seek_with_history(target, self.sample_rate as usize / 4, request_id, cancelled)
    }

    fn seek_with_history(
        &mut self,
        target: usize,
        history: usize,
        request_id: &str,
        cancelled: &Mutex<BTreeSet<String>>,
    ) -> Result<()> {
        if target > self.duration_frames {
            return Err(EngineError::new(
                "INVALID_TIME_RANGE",
                "session seek target is outside the project",
            ));
        }
        self.initialization = None;
        if target != self.cursor {
            let anchor = target.saturating_sub(history);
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
                SourceBackend::Arrangement(arrangement) => arrangement.initialize(source_anchor)?,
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
            self.meters.reset_for_seek(anchor, target);
            let mut source_frames = 0;
            let mut effect_frames = 0;
            let mut timeline_frames = 0;
            let mut clip_frames = 0;
            let mut limiter_frames = 0;
            while self.cursor < target {
                let end = target.min(self.cursor + self.max_advance());
                let work = self
                    .advance_impl(self.cursor, end, request_id, cancelled, false)
                    .inspect_err(|_| {
                        // A cancelled warmup can leave the cursor before the
                        // destination bin. Never advance meters from the future.
                        self.meters.reset_for_seek(self.cursor, self.cursor);
                    })?;
                source_frames += work.source_frames;
                effect_frames += work.effect_frames;
                timeline_frames += work.timeline_frames;
                clip_frames += work.clip_frames;
                limiter_frames += work.limiter_frames;
            }
            self.take_id = take;
            self.initialization = Some(json!({"anchorFrame":anchor,"destinationFrame":target,
                    "warmupFrames":target-anchor,"lookaheadFrames":self.route_latency_frames(),
                    "sourceFrames":source_frames,"effectFrames":effect_frames,"timelineFrames":timeline_frames,
                    "clipFrames":clip_frames,"limiterFrames":limiter_frames,"indexNodesVisited":visited}));
        }
        Ok(())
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
        let meter_sources = self
            .meters
            .needs_block(self.source_cursor + frames, self.source_latency_frames);
        // A direct, unselected warmup only consumes the sum. Routed taps
        // (including sidechains) and active solos must still run as usual.
        let retain_taps = meter_sources || self.route.is_some() || selecting;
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
                        sparse_patterns: true,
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
                    if retain_taps {
                        SourceTapSelection::Interactive
                    } else {
                        SourceTapSelection::None
                    },
                )?;
                (
                    RouteSourceBlock {
                        sparse_patterns: true,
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
                } = session.advance_with_source_gains(frames, &self.source_gains, retain_taps)?;
                (
                    RouteSourceBlock {
                        sparse_patterns: true,
                        sum,
                        playable_taps,
                        clip_taps,
                    },
                    frames,
                    session.last_clip_frames(),
                )
            }
        };
        if meter_sources {
            let meters = &mut self.meters;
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
        emit: bool,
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
        // Seek warmup runs the identical DSP and lookahead but never emits
        // packets. Avoid collecting, encoding and metering discarded output.
        let mut audio = emit.then(|| DecodedAudio {
            channels: 2,
            sample_rate: self.sample_rate,
            data: vec![
                Vec::with_capacity(end - start),
                Vec::with_capacity(end - start),
            ],
        });
        let mut source_frames = 0_usize;
        let mut timeline_frames = 0_usize;
        let mut clip_frames = 0_usize;
        let mut limiter_frames = 0_usize;
        let mut effect_frames = 0_usize;
        let route_latency = self.route_latency_frames();
        let processing_end = end.checked_add(route_latency).ok_or_else(|| {
            EngineError::new("RESOURCE_LIMIT", "Interactive audition extent is too large")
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
            let frames = (processing_end - self.processing_cursor).min(BLOCK_SIZE);
            let available_source = self
                .source_processing_end_frames
                .saturating_sub(self.source_cursor);
            let source_count = frames.min(available_source);
            let (source_block, timeline_work, clip_work) = if source_count > 0 {
                self.source_block(source_count)?
            } else {
                (
                    RouteSourceBlock {
                        sparse_patterns: true,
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
            let (mut block, route_effect_frames, route_limiter_frames) = if let Some(route) =
                &mut self.route
            {
                let result = route.process(source_block, self.sample_rate, frames, block_start)?;
                {
                    let meters = &mut self.meters;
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
                    result.effect_frames,
                    result.limiter_frames,
                )
            } else {
                let mut block = source_block.sum;
                block.data[0].resize(frames, 0.0);
                block.data[1].resize(frames, 0.0);
                (block, 0, 0)
            };
            self.root_chain.process(&mut block, block_start)?;
            self.fader.process_range(
                &mut block,
                0,
                frames,
                block_start,
                self.fader_latency_frames,
            )?;
            self.audition_gain.process(&mut block, block_start);
            {
                let meters = &mut self.meters;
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
            if let Some(audio) = &mut audio
                && copy_start < copy_end
            {
                let local_start = copy_start - block_start;
                let local_end = copy_end - block_start;
                audio.data[0].extend_from_slice(&processed.data[0][local_start..local_end]);
                audio.data[1].extend_from_slice(&processed.data[1][local_start..local_end]);
            }
            self.processing_cursor = block_end;
        }
        if audio
            .as_ref()
            .is_some_and(|audio| audio.frames() != end - start)
        {
            return Err(EngineError::new(
                "SESSION_DISCONTINUITY",
                "native route emitted a discontinuous project range",
            ));
        }
        self.cursor = end;
        Ok(AdvanceResult {
            start,
            end,
            channel_peaks: emit.then(|| self.meters.finish(end)),
            wav: if let Some(audio) = audio {
                let _timing = crate::render::audit::ScopeTimer::new("encoding");
                encode_wav(&audio, "wav-f32")?
            } else {
                Vec::new()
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
    let preparation = revision::Preparation::new(
        parse_args(env::args().skip(2).collect())?,
        session.assets.clone(),
    )?;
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
                    let result = check_protocol(&protocol).and_then(|()| {
                        preparation.request(revision::Request {
                            generation,
                            active_bytes: session.private_bytes,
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
                        .and_then(|()| preparation.status(generation, session.private_bytes));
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
                    responsive_canvas,
                } => {
                    let result = check_protocol(&protocol).and_then(|()| {
                        preparation.apply(
                            &mut session,
                            generation,
                            application_frame,
                            match (preview_notes, responsive_canvas) {
                                (true, true) => revision::EditMode::ResponsiveCanvas,
                                (true, false) => revision::EditMode::Canvas,
                                (false, _) => revision::EditMode::Source,
                            },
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
                                "transportPolicy": INTERACTIVE_POLICY,
                                "requestId": request_id,
                                "startFrame": result.start,
                                "endFrame": result.end,
                                "frames": result.end - result.start,
                                "processedFromFrame": result.start,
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
                                "playbackMode": INTERACTIVE_MODE,
                                "playbackProfile": INTERACTIVE_PROFILE,
                                "work": {
                                    "sourceFrames": result.source_frames,
                                    "timelineFrames": result.timeline_frames,
                                    "clipFrames": result.clip_frames,
                                    "limiterFrames": result.limiter_frames,
                                    "limiterRetainedFrames": result.limiter_retained_frames,
                                    "effectFrames": result.effect_frames,
                                    "effectRetainedFrames": result.effect_retained_frames,
                                    "effectStateBytesBound": result.effect_state_bytes_bound,
                                },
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
                        Ok(()) => json!({
                            "ok": true,
                            "protocol": PROTOCOL,
                            "type": "seeked",
                            "takeId": session.take_id,
                            "transportPolicy": INTERACTIVE_POLICY,
                            "initialization": session.initialization,
                            "requestId": request_id,
                            "targetFrame": target_frame,
                            "cursorFrame": session.cursor,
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
