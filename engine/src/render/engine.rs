//! Render orchestration: given a validated, loaded project and normalized
//! render options, compiles the execution plan, prepares DSP processors
//! (pulling in decoded sample audio via `assets` where needed), runs the
//! block executor, measures and encodes the result, and publishes the WAV
//! and manifest artifacts.

#[path = "companion.rs"]
pub(crate) mod companion;

#[path = "chase.rs"]
mod chase;

#[path = "source_batch.rs"]
mod source_batch;

#[path = "companion_timeline.rs"]
pub(crate) mod companion_timeline;

#[path = "companion_grid.rs"]
pub(crate) mod companion_grid;

#[path = "companion_waveform.rs"]
pub(crate) mod companion_waveform;

use super::manifest::{
    EngineProfile, LatencyManifest, OutputManifest, RangeManifest, RenderManifest, engine_profile,
    manifest_nodes,
};
use super::request::{RenderOptions, SecondsRange, resolve_range, resolve_target};
use super::{audit, checkpoint};
use crate::analysis::measurements::{Measurements, measure};
use crate::analysis::tap::{self, AnalysisTap, AnalysisTapReference, Capture, PlannedTap};
use crate::artifact::atomic::atomic_write;
use crate::artifact::cache::{
    CacheContext, CheckpointCacheGuard, Lookup, MaterializationObject, RenderObject,
    read_checkpoint, read_materialization, read_render,
};
use crate::artifact::filename::encode_filename;
use crate::assets::registry::{
    buffer_duration_seconds, buffer_duration_seconds_read_only, load_asset_read_only,
    prepare_buffer_reference, prepare_buffer_reference_read_only, prepare_sample_player,
};
use crate::audio::buffer::AudioBlock;
use crate::audio::buffer::{DecodedAudio, decode_planar_pcm, encode_planar_pcm, hash_pcm};
use crate::audio::wav::encode_wav;
use crate::dsp::audition_gain::AuditionGain;
use crate::dsp::audition_route::{AuthoredRoutePlan, RouteDuckDetector, RouteInputSource};
use crate::dsp::compressor;
use crate::dsp::convolve;
use crate::dsp::delay_effect;
use crate::dsp::distortion;
use crate::dsp::duck;
use crate::dsp::effect_chain::{EffectChainProcessor, EffectChainStageSpec};
use crate::dsp::eq;
use crate::dsp::factory;
use crate::dsp::limiter;
use crate::dsp::parallel_bus_chain::{
    ParallelBranchSpec, ParallelBusChainProcessor, ParallelEffectSpec,
};
use crate::dsp::processor::{EffectProcessor, MAX_CHECKPOINT_STATE_BYTES, Processor};
use crate::dsp::reverb;
use crate::dsp::route_fader::RouteFader;
use crate::dsp::runtime;
use crate::dsp::serial_bus_chain::{SerialBusChainProcessor, SerialBusStepSpec};
use crate::dsp::width;
use crate::error::{EngineError, Result};
use crate::instrument::{
    InstrumentProgram, NoteBinding, PreparedSampleEvent, SampleProgram, SampleSource,
    SampleTemplate, VoiceTemplate, compile_voice_template, stable_voice_seed,
};
use crate::ir::canonical::{canonical_json, sha256_prefixed};
use crate::ir::clock::compile_tempo_map;
use crate::ir::plan::{ExecutionPlan, compile_plan};
use crate::ir::route_control::RouteValue;
use crate::ir::types::{BusInputIr, DuckSourceIr, EffectIr, MaterializationIr, ProjectIr};
use crate::scheduler::{
    BeatTime, CanonicalEventId, ChokeGroupId, EventKind, NoteEvent, TempoMap, VoiceAllocator,
    VoiceStart, VoiceStealingPolicy, schedule_note, sort_timed_events,
};
use crate::value::{round_ties_even, string_param};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[cfg(test)]
thread_local! {
    static DSP_EXECUTIONS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
thread_local! {
    static MATERIALIZATION_EXECUTIONS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
thread_local! {
    static ARRANGEMENT_EXECUTED_FRAMES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[derive(Debug, Serialize)]
pub struct Cache {
    pub hits: Vec<String>,
    pub misses: Vec<String>,
}

#[cfg(test)]
mod cache_tests {
    use super::*;
    use crate::ir::load::load_project;
    use serde_json::json;
    use std::fs;
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicU64, Ordering as AtomicOrdering};

    static ROOT_COUNTER: AtomicU64 = AtomicU64::new(0);
    static CACHE_TEST_LOCK: Mutex<()> = Mutex::new(());

    fn file_count(path: &Path) -> usize {
        fs::read_dir(path)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .map(|path| if path.is_dir() { file_count(&path) } else { 1 })
            .sum()
    }

    #[test]
    fn effective_placements_are_available_without_preparing_materialized_audio() {
        // Ordinary SDK fixture: two four-beat sections at 120 BPM, an eight-beat
        // note in each, and a frozen two-second clip in the first section.
        // No cache, materialization loader or voice compiler is involved.
        let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/section-transition-state-project.ir.json");
        let (project, _, _) = load_project(&fixture).unwrap();
        for rate in [44_100, 48_000, 96_000] {
            let tempo = compile_tempo_map(&project).unwrap();
            let mut notes = Vec::new();
            let mut clips = Vec::new();
            let mut envelopes = Vec::new();
            visit_arrangement_timeline(&project, rate, &tempo, |placement| {
                match placement {
                    ArrangementPlacement::Playable {
                        source,
                        placement,
                        envelope,
                    } => {
                        let placed =
                            place_playable_events(&project, source, &tempo, rate, placement, None)?;
                        let timed = schedule_placed_events(&placed, &tempo, rate)?;
                        notes.push(timed.iter().map(|event| event.frame).collect::<Vec<_>>());
                        envelopes.push(envelope.unwrap());
                    }
                    ArrangementPlacement::Clip { clip, .. } => clips.push(clip),
                }
                Ok(())
            })
            .unwrap();
            let r = u64::from(rate);
            assert_eq!(notes, vec![vec![0, 4 * r], vec![2 * r, 6 * r]]);
            assert_eq!(
                envelopes[0].fade_out,
                Some((rate as usize, 2 * rate as usize))
            );
            assert_eq!(envelopes[1].cut, Some(4 * rate as usize));
            assert_eq!(clips.len(), 1);
            assert_eq!(clips[0].clip_id, "state-clip");
            assert_eq!(clips[0].start_frame, 0);
            assert_eq!(clips[0].end_frame, 2 * rate as usize);
            assert_eq!(clips[0].preparation_frames, 2 * rate as usize);
            assert_eq!(clips[0].output_envelope, Some(envelopes[0].clone()));
        }
    }

    #[test]
    fn section_checkpoint_binds_every_source_envelope_and_restores_across_its_cut() {
        let _serial = CACHE_TEST_LOCK.lock().unwrap();
        let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/section-transition-state-project.ir.json");
        let (project, _, _) = load_project(&fixture).unwrap();
        let root = std::env::temp_dir().join(format!(
            "audio-section-state-{}-{}",
            std::process::id(),
            ROOT_COUNTER.fetch_add(1, AtomicOrdering::Relaxed)
        ));
        fs::create_dir_all(&root).unwrap();
        let profile_hash = engine_profile_hash(&engine_profile().unwrap()).unwrap();
        let mut cache = CacheContext::new(&root, &project.schema_version, &profile_hash);
        for frame in [0, 48_000, 72_000, 96_000, 96_001, 140_000] {
            let mut original = open_arrangement_execution(&project, 48_000, 0, &mut cache).unwrap();
            original.advance_with_taps(frame).unwrap();
            let state = original.capture_checkpoint(frame).unwrap();
            let mut restored = open_arrangement_execution(&project, 48_000, 0, &mut cache).unwrap();
            restored.restore_checkpoint(&state, frame).unwrap();
            let expected = original.advance_with_taps(997).unwrap();
            let actual = restored.advance_with_taps(997).unwrap();
            assert_eq!(
                encode_planar_pcm(&actual.sum),
                encode_planar_pcm(&expected.sum)
            );
            for (id, audio) in &expected.playable_taps {
                assert_eq!(
                    encode_planar_pcm(&actual.playable_taps[id]),
                    encode_planar_pcm(audio)
                );
            }
            for (id, audio) in &expected.clip_taps {
                assert_eq!(
                    encode_planar_pcm(&actual.clip_taps[id]),
                    encode_planar_pcm(audio)
                );
            }
            for (path, value) in [
                ("/layers/0/outputEnvelope/fadeOut/0", json!(1)),
                ("/layers/0/outputEnvelope/cut", Value::Null),
                ("/layers/1/outputEnvelope/cut", json!(1)),
                ("/clips/0/outputEnvelope/fadeOut/1", json!(1)),
                ("/clips/0/outputEnvelope", Value::Null),
                ("/version", json!("arrangement-session-v1")),
            ] {
                let mut forged = state.clone();
                *forged
                    .pointer_mut(path)
                    .expect("generated fixture owns each envelope field") = value;
                let mut fresh =
                    open_arrangement_execution(&project, 48_000, 0, &mut cache).unwrap();
                assert_eq!(
                    fresh.restore_checkpoint(&forged, frame).unwrap_err().code,
                    "INVALID_CHECKPOINT",
                    "{path} at {frame}"
                );
            }
        }
        drop(cache);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn parallel_sources_preserve_ordered_pcm_taps_gains_chokes_and_complete_state() {
        let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/playable-parallel-sources.ir.json");
        let (project, _, _) = load_project(&fixture).unwrap();
        let mut cache = CacheContext::new(
            Path::new("."),
            &project.schema_version,
            "source-parallel-unit",
        );
        for rate in [44_100, 48_000, 96_000] {
            let mut parallel = open_playable_session(&project, rate, 19, &mut cache).unwrap();
            let mut serial = open_playable_session(&project, rate, 19, &mut cache).unwrap();
            parallel.scratch.sources.workers = 4;
            serial.scratch.sources.workers = 1;
            let mut gains = BTreeMap::new();
            gains.insert(
                "parallel-a".to_owned(),
                AuditionGain::default()
                    .prepare(-6.0, false, rate, 0, true)
                    .unwrap(),
            );
            for frames in [1, 127, 128, 511, 997, 4096, 18000, 12000] {
                audit::begin(true);
                let actual = parallel
                    .advance_sources(frames, Some(&gains), true)
                    .unwrap();
                let mut actual_work = audit::finish().unwrap();
                audit::begin(true);
                let expected = serial.advance_sources(frames, Some(&gains), true).unwrap();
                let mut expected_work = audit::finish().unwrap();
                actual_work.scope_ms.clear();
                expected_work.scope_ms.clear();
                assert_eq!(
                    serde_json::to_value(actual_work).unwrap(),
                    serde_json::to_value(expected_work).unwrap()
                );
                assert_eq!(
                    encode_planar_pcm(&actual.sum),
                    encode_planar_pcm(&expected.sum)
                );
                for (id, tap) in &actual.playable_taps {
                    assert_eq!(
                        encode_planar_pcm(tap),
                        encode_planar_pcm(&expected.playable_taps[id])
                    );
                }
                let frame = parallel.cursor;
                let checkpoint = parallel.capture_checkpoint(frame).unwrap();
                assert_eq!(checkpoint, serial.capture_checkpoint(frame).unwrap());
                let blocks = parallel.scratch.sources.parallel_blocks;
                let mut restored = open_playable_session(&project, rate, 19, &mut cache).unwrap();
                restored.scratch.sources.workers = 4;
                restored.scratch.sources.parallel_blocks = blocks;
                restored.restore_checkpoint(&checkpoint, frame).unwrap();
                parallel = restored;
            }
            assert!(parallel.scratch.sources.parallel_blocks > 0);
            assert_eq!(serial.scratch.sources.parallel_blocks, 0);
        }
    }

    #[test]
    fn choke_groups_checkpoint_idle_and_active_slots_without_weakening_linkage() {
        let fixture =
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/playable-choke.ir.json");
        let (project, _, _) = load_project(&fixture).unwrap();
        let mut cache = CacheContext::new(Path::new("."), "2.28", "sample-unit");
        for frame in [0, 1, 100, 500, 24_000, 96_000] {
            let mut original = open_playable_session(&project, 48_000, 0, &mut cache).unwrap();
            original.advance(frame).unwrap();
            let state = original.capture_checkpoint(frame).unwrap();
            let mut restored = open_playable_session(&project, 48_000, 0, &mut cache).unwrap();
            restored.restore_checkpoint(&state, frame).unwrap();
            assert_eq!(
                encode_planar_pcm(&original.advance(37).unwrap()),
                encode_planar_pcm(&restored.advance(37).unwrap()),
            );
            if frame == 1 {
                let mut forged = state.clone();
                let slot = forged["layers"]
                    .as_array_mut()
                    .unwrap()
                    .iter_mut()
                    .flat_map(|layer| layer["allocator"]["slots"].as_array_mut().unwrap())
                    .find(|slot| !slot["noteId"].is_null())
                    .unwrap();
                slot["chokeGroup"] = json!("wrong-group");
                let mut fresh = open_playable_session(&project, 48_000, 0, &mut cache).unwrap();
                assert_eq!(
                    fresh.restore_checkpoint(&forged, frame).unwrap_err().code,
                    "INVALID_CHECKPOINT"
                );
            }
        }
    }

    #[test]
    fn a_warm_render_returns_before_dsp_execution() {
        let _serial = CACHE_TEST_LOCK.lock().unwrap();
        let fixture =
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/tone-project.ir.json");
        let (project, _, project_hash) = load_project(&fixture).unwrap();
        let root = std::env::temp_dir().join(format!(
            "audio-engine-cache-unit-{}-{}",
            std::process::id(),
            ROOT_COUNTER.fetch_add(1, AtomicOrdering::Relaxed),
        ));
        fs::create_dir_all(&root).unwrap();
        let options = RenderOptions {
            range: json!("all"),
            quality: "preview".into(),
            intent: "preview".into(),
            seed: 0,
            sample_rate: 48_000,
            encoding: "wav-f32".into(),
            tail: json!("truncate"),
        };
        let before = DSP_EXECUTIONS.get();
        let first = render(
            &project,
            &project_hash,
            &options,
            "master",
            &root,
            std::time::Instant::now(),
        )
        .unwrap();
        let after_cold = DSP_EXECUTIONS.get();
        let second = render(
            &project,
            &project_hash,
            &options,
            "master",
            &root,
            std::time::Instant::now(),
        )
        .unwrap();
        let after_warm = DSP_EXECUTIONS.get();
        assert!(!first.cached);
        assert!(second.cached);
        assert_eq!(after_cold, before + 1);
        assert_eq!(after_warm, after_cold);
        assert_eq!(second.native_pcm_hash, first.native_pcm_hash);
        assert_eq!(second.encoded_file_hash, first.encoded_file_hash);
    }

    #[test]
    fn retained_arrangement_omits_unconsumed_taps_and_resumes_them_without_audio_changes() {
        let fixtures = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
        let profile = engine_profile_hash(&engine_profile().unwrap()).unwrap();
        let root = std::env::temp_dir().join(format!(
            "audio-retained-taps-{}-{}",
            std::process::id(),
            ROOT_COUNTER.fetch_add(1, AtomicOrdering::Relaxed)
        ));
        fs::create_dir_all(&root).unwrap();
        for fixture in ["arrangement-send", "arrangement-materialization-clips"] {
            let (project, _, _) =
                load_project(&fixtures.join(format!("{fixture}.ir.json"))).unwrap();
            let mut cache = CacheContext::new(&root, &project.schema_version, &profile);
            for rate in [44_100, 48_000, 96_000] {
                let mut actual = open_arrangement_execution(&project, rate, 0, &mut cache).unwrap();
                let mut reference =
                    open_arrangement_execution(&project, rate, 0, &mut cache).unwrap();
                let (patterns, clips) = actual.audible_source_ids();
                let mut gains = crate::dsp::audition_source::SourceGains::default();
                let gain = AuditionGain::default()
                    .prepare(-6.0, false, rate, 0, true)
                    .unwrap();
                if let Some(id) = patterns.iter().next() {
                    gains.patterns.insert(id.clone(), gain);
                }
                if let Some(id) = clips.iter().next() {
                    gains.clips.insert(id.clone(), gain);
                }
                for retain in [false, true, false, true] {
                    let a = actual
                        .advance_with_source_gains(rate as usize / 4, &gains, retain)
                        .unwrap();
                    let b = reference
                        .advance_with_source_gains(rate as usize / 4, &gains, true)
                        .unwrap();
                    assert_eq!(encode_planar_pcm(&a.sum), encode_planar_pcm(&b.sum));
                    if retain {
                        assert_eq!(a.playable_taps.len(), b.playable_taps.len());
                        assert_eq!(a.clip_taps.len(), b.clip_taps.len());
                        for (id, tap) in &a.playable_taps {
                            assert_eq!(
                                encode_planar_pcm(tap),
                                encode_planar_pcm(&b.playable_taps[id])
                            );
                        }
                        for (id, tap) in &a.clip_taps {
                            assert_eq!(encode_planar_pcm(tap), encode_planar_pcm(&b.clip_taps[id]));
                        }
                    } else {
                        assert!(a.playable_taps.is_empty() && a.clip_taps.is_empty());
                    }
                }
            }
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn selected_source_taps_preserve_complete_arrangement_and_detector_pcm() {
        let _serial = CACHE_TEST_LOCK.lock().unwrap();
        let fixtures = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
        let profile_hash = engine_profile_hash(&engine_profile().unwrap()).unwrap();
        let root = std::env::temp_dir().join(format!(
            "audio-selected-taps-{}-{}",
            std::process::id(),
            ROOT_COUNTER.fetch_add(1, AtomicOrdering::Relaxed),
        ));
        fs::create_dir_all(&root).unwrap();
        for fixture in [
            "section-transition-state-project",
            "arrangement-send",
            "arrangement-duck",
        ] {
            let (project, _, _) =
                load_project(&fixtures.join(format!("{fixture}.ir.json"))).unwrap();
            let mut cache = CacheContext::new(&root, &project.schema_version, &profile_hash);
            for rate in [44_100, 48_000, 96_000] {
                let frames = arrangement_duration_frames(&project, rate).unwrap();
                let selected = render_arrangement(&project, rate, frames, 0, &mut cache).unwrap();
                let mut reference =
                    open_arrangement_execution(&project, rate, 0, &mut cache).unwrap();
                let all = reference.advance_with_taps(frames).unwrap();
                assert_eq!(
                    encode_planar_pcm(&selected.sum),
                    encode_planar_pcm(&all.sum),
                    "{fixture} at {rate}"
                );
                for (id, tap) in &selected.playable_taps {
                    assert_eq!(
                        encode_planar_pcm(tap),
                        encode_planar_pcm(&all.playable_taps[id]),
                        "{fixture}: {id}"
                    );
                }
                for (id, tap) in &selected.clip_taps {
                    assert_eq!(
                        encode_planar_pcm(tap),
                        encode_planar_pcm(&all.clip_taps[id]),
                        "{fixture}: {id}"
                    );
                }
                if fixture == "section-transition-state-project" {
                    assert!(
                        selected.playable_taps.len() < all.playable_taps.len(),
                        "sum-only source buffers are omitted"
                    );
                }
            }
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn shared_route_plan_matches_recursive_oracle_at_exact_limiter_barriers() {
        let _serial = CACHE_TEST_LOCK.lock().unwrap();
        let fixture_root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
        let (limiter_template, _, _) =
            load_project(&fixture_root.join("arrangement-limiter.ir.json")).unwrap();
        let limiter_effect = limiter_template.effects["true-peak-limiter"].clone();
        let (distortion_template, _, _) =
            load_project(&fixture_root.join("arrangement-distortion.ir.json")).unwrap();
        let distortion_effect = distortion_template.effects["tube-drive"].clone();

        let mut nonlinear = limiter_template.clone();
        nonlinear
            .effects
            .insert("tube-drive".into(), distortion_effect);
        nonlinear
            .buses
            .get_mut("limiter-main")
            .unwrap()
            .chain
            .push("tube-drive".into());

        let (mut branch_consumers, _, _) =
            load_project(&fixture_root.join("arrangement-send.ir.json")).unwrap();
        branch_consumers
            .effects
            .insert("true-peak-limiter".into(), limiter_effect.clone());
        for bus_id in ["send-dry", "send-return", "send-main"] {
            branch_consumers
                .buses
                .get_mut(bus_id)
                .unwrap()
                .chain
                .push("true-peak-limiter".into());
        }

        let (mut detector_consumer, _, _) =
            load_project(&fixture_root.join("arrangement-duck.ir.json")).unwrap();
        detector_consumer
            .effects
            .insert("true-peak-limiter".into(), limiter_effect);
        detector_consumer
            .buses
            .get_mut("duck-drums-bus")
            .unwrap()
            .chain
            .push("true-peak-limiter".into());

        for (case, project) in [
            ("limiter-nonlinear", nonlinear),
            ("limiter-send-multiple", branch_consumers),
            ("limiter-detector", detector_consumer),
        ] {
            for sample_rate in [44_100, 48_000, 96_000] {
                for intent in ["preview", "analysis"] {
                    let root = std::env::temp_dir().join(format!(
                        "audio-engine-shared-route-oracle-{}-{}",
                        std::process::id(),
                        ROOT_COUNTER.fetch_add(1, AtomicOrdering::Relaxed),
                    ));
                    fs::create_dir_all(&root).unwrap();
                    let options = RenderOptions {
                        range: json!("all"),
                        quality: "preview".into(),
                        intent: intent.into(),
                        seed: 0,
                        sample_rate,
                        encoding: "wav-f32".into(),
                        tail: json!("truncate"),
                    };
                    render(
                        &project,
                        &format!("sha256:test-{case}-{sample_rate}"),
                        &options,
                        "master",
                        &root,
                        std::time::Instant::now(),
                    )
                    .unwrap();
                }
            }
        }
    }

    #[test]
    fn readonly_materializations_reuse_verified_pcm_without_publication_or_repair() {
        let _serial = CACHE_TEST_LOCK.lock().unwrap();
        let profile_hash = sha256_prefixed(
            canonical_json(&serde_json::to_value(engine_profile().unwrap()).unwrap())
                .unwrap()
                .as_bytes(),
        );
        for fixture in [
            "materialization-project.ir.json",
            "instrument-materialization-parameter-project.ir.json",
            "arrangement-materialization-clips.ir.json",
        ] {
            let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("tests/fixtures")
                .join(fixture);
            let (project, _, _) = load_project(&path).unwrap();
            let id = project.materializations.keys().next().unwrap();
            for rate in [44_100, 48_000, 96_000] {
                let root = std::env::temp_dir().join(format!(
                    "audio-engine-readonly-materialization-{}-{}",
                    std::process::id(),
                    ROOT_COUNTER.fetch_add(1, AtomicOrdering::Relaxed),
                ));
                fs::create_dir_all(&root).unwrap();
                let mut readonly = CacheContext::new(&root, &project.schema_version, &profile_hash);
                readonly.materializations_read_only = true;
                let source = SampleSource::Materialization(id.clone());
                let (cold, identity) =
                    prepare_sample_source(&project, &source, rate, 0, &mut readonly).unwrap();
                assert_eq!(
                    file_count(&root),
                    0,
                    "cold readiness must not create cache files or locks"
                );
                let executions = MATERIALIZATION_EXECUTIONS.get();
                let (retained, _) =
                    prepare_sample_source(&project, &source, rate, 0, &mut readonly).unwrap();
                assert!(Arc::ptr_eq(&cold, &retained));
                assert_eq!(MATERIALIZATION_EXECUTIONS.get(), executions);
                let mut ordinary = CacheContext::new(&root, &project.schema_version, &profile_hash);
                let expected =
                    prepare_materialization_by_id(&project, id, rate, 0, &mut ordinary).unwrap();
                assert_eq!(encode_planar_pcm(&cold), encode_planar_pcm(&expected));
                assert!(file_count(&root) > 0, "ordinary rendering still publishes");
                let mut warm = CacheContext::new(&root, &project.schema_version, &profile_hash);
                warm.materializations_read_only = true;
                let executions = MATERIALIZATION_EXECUTIONS.get();
                let hit = prepare_materialization_by_id(&project, id, rate, 0, &mut warm).unwrap();
                assert_eq!(encode_planar_pcm(&hit), encode_planar_pcm(&expected));
                assert_eq!(
                    MATERIALIZATION_EXECUTIONS.get(),
                    executions,
                    "verified hit skips child DSP"
                );
                assert!(
                    warm.report
                        .hits()
                        .contains(&format!("materialization:{identity}"))
                );
                // Damage a published dependency; read-only preparation regenerates
                // from the validated graph without repairing or quarantining it.
                fn pcm_file(path: &Path) -> Option<PathBuf> {
                    for entry in fs::read_dir(path).unwrap() {
                        let path = entry.unwrap().path();
                        if path.is_dir() {
                            if let Some(found) = pcm_file(&path) {
                                return Some(found);
                            }
                        } else if path.file_name().unwrap() == "native.pcm" {
                            return Some(path);
                        }
                    }
                    None
                }
                let pcm_path = pcm_file(&root).unwrap();
                let mut damaged = fs::read(&pcm_path).unwrap();
                damaged[0] ^= 1;
                fs::write(&pcm_path, &damaged).unwrap();
                let files = file_count(&root);
                let repaired_in_memory =
                    prepare_materialization_by_id(&project, id, rate, 0, &mut warm).unwrap();
                assert_eq!(
                    encode_planar_pcm(&repaired_in_memory),
                    encode_planar_pcm(&expected)
                );
                assert_eq!(MATERIALIZATION_EXECUTIONS.get(), executions + 1);
                assert_eq!(file_count(&root), files);
                assert_eq!(fs::read(&pcm_path).unwrap(), damaged);
                assert!(
                    warm.report
                        .misses()
                        .contains(&format!("materialization:{identity}"))
                );
                fs::remove_dir_all(&root).unwrap();
            }
        }
    }

    #[test]
    fn materialization_hits_skip_signal_and_instrument_child_dsp_and_clean_abandoned_publishers() {
        let _serial = CACHE_TEST_LOCK.lock().unwrap();
        let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/materialization-project.ir.json");
        let (project, _, project_hash) = load_project(&fixture).unwrap();
        let root = std::env::temp_dir().join(format!(
            "audio-engine-materialization-unit-{}-{}",
            std::process::id(),
            ROOT_COUNTER.fetch_add(1, AtomicOrdering::Relaxed),
        ));
        fs::create_dir_all(&root).unwrap();
        let options = RenderOptions {
            range: json!("all"),
            quality: "preview".into(),
            intent: "preview".into(),
            seed: 0,
            sample_rate: 48_000,
            encoding: "wav-f32".into(),
            tail: json!("auto"),
        };
        let before = MATERIALIZATION_EXECUTIONS.get();
        let first = render(
            &project,
            &project_hash,
            &options,
            "master",
            &root,
            std::time::Instant::now(),
        )
        .unwrap();
        let after_cold = MATERIALIZATION_EXECUTIONS.get();
        let materialization_key = first
            .cache
            .misses
            .iter()
            .find(|key| key.starts_with("materialization:"))
            .unwrap();
        let digest = materialization_key
            .strip_prefix("materialization:sha256:")
            .unwrap();
        let materializations = fs::read_dir(root.join("cache/schema-2_28"))
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path()
            .join("materializations");
        let abandoned = materializations.join(format!(".{digest}.tmp-abandoned"));
        fs::create_dir_all(&abandoned).unwrap();
        fs::write(abandoned.join("partial"), b"not published").unwrap();

        let mut distinct_options = options.clone();
        distinct_options.encoding = "wav-pcm24".into();
        let second = render(
            &project,
            &project_hash,
            &distinct_options,
            "master",
            &root,
            std::time::Instant::now(),
        )
        .unwrap();
        let after_hit = MATERIALIZATION_EXECUTIONS.get();
        assert!(!first.cached);
        assert!(
            !second.cached,
            "dependency reuse is not a target-render hit"
        );
        assert_eq!(after_cold, before + 1);
        assert_eq!(
            after_hit, after_cold,
            "the child graph must not execute on a hit"
        );
        assert!(second.cache.hits.contains(materialization_key));
        assert_eq!(second.native_pcm_hash, first.native_pcm_hash);
        assert!(!abandoned.exists());

        let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/instrument-materialization-parameter-project.ir.json");
        let (project, _, project_hash) = load_project(&fixture).unwrap();
        let instrument_root = std::env::temp_dir().join(format!(
            "audio-engine-instrument-materialization-unit-{}-{}",
            std::process::id(),
            ROOT_COUNTER.fetch_add(1, AtomicOrdering::Relaxed),
        ));
        fs::create_dir_all(&instrument_root).unwrap();
        let before_instrument = MATERIALIZATION_EXECUTIONS.get();
        let cold = render(
            &project,
            &project_hash,
            &options,
            "master",
            &instrument_root,
            std::time::Instant::now(),
        )
        .unwrap();
        let after_instrument_cold = MATERIALIZATION_EXECUTIONS.get();
        let warm = render(
            &project,
            &project_hash,
            &distinct_options,
            "master",
            &instrument_root,
            std::time::Instant::now(),
        )
        .unwrap();
        assert_eq!(after_instrument_cold, before_instrument + 1);
        assert_eq!(MATERIALIZATION_EXECUTIONS.get(), after_instrument_cold);
        assert!(
            warm.cache
                .hits
                .iter()
                .any(|key| key.starts_with("materialization:"))
        );
        assert_eq!(warm.native_pcm_hash, cold.native_pcm_hash);

        let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/arrangement-materialization-clips.ir.json");
        let (project, _, project_hash) = load_project(&fixture).unwrap();
        let timeline_root = std::env::temp_dir().join(format!(
            "audio-engine-timeline-materialization-unit-{}-{}",
            std::process::id(),
            ROOT_COUNTER.fetch_add(1, AtomicOrdering::Relaxed),
        ));
        fs::create_dir_all(&timeline_root).unwrap();
        let before_timeline = MATERIALIZATION_EXECUTIONS.get();
        let cold = render(
            &project,
            &project_hash,
            &options,
            "master",
            &timeline_root,
            std::time::Instant::now(),
        )
        .unwrap();
        let after_timeline_cold = MATERIALIZATION_EXECUTIONS.get();
        let warm = render(
            &project,
            &project_hash,
            &distinct_options,
            "master",
            &timeline_root,
            std::time::Instant::now(),
        )
        .unwrap();
        assert_eq!(after_timeline_cold, before_timeline + 1);
        assert_eq!(
            MATERIALIZATION_EXECUTIONS.get(),
            after_timeline_cold,
            "three timeline placements must publish once and verified reuse must bypass child DSP"
        );
        assert!(
            cold.cache
                .misses
                .iter()
                .any(|key| key.starts_with("materialization:"))
        );
        assert!(
            warm.cache
                .hits
                .iter()
                .any(|key| key.starts_with("materialization:"))
        );
        assert_eq!(warm.native_pcm_hash, cold.native_pcm_hash);
    }

    #[test]
    fn a_verified_delay_checkpoint_skips_exact_prefix_dsp() {
        let _serial = CACHE_TEST_LOCK.lock().unwrap();
        let _counter = runtime::EXECUTED_FRAMES_TEST_LOCK.lock().unwrap();
        let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/checkpoint-delay-project.ir.json");
        let (project, _, project_hash) = load_project(&fixture).unwrap();
        let root = std::env::temp_dir().join(format!(
            "audio-engine-checkpoint-unit-{}-{}",
            std::process::id(),
            ROOT_COUNTER.fetch_add(1, AtomicOrdering::Relaxed),
        ));
        fs::create_dir_all(&root).unwrap();
        let mut options = RenderOptions {
            range: json!({
                "kind": "time-range",
                "start": { "unit": "seconds", "value": 1.5 },
                "end": { "unit": "seconds", "value": 2.5 },
            }),
            quality: "preview".into(),
            intent: "preview".into(),
            seed: 0,
            sample_rate: 48_000,
            encoding: "wav-f32".into(),
            tail: json!("truncate"),
        };
        let before = runtime::EXECUTED_FRAMES.get();
        let cold = render(
            &project,
            &project_hash,
            &options,
            "master",
            &root,
            std::time::Instant::now(),
        )
        .unwrap();
        let after_cold = runtime::EXECUTED_FRAMES.get();
        let checkpoint_key = cold
            .cache
            .misses
            .iter()
            .find(|key| key.starts_with("checkpoint:"))
            .unwrap();
        let digest = checkpoint_key.strip_prefix("checkpoint:sha256:").unwrap();
        let states = fs::read_dir(root.join("cache/schema-2_28"))
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path()
            .join("states");
        let abandoned = states.join(format!(".{digest}.tmp-abandoned"));
        fs::create_dir_all(&abandoned).unwrap();
        fs::write(abandoned.join("partial"), b"not published").unwrap();
        options.encoding = "wav-pcm24".into();
        let warm = render(
            &project,
            &project_hash,
            &options,
            "master",
            &root,
            std::time::Instant::now(),
        )
        .unwrap();
        let after_warm = runtime::EXECUTED_FRAMES.get();
        assert!(warm.cache.hits.contains(checkpoint_key));
        assert_eq!(cold.native_pcm_hash, warm.native_pcm_hash);
        assert_eq!(after_cold - before, 120_000);
        assert_eq!(after_warm - after_cold, 72_000);
        assert!(!abandoned.exists());

        let full_root = std::env::temp_dir().join(format!(
            "audio-engine-checkpoint-full-unit-{}-{}",
            std::process::id(),
            ROOT_COUNTER.fetch_add(1, AtomicOrdering::Relaxed),
        ));
        fs::create_dir_all(&full_root).unwrap();
        options.range = json!("all");
        options.encoding = "wav-f32".into();
        let full = render(
            &project,
            &project_hash,
            &options,
            "master",
            &full_root,
            std::time::Instant::now(),
        )
        .unwrap();
        assert_eq!(
            full.cache
                .misses
                .iter()
                .filter(|key| key.starts_with("checkpoint:"))
                .count(),
            2
        );
        options.range = json!({
            "kind": "time-range",
            "start": { "unit": "seconds", "value": 1.5 },
            "end": { "unit": "seconds", "value": 2.5 },
        });
        let from_full = render(
            &project,
            &project_hash,
            &options,
            "master",
            &full_root,
            std::time::Instant::now(),
        )
        .unwrap();
        assert_eq!(
            from_full
                .cache
                .hits
                .iter()
                .filter(|key| key.starts_with("checkpoint:"))
                .count(),
            1
        );
    }

    #[test]
    fn an_authored_delay_checkpoint_skips_only_effect_prefix_recurrence() {
        let _serial = CACHE_TEST_LOCK.lock().unwrap();
        let _counter = delay_effect::EXECUTED_FRAMES_TEST_LOCK.lock().unwrap();
        let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/checkpoint-arrangement-delay-project.ir.json");
        let (project, _, project_hash) = load_project(&fixture).unwrap();
        let root = std::env::temp_dir().join(format!(
            "audio-engine-effect-checkpoint-unit-{}-{}",
            std::process::id(),
            ROOT_COUNTER.fetch_add(1, AtomicOrdering::Relaxed),
        ));
        fs::create_dir_all(&root).unwrap();
        let mut options = RenderOptions {
            range: json!("all"),
            quality: "preview".into(),
            intent: "preview".into(),
            seed: 17,
            sample_rate: 48_000,
            encoding: "wav-f32".into(),
            tail: json!("truncate"),
        };
        let full = render(
            &project,
            &project_hash,
            &options,
            "checkpoint-arrangement-master",
            &root,
            std::time::Instant::now(),
        )
        .unwrap();
        assert_eq!(
            full.cache
                .misses
                .iter()
                .filter(|key| key.starts_with("checkpoint:"))
                .count(),
            3
        );

        options.range = json!({
            "kind": "time-range",
            "start": { "unit": "seconds", "value": 2.5 },
            "end": { "unit": "seconds", "value": 3.5 },
        });
        let effect_before = delay_effect::EXECUTED_FRAMES.get();
        let timeline_before = ARRANGEMENT_EXECUTED_FRAMES.get();
        let partial = render(
            &project,
            &project_hash,
            &options,
            "checkpoint-arrangement-master",
            &root,
            std::time::Instant::now(),
        )
        .unwrap();
        let effect_after = delay_effect::EXECUTED_FRAMES.get();
        let timeline_after = ARRANGEMENT_EXECUTED_FRAMES.get();
        assert_eq!(effect_after - effect_before, 72_000);
        assert_eq!(timeline_after - timeline_before, 264_000);
        assert!(
            partial
                .cache
                .hits
                .iter()
                .any(|key| key.starts_with("checkpoint:"))
        );
        assert_eq!(partial.temporal_accuracy.processed_from.value, 2_000.0);

        let effect_before_render_hit = delay_effect::EXECUTED_FRAMES.get();
        let timeline_before_render_hit = ARRANGEMENT_EXECUTED_FRAMES.get();
        let cached = render(
            &project,
            &project_hash,
            &options,
            "checkpoint-arrangement-master",
            &root,
            std::time::Instant::now(),
        )
        .unwrap();
        assert!(cached.cached);
        assert_eq!(
            delay_effect::EXECUTED_FRAMES.get(),
            effect_before_render_hit
        );
        assert_eq!(
            ARRANGEMENT_EXECUTED_FRAMES.get() - timeline_before_render_hit,
            96_000,
            "effect identity preflight still renders the upstream timeline prefix"
        );

        let origin_root = std::env::temp_dir().join(format!(
            "audio-engine-effect-checkpoint-origin-unit-{}-{}",
            std::process::id(),
            ROOT_COUNTER.fetch_add(1, AtomicOrdering::Relaxed),
        ));
        fs::create_dir_all(&origin_root).unwrap();
        let origin = render(
            &project,
            &project_hash,
            &options,
            "checkpoint-arrangement-master",
            &origin_root,
            std::time::Instant::now(),
        )
        .unwrap();
        assert_eq!(partial.native_pcm_hash, origin.native_pcm_hash);
        assert_eq!(
            serde_json::to_value(&partial.measurements).unwrap(),
            serde_json::to_value(&origin.measurements).unwrap()
        );
    }

    #[test]
    fn an_authored_eq_checkpoint_skips_only_effect_prefix_recurrence() {
        let _serial = CACHE_TEST_LOCK.lock().unwrap();
        let _counter = eq::EXECUTED_FRAMES_TEST_LOCK.lock().unwrap();
        let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/checkpoint-arrangement-eq-project.ir.json");
        let (project, _, project_hash) = load_project(&fixture).unwrap();
        let root = std::env::temp_dir().join(format!(
            "audio-engine-eq-checkpoint-unit-{}-{}",
            std::process::id(),
            ROOT_COUNTER.fetch_add(1, AtomicOrdering::Relaxed),
        ));
        fs::create_dir_all(&root).unwrap();
        let mut options = RenderOptions {
            range: json!("all"),
            quality: "preview".into(),
            intent: "preview".into(),
            seed: 0,
            sample_rate: 48_000,
            encoding: "wav-f32".into(),
            tail: json!("truncate"),
        };
        let full = render(
            &project,
            &project_hash,
            &options,
            "checkpoint-eq-master",
            &root,
            std::time::Instant::now(),
        )
        .unwrap();
        assert_eq!(
            full.cache
                .misses
                .iter()
                .filter(|key| key.starts_with("checkpoint:"))
                .count(),
            3
        );

        options.range = json!({
            "kind": "time-range",
            "start": { "unit": "seconds", "value": 2.5 },
            "end": { "unit": "seconds", "value": 3.5 },
        });
        let effect_before = eq::EXECUTED_FRAMES.get();
        let timeline_before = ARRANGEMENT_EXECUTED_FRAMES.get();
        let partial = render(
            &project,
            &project_hash,
            &options,
            "checkpoint-eq-master",
            &root,
            std::time::Instant::now(),
        )
        .unwrap();
        assert_eq!(eq::EXECUTED_FRAMES.get() - effect_before, 72_000);
        assert_eq!(ARRANGEMENT_EXECUTED_FRAMES.get() - timeline_before, 264_000);
        assert!(
            partial
                .cache
                .hits
                .iter()
                .any(|key| key.starts_with("checkpoint:"))
        );
        assert_eq!(partial.temporal_accuracy.processed_from.value, 2_000.0);

        let origin_root = std::env::temp_dir().join(format!(
            "audio-engine-eq-checkpoint-origin-unit-{}-{}",
            std::process::id(),
            ROOT_COUNTER.fetch_add(1, AtomicOrdering::Relaxed),
        ));
        fs::create_dir_all(&origin_root).unwrap();
        let origin = render(
            &project,
            &project_hash,
            &options,
            "checkpoint-eq-master",
            &origin_root,
            std::time::Instant::now(),
        )
        .unwrap();
        assert_eq!(partial.native_pcm_hash, origin.native_pcm_hash);
        assert_eq!(
            serde_json::to_value(&partial.measurements).unwrap(),
            serde_json::to_value(&origin.measurements).unwrap()
        );
    }

    #[test]
    fn an_authored_reverb_checkpoint_skips_only_effect_prefix_recurrence() {
        let _serial = CACHE_TEST_LOCK.lock().unwrap();
        let _counter = reverb::EXECUTED_FRAMES_TEST_LOCK.lock().unwrap();
        let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/checkpoint-arrangement-reverb-project.ir.json");
        let (project, _, project_hash) = load_project(&fixture).unwrap();
        let root = std::env::temp_dir().join(format!(
            "audio-engine-reverb-checkpoint-unit-{}-{}",
            std::process::id(),
            ROOT_COUNTER.fetch_add(1, AtomicOrdering::Relaxed),
        ));
        fs::create_dir_all(&root).unwrap();
        let mut options = RenderOptions {
            range: json!("all"),
            quality: "preview".into(),
            intent: "preview".into(),
            seed: 23,
            sample_rate: 48_000,
            encoding: "wav-f32".into(),
            tail: json!("truncate"),
        };
        let full = render(
            &project,
            &project_hash,
            &options,
            "checkpoint-reverb-master",
            &root,
            std::time::Instant::now(),
        )
        .unwrap();
        assert_eq!(
            full.cache
                .misses
                .iter()
                .filter(|key| key.starts_with("checkpoint:"))
                .count(),
            3
        );

        options.range = json!({
            "kind": "time-range",
            "start": { "unit": "seconds", "value": 2.5 },
            "end": { "unit": "seconds", "value": 3.5 },
        });
        let effect_before = reverb::EXECUTED_FRAMES.get();
        let timeline_before = ARRANGEMENT_EXECUTED_FRAMES.get();
        let partial = render(
            &project,
            &project_hash,
            &options,
            "checkpoint-reverb-master",
            &root,
            std::time::Instant::now(),
        )
        .unwrap();
        assert_eq!(reverb::EXECUTED_FRAMES.get() - effect_before, 72_000);
        assert_eq!(ARRANGEMENT_EXECUTED_FRAMES.get() - timeline_before, 264_000);
        assert!(
            partial
                .cache
                .hits
                .iter()
                .any(|key| key.starts_with("checkpoint:"))
        );
        assert_eq!(partial.temporal_accuracy.processed_from.value, 2_000.0);

        let origin_root = std::env::temp_dir().join(format!(
            "audio-engine-reverb-checkpoint-origin-unit-{}-{}",
            std::process::id(),
            ROOT_COUNTER.fetch_add(1, AtomicOrdering::Relaxed),
        ));
        fs::create_dir_all(&origin_root).unwrap();
        let origin = render(
            &project,
            &project_hash,
            &options,
            "checkpoint-reverb-master",
            &origin_root,
            std::time::Instant::now(),
        )
        .unwrap();
        assert_eq!(partial.native_pcm_hash, origin.native_pcm_hash);
        assert_eq!(
            serde_json::to_value(&partial.measurements).unwrap(),
            serde_json::to_value(&origin.measurements).unwrap()
        );
    }

    #[test]
    fn an_authored_effect_chain_checkpoint_skips_every_stage_prefix_recurrence() {
        let _serial = CACHE_TEST_LOCK.lock().unwrap();
        let _delay = delay_effect::EXECUTED_FRAMES_TEST_LOCK.lock().unwrap();
        let _eq = eq::EXECUTED_FRAMES_TEST_LOCK.lock().unwrap();
        let _reverb = reverb::EXECUTED_FRAMES_TEST_LOCK.lock().unwrap();
        let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/checkpoint-arrangement-effect-chain-project.ir.json");
        let (project, _, project_hash) = load_project(&fixture).unwrap();
        let root = std::env::temp_dir().join(format!(
            "audio-engine-effect-chain-checkpoint-unit-{}-{}",
            std::process::id(),
            ROOT_COUNTER.fetch_add(1, AtomicOrdering::Relaxed),
        ));
        fs::create_dir_all(&root).unwrap();
        let mut options = RenderOptions {
            range: json!("all"),
            quality: "preview".into(),
            intent: "preview".into(),
            seed: 29,
            sample_rate: 48_000,
            encoding: "wav-f32".into(),
            tail: json!("truncate"),
        };
        let full = render(
            &project,
            &project_hash,
            &options,
            "checkpoint-chain-master",
            &root,
            std::time::Instant::now(),
        )
        .unwrap();
        assert_eq!(
            full.cache
                .misses
                .iter()
                .filter(|key| key.starts_with("checkpoint:"))
                .count(),
            3
        );

        options.range = json!({
            "kind": "time-range",
            "start": { "unit": "seconds", "value": 2.5 },
            "end": { "unit": "seconds", "value": 3.5 },
        });
        let delay_before = delay_effect::EXECUTED_FRAMES.get();
        let eq_before = eq::EXECUTED_FRAMES.get();
        let reverb_before = reverb::EXECUTED_FRAMES.get();
        let timeline_before = ARRANGEMENT_EXECUTED_FRAMES.get();
        let partial = render(
            &project,
            &project_hash,
            &options,
            "checkpoint-chain-master",
            &root,
            std::time::Instant::now(),
        )
        .unwrap();
        assert_eq!(delay_effect::EXECUTED_FRAMES.get() - delay_before, 72_000);
        assert_eq!(eq::EXECUTED_FRAMES.get() - eq_before, 72_000);
        assert_eq!(reverb::EXECUTED_FRAMES.get() - reverb_before, 72_000);
        assert_eq!(ARRANGEMENT_EXECUTED_FRAMES.get() - timeline_before, 264_000);
        assert!(
            partial
                .cache
                .hits
                .iter()
                .any(|key| key.starts_with("checkpoint:"))
        );
        assert_eq!(partial.temporal_accuracy.processed_from.value, 2_000.0);

        let origin_root = std::env::temp_dir().join(format!(
            "audio-engine-effect-chain-checkpoint-origin-unit-{}-{}",
            std::process::id(),
            ROOT_COUNTER.fetch_add(1, AtomicOrdering::Relaxed),
        ));
        fs::create_dir_all(&origin_root).unwrap();
        let origin = render(
            &project,
            &project_hash,
            &options,
            "checkpoint-chain-master",
            &origin_root,
            std::time::Instant::now(),
        )
        .unwrap();
        assert_eq!(partial.native_pcm_hash, origin.native_pcm_hash);
        assert_eq!(
            serde_json::to_value(&partial.measurements).unwrap(),
            serde_json::to_value(&origin.measurements).unwrap()
        );
    }

    #[test]
    fn a_root_bus_effect_checkpoint_is_shared_by_bus_and_master_targets() {
        let _serial = CACHE_TEST_LOCK.lock().unwrap();
        let _delay = delay_effect::EXECUTED_FRAMES_TEST_LOCK.lock().unwrap();
        let _eq = eq::EXECUTED_FRAMES_TEST_LOCK.lock().unwrap();
        let _reverb = reverb::EXECUTED_FRAMES_TEST_LOCK.lock().unwrap();
        let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/checkpoint-arrangement-bus-effects-project.ir.json");
        let (project, _, project_hash) = load_project(&fixture).unwrap();
        let root = std::env::temp_dir().join(format!(
            "audio-engine-bus-effects-checkpoint-unit-{}-{}",
            std::process::id(),
            ROOT_COUNTER.fetch_add(1, AtomicOrdering::Relaxed),
        ));
        fs::create_dir_all(&root).unwrap();
        let mut options = RenderOptions {
            range: json!("all"),
            quality: "preview".into(),
            intent: "preview".into(),
            seed: 37,
            sample_rate: 48_000,
            encoding: "wav-f32".into(),
            tail: json!("truncate"),
        };
        let full = render(
            &project,
            &project_hash,
            &options,
            "checkpoint-bus-effects-master",
            &root,
            std::time::Instant::now(),
        )
        .unwrap();
        assert_eq!(
            full.cache
                .misses
                .iter()
                .filter(|key| key.starts_with("checkpoint:"))
                .count(),
            3
        );

        options.range = json!({
            "kind": "time-range",
            "start": { "unit": "seconds", "value": 2.5 },
            "end": { "unit": "seconds", "value": 3.5 },
        });
        let delay_before = delay_effect::EXECUTED_FRAMES.get();
        let eq_before = eq::EXECUTED_FRAMES.get();
        let reverb_before = reverb::EXECUTED_FRAMES.get();
        let timeline_before = ARRANGEMENT_EXECUTED_FRAMES.get();
        let bus_partial = render(
            &project,
            &project_hash,
            &options,
            "checkpoint-bus-effects-main",
            &root,
            std::time::Instant::now(),
        )
        .unwrap();
        let checkpoint_key = bus_partial
            .cache
            .hits
            .iter()
            .find(|key| key.starts_with("checkpoint:"))
            .unwrap();
        assert_eq!(delay_effect::EXECUTED_FRAMES.get() - delay_before, 72_000);
        assert_eq!(eq::EXECUTED_FRAMES.get() - eq_before, 72_000);
        assert_eq!(reverb::EXECUTED_FRAMES.get() - reverb_before, 72_000);
        assert_eq!(ARRANGEMENT_EXECUTED_FRAMES.get() - timeline_before, 264_000);
        assert_eq!(bus_partial.temporal_accuracy.processed_from.value, 2_000.0);

        let master_partial = render(
            &project,
            &project_hash,
            &options,
            "checkpoint-bus-effects-master",
            &root,
            std::time::Instant::now(),
        )
        .unwrap();
        assert!(master_partial.cache.hits.contains(checkpoint_key));
        assert_eq!(master_partial.native_pcm_hash, bus_partial.native_pcm_hash);

        let origin_root = std::env::temp_dir().join(format!(
            "audio-engine-bus-effects-checkpoint-origin-unit-{}-{}",
            std::process::id(),
            ROOT_COUNTER.fetch_add(1, AtomicOrdering::Relaxed),
        ));
        fs::create_dir_all(&origin_root).unwrap();
        let origin = render(
            &project,
            &project_hash,
            &options,
            "checkpoint-bus-effects-main",
            &origin_root,
            std::time::Instant::now(),
        )
        .unwrap();
        assert_eq!(bus_partial.native_pcm_hash, origin.native_pcm_hash);
        assert_eq!(
            serde_json::to_value(&bus_partial.measurements).unwrap(),
            serde_json::to_value(&origin.measurements).unwrap()
        );
    }

    #[test]
    fn a_serial_bus_checkpoint_preserves_effects_across_the_intermediate_fader() {
        let _serial = CACHE_TEST_LOCK.lock().unwrap();
        let _delay = delay_effect::EXECUTED_FRAMES_TEST_LOCK.lock().unwrap();
        let _reverb = reverb::EXECUTED_FRAMES_TEST_LOCK.lock().unwrap();
        let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/checkpoint-arrangement-nested-bus-effects-project.ir.json");
        let (project, _, project_hash) = load_project(&fixture).unwrap();
        let root = std::env::temp_dir().join(format!(
            "audio-engine-nested-bus-checkpoint-unit-{}-{}",
            std::process::id(),
            ROOT_COUNTER.fetch_add(1, AtomicOrdering::Relaxed),
        ));
        fs::create_dir_all(&root).unwrap();
        let mut options = RenderOptions {
            range: json!("all"),
            quality: "preview".into(),
            intent: "preview".into(),
            seed: 43,
            sample_rate: 48_000,
            encoding: "wav-f32".into(),
            tail: json!("truncate"),
        };
        let full = render(
            &project,
            &project_hash,
            &options,
            "checkpoint-nested-bus-master",
            &root,
            std::time::Instant::now(),
        )
        .unwrap();
        assert_eq!(
            full.cache
                .misses
                .iter()
                .filter(|key| key.starts_with("checkpoint:"))
                .count(),
            3
        );

        options.range = json!({
            "kind": "time-range",
            "start": { "unit": "seconds", "value": 2.5 },
            "end": { "unit": "seconds", "value": 3.5 },
        });
        let delay_before = delay_effect::EXECUTED_FRAMES.get();
        let reverb_before = reverb::EXECUTED_FRAMES.get();
        let root_partial = render(
            &project,
            &project_hash,
            &options,
            "checkpoint-nested-bus-root",
            &root,
            std::time::Instant::now(),
        )
        .unwrap();
        let checkpoint_key = root_partial
            .cache
            .hits
            .iter()
            .find(|key| key.starts_with("checkpoint:"))
            .unwrap();
        assert_eq!(delay_effect::EXECUTED_FRAMES.get() - delay_before, 72_000);
        assert_eq!(reverb::EXECUTED_FRAMES.get() - reverb_before, 72_000);
        assert_eq!(root_partial.temporal_accuracy.processed_from.value, 2_000.0);

        let master_partial = render(
            &project,
            &project_hash,
            &options,
            "checkpoint-nested-bus-master",
            &root,
            std::time::Instant::now(),
        )
        .unwrap();
        assert!(master_partial.cache.hits.contains(checkpoint_key));
        assert_eq!(master_partial.native_pcm_hash, root_partial.native_pcm_hash);

        let origin_root = std::env::temp_dir().join(format!(
            "audio-engine-nested-bus-checkpoint-origin-unit-{}-{}",
            std::process::id(),
            ROOT_COUNTER.fetch_add(1, AtomicOrdering::Relaxed),
        ));
        fs::create_dir_all(&origin_root).unwrap();
        let origin = render(
            &project,
            &project_hash,
            &options,
            "checkpoint-nested-bus-root",
            &origin_root,
            std::time::Instant::now(),
        )
        .unwrap();
        assert_eq!(root_partial.native_pcm_hash, origin.native_pcm_hash);
        assert_eq!(
            serde_json::to_value(&root_partial.measurements).unwrap(),
            serde_json::to_value(&origin.measurements).unwrap()
        );

        options.range = json!("all");
        render(
            &project,
            &project_hash,
            &options,
            "checkpoint-nested-bus-child",
            &root,
            std::time::Instant::now(),
        )
        .unwrap();
        options.range = json!({
            "kind": "time-range",
            "start": { "unit": "seconds", "value": 2.5 },
            "end": { "unit": "seconds", "value": 3.5 },
        });
        let child_partial = render(
            &project,
            &project_hash,
            &options,
            "checkpoint-nested-bus-child",
            &root,
            std::time::Instant::now(),
        )
        .unwrap();
        assert!(
            child_partial
                .cache
                .hits
                .iter()
                .any(|key| key.starts_with("checkpoint:"))
        );
        assert_eq!(
            child_partial.temporal_accuracy.processed_from.value,
            2_000.0
        );
        assert_ne!(child_partial.native_pcm_hash, root_partial.native_pcm_hash);
    }

    #[test]
    fn a_parallel_bus_checkpoint_restores_each_branch_before_exact_summation() {
        let _serial = CACHE_TEST_LOCK.lock().unwrap();
        let _delay = delay_effect::EXECUTED_FRAMES_TEST_LOCK.lock().unwrap();
        let _reverb = reverb::EXECUTED_FRAMES_TEST_LOCK.lock().unwrap();
        let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/checkpoint-arrangement-parallel-bus-effects-project.ir.json");
        let (project, _, project_hash) = load_project(&fixture).unwrap();
        let root = std::env::temp_dir().join(format!(
            "audio-engine-parallel-bus-checkpoint-unit-{}-{}",
            std::process::id(),
            ROOT_COUNTER.fetch_add(1, AtomicOrdering::Relaxed),
        ));
        fs::create_dir_all(&root).unwrap();
        let mut options = RenderOptions {
            range: json!("all"),
            quality: "preview".into(),
            intent: "preview".into(),
            seed: 53,
            sample_rate: 48_000,
            encoding: "wav-f32".into(),
            tail: json!("truncate"),
        };
        let full = render(
            &project,
            &project_hash,
            &options,
            "checkpoint-parallel-master",
            &root,
            std::time::Instant::now(),
        )
        .unwrap();
        assert_eq!(
            full.cache
                .misses
                .iter()
                .filter(|key| key.starts_with("checkpoint:"))
                .count(),
            3
        );

        options.range = json!({
            "kind": "time-range",
            "start": { "unit": "seconds", "value": 2.5 },
            "end": { "unit": "seconds", "value": 3.5 },
        });
        let delay_before = delay_effect::EXECUTED_FRAMES.get();
        let reverb_before = reverb::EXECUTED_FRAMES.get();
        let root_partial = render(
            &project,
            &project_hash,
            &options,
            "checkpoint-parallel-root",
            &root,
            std::time::Instant::now(),
        )
        .unwrap();
        let checkpoint_key = root_partial
            .cache
            .hits
            .iter()
            .find(|key| key.starts_with("checkpoint:"))
            .unwrap();
        assert_eq!(delay_effect::EXECUTED_FRAMES.get() - delay_before, 72_000);
        assert_eq!(reverb::EXECUTED_FRAMES.get() - reverb_before, 72_000);
        assert_eq!(root_partial.temporal_accuracy.processed_from.value, 2_000.0);

        let master_partial = render(
            &project,
            &project_hash,
            &options,
            "checkpoint-parallel-master",
            &root,
            std::time::Instant::now(),
        )
        .unwrap();
        assert!(master_partial.cache.hits.contains(checkpoint_key));
        assert_eq!(master_partial.native_pcm_hash, root_partial.native_pcm_hash);

        let origin_root = std::env::temp_dir().join(format!(
            "audio-engine-parallel-bus-checkpoint-origin-unit-{}-{}",
            std::process::id(),
            ROOT_COUNTER.fetch_add(1, AtomicOrdering::Relaxed),
        ));
        fs::create_dir_all(&origin_root).unwrap();
        let origin = render(
            &project,
            &project_hash,
            &options,
            "checkpoint-parallel-root",
            &origin_root,
            std::time::Instant::now(),
        )
        .unwrap();
        assert_eq!(root_partial.native_pcm_hash, origin.native_pcm_hash);
        assert_eq!(
            serde_json::to_value(&root_partial.measurements).unwrap(),
            serde_json::to_value(&origin.measurements).unwrap()
        );

        options.range = json!("all");
        render(
            &project,
            &project_hash,
            &options,
            "checkpoint-parallel-low-bus",
            &root,
            std::time::Instant::now(),
        )
        .unwrap();
        options.range = json!({
            "kind": "time-range",
            "start": { "unit": "seconds", "value": 2.5 },
            "end": { "unit": "seconds", "value": 3.5 },
        });
        let branch_partial = render(
            &project,
            &project_hash,
            &options,
            "checkpoint-parallel-low-bus",
            &root,
            std::time::Instant::now(),
        )
        .unwrap();
        assert!(
            branch_partial
                .cache
                .hits
                .iter()
                .any(|key| key.starts_with("checkpoint:"))
        );
        assert_ne!(branch_partial.native_pcm_hash, root_partial.native_pcm_hash);
    }

    #[test]
    fn a_send_return_checkpoint_restores_wet_state_after_the_exact_tap() {
        let _serial = CACHE_TEST_LOCK.lock().unwrap();
        let _delay = delay_effect::EXECUTED_FRAMES_TEST_LOCK.lock().unwrap();
        let _reverb = reverb::EXECUTED_FRAMES_TEST_LOCK.lock().unwrap();
        let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/checkpoint-arrangement-send-effects-project.ir.json");
        let (project, _, project_hash) = load_project(&fixture).unwrap();
        let root = std::env::temp_dir().join(format!(
            "audio-engine-send-checkpoint-unit-{}-{}",
            std::process::id(),
            ROOT_COUNTER.fetch_add(1, AtomicOrdering::Relaxed),
        ));
        fs::create_dir_all(&root).unwrap();
        let mut options = RenderOptions {
            range: json!("all"),
            quality: "preview".into(),
            intent: "preview".into(),
            seed: 61,
            sample_rate: 48_000,
            encoding: "wav-f32".into(),
            tail: json!("truncate"),
        };
        let full = render(
            &project,
            &project_hash,
            &options,
            "checkpoint-send-master",
            &root,
            std::time::Instant::now(),
        )
        .unwrap();
        assert_eq!(
            full.cache
                .misses
                .iter()
                .filter(|key| key.starts_with("checkpoint:"))
                .count(),
            3
        );

        options.range = json!({
            "kind": "time-range",
            "start": { "unit": "seconds", "value": 2.5 },
            "end": { "unit": "seconds", "value": 3.5 },
        });
        let delay_before = delay_effect::EXECUTED_FRAMES.get();
        let reverb_before = reverb::EXECUTED_FRAMES.get();
        let root_partial = render(
            &project,
            &project_hash,
            &options,
            "checkpoint-send-root",
            &root,
            std::time::Instant::now(),
        )
        .unwrap();
        let checkpoint_key = root_partial
            .cache
            .hits
            .iter()
            .find(|key| key.starts_with("checkpoint:"))
            .unwrap();
        assert_eq!(delay_effect::EXECUTED_FRAMES.get() - delay_before, 72_000);
        assert_eq!(reverb::EXECUTED_FRAMES.get() - reverb_before, 72_000);
        assert_eq!(root_partial.temporal_accuracy.processed_from.value, 2_000.0);
        let master_partial = render(
            &project,
            &project_hash,
            &options,
            "checkpoint-send-master",
            &root,
            std::time::Instant::now(),
        )
        .unwrap();
        assert!(master_partial.cache.hits.contains(checkpoint_key));
        assert_eq!(master_partial.native_pcm_hash, root_partial.native_pcm_hash);

        let origin_root = std::env::temp_dir().join(format!(
            "audio-engine-send-checkpoint-origin-unit-{}-{}",
            std::process::id(),
            ROOT_COUNTER.fetch_add(1, AtomicOrdering::Relaxed),
        ));
        fs::create_dir_all(&origin_root).unwrap();
        let origin = render(
            &project,
            &project_hash,
            &options,
            "checkpoint-send-root",
            &origin_root,
            std::time::Instant::now(),
        )
        .unwrap();
        assert_eq!(root_partial.native_pcm_hash, origin.native_pcm_hash);

        options.range = json!("all");
        render(
            &project,
            &project_hash,
            &options,
            "checkpoint-send-return",
            &root,
            std::time::Instant::now(),
        )
        .unwrap();
        options.range = json!({
            "kind": "time-range",
            "start": { "unit": "seconds", "value": 2.5 },
            "end": { "unit": "seconds", "value": 3.5 },
        });
        let wet_partial = render(
            &project,
            &project_hash,
            &options,
            "checkpoint-send-return",
            &root,
            std::time::Instant::now(),
        )
        .unwrap();
        assert!(
            wet_partial
                .cache
                .hits
                .iter()
                .any(|key| key.starts_with("checkpoint:"))
        );
        assert_ne!(wet_partial.native_pcm_hash, root_partial.native_pcm_hash);
    }

    #[test]
    fn a_root_width_checkpoint_restores_only_the_causal_suffix() {
        let _serial = CACHE_TEST_LOCK.lock().unwrap();
        let _width = width::EXECUTED_FRAMES_TEST_LOCK.lock().unwrap();
        let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/checkpoint-arrangement-width-project.ir.json");
        let (project, _, project_hash) = load_project(&fixture).unwrap();
        let root = std::env::temp_dir().join(format!(
            "audio-engine-width-checkpoint-unit-{}-{}",
            std::process::id(),
            ROOT_COUNTER.fetch_add(1, AtomicOrdering::Relaxed),
        ));
        fs::create_dir_all(&root).unwrap();
        let mut options = RenderOptions {
            range: json!("all"),
            quality: "preview".into(),
            intent: "preview".into(),
            seed: 67,
            sample_rate: 48_000,
            encoding: "wav-f32".into(),
            tail: json!("truncate"),
        };
        let full = render(
            &project,
            &project_hash,
            &options,
            "checkpoint-width-master",
            &root,
            std::time::Instant::now(),
        )
        .unwrap();
        assert_eq!(
            full.cache
                .misses
                .iter()
                .filter(|key| key.starts_with("checkpoint:"))
                .count(),
            3
        );

        options.range = json!({
            "kind": "time-range",
            "start": { "unit": "seconds", "value": 2.5 },
            "end": { "unit": "seconds", "value": 3.5 },
        });
        let width_before = width::EXECUTED_FRAMES.get();
        let partial = render(
            &project,
            &project_hash,
            &options,
            "checkpoint-width-root",
            &root,
            std::time::Instant::now(),
        )
        .unwrap();
        assert_eq!(width::EXECUTED_FRAMES.get() - width_before, 72_000);
        assert_eq!(partial.temporal_accuracy.processed_from.value, 2_000.0);
        let checkpoint_key = partial
            .cache
            .hits
            .iter()
            .find(|key| key.starts_with("checkpoint:"))
            .unwrap();
        let master = render(
            &project,
            &project_hash,
            &options,
            "checkpoint-width-master",
            &root,
            std::time::Instant::now(),
        )
        .unwrap();
        assert!(master.cache.hits.contains(checkpoint_key));
        assert_eq!(master.native_pcm_hash, partial.native_pcm_hash);

        let origin_root = std::env::temp_dir().join(format!(
            "audio-engine-width-checkpoint-origin-unit-{}-{}",
            std::process::id(),
            ROOT_COUNTER.fetch_add(1, AtomicOrdering::Relaxed),
        ));
        fs::create_dir_all(&origin_root).unwrap();
        let origin = render(
            &project,
            &project_hash,
            &options,
            "checkpoint-width-root",
            &origin_root,
            std::time::Instant::now(),
        )
        .unwrap();
        assert_eq!(partial.native_pcm_hash, origin.native_pcm_hash);
    }

    #[test]
    fn estimate_is_read_only_and_becomes_zero_audio_on_a_verified_render_hit() {
        let _serial = CACHE_TEST_LOCK.lock().unwrap();
        let fixture =
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/tone-project.ir.json");
        let (project, _, project_hash) = load_project(&fixture).unwrap();
        let root = std::env::temp_dir().join(format!(
            "audio-engine-estimate-unit-{}-{}",
            std::process::id(),
            ROOT_COUNTER.fetch_add(1, AtomicOrdering::Relaxed),
        ));
        fs::create_dir_all(&root).unwrap();
        let options = RenderOptions {
            range: json!("all"),
            quality: "preview".into(),
            intent: "preview".into(),
            seed: 0,
            sample_rate: 48_000,
            encoding: "wav-f32".into(),
            tail: json!("truncate"),
        };
        let before = DSP_EXECUTIONS.get();
        let cold = estimate(&project, &project_hash, &options, "master", &root).unwrap();
        assert_eq!(cold.cache_hits, 0);
        assert_eq!(cold.cache_misses, 1);
        assert_eq!(cold.audio_seconds_to_process, 0.5);
        assert!(cold.estimated_wall_clock_ms > 0.0);
        assert_eq!(DSP_EXECUTIONS.get(), before);
        assert_eq!(fs::read_dir(&root).unwrap().count(), 0);

        let rendered = render(
            &project,
            &project_hash,
            &options,
            "master",
            &root,
            std::time::Instant::now(),
        )
        .unwrap();
        let before_warm = DSP_EXECUTIONS.get();
        let files_before = file_count(&root);
        let warm = estimate(&project, &project_hash, &options, "master", &root).unwrap();
        assert_eq!(warm.cache_hits, 1);
        assert_eq!(warm.cache_misses, 0);
        assert_eq!(warm.audio_seconds_to_process, 0.0);
        assert!(warm.estimated_wall_clock_ms < cold.estimated_wall_clock_ms);
        assert_eq!(DSP_EXECUTIONS.get(), before_warm);
        assert_eq!(file_count(&root), files_before);

        let render_object = root
            .join("cache")
            .join(format!(
                "schema-{}",
                project.schema_version.replace('.', "_")
            ))
            .read_dir()
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path()
            .join("renders")
            .join(rendered.render_hash.strip_prefix("sha256:").unwrap());
        fs::write(render_object.join("native.pcm"), b"corrupt but retained").unwrap();
        let corrupt_files = file_count(&root);
        let corrupt = estimate(&project, &project_hash, &options, "master", &root).unwrap();
        assert_eq!(corrupt.cache_hits, 0);
        assert_eq!(corrupt.cache_misses, 1);
        assert_eq!(corrupt.audio_seconds_to_process, 0.5);
        assert_eq!(file_count(&root), corrupt_files);
        assert!(render_object.exists());
    }

    #[test]
    fn estimate_uses_the_existing_standalone_checkpoint_path_without_expanding_eligibility() {
        let _serial = CACHE_TEST_LOCK.lock().unwrap();
        let fixture = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/checkpoint-delay-project.ir.json");
        let (project, _, project_hash) = load_project(&fixture).unwrap();
        let root = std::env::temp_dir().join(format!(
            "audio-engine-estimate-checkpoint-unit-{}-{}",
            std::process::id(),
            ROOT_COUNTER.fetch_add(1, AtomicOrdering::Relaxed),
        ));
        fs::create_dir_all(&root).unwrap();
        let mut options = RenderOptions {
            range: json!("all"),
            quality: "preview".into(),
            intent: "preview".into(),
            seed: 7,
            sample_rate: 48_000,
            encoding: "wav-f32".into(),
            tail: json!("truncate"),
        };
        render(
            &project,
            &project_hash,
            &options,
            "master",
            &root,
            std::time::Instant::now(),
        )
        .unwrap();
        options.range = json!({
            "kind": "time-range",
            "start": { "unit": "seconds", "value": 2.25 },
            "end": { "unit": "seconds", "value": 2.5 },
        });
        let before = DSP_EXECUTIONS.get();
        let files_before = file_count(&root);
        let estimate = estimate(&project, &project_hash, &options, "master", &root).unwrap();
        assert_eq!(estimate.cache_hits, 1);
        assert_eq!(estimate.cache_misses, 1);
        assert_eq!(estimate.audio_seconds_to_process, 0.5);
        assert_eq!(estimate.preroll.unwrap().value, 250.0);
        assert_eq!(DSP_EXECUTIONS.get(), before);
        assert_eq!(file_count(&root), files_before);
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderOutput {
    pub render_hash: String,
    pub native_pcm_hash: String,
    pub encoded_file_hash: String,
    pub target: String,
    pub latency: LatencyManifest,
    pub path: PathBuf,
    pub manifest_path: PathBuf,
    pub measurements: Measurements,
    pub analysis_taps: Vec<AnalysisTap>,
    pub cached: bool,
    pub cache: Cache,
    pub diagnostics: Vec<Value>,
    pub reproducibility: &'static str,
    pub temporal_accuracy: super::manifest::TemporalAccuracy,
    pub wall_clock_ms: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) execution_audit: Option<audit::ExecutionAudit>,
}

#[allow(clippy::too_many_arguments)]
fn finish_execution_audit(
    enabled: bool,
    source_duration_frames: usize,
    requested_start_frame: u64,
    requested_end_frame: u64,
    emitted_end_frame: usize,
    processing_start_frame: Option<usize>,
    processing_end_frame: Option<usize>,
    target_latency_frames: usize,
    tail_frames: usize,
    finalization_scope: &'static str,
    stages: audit::StageTimings,
) -> Option<audit::ExecutionAudit> {
    let work = audit::finish();
    if !enabled {
        return None;
    }
    Some(audit::ExecutionAudit {
        version: audit::VERSION,
        source_duration_frames,
        requested_start_frame,
        requested_end_frame,
        emitted_end_frame,
        processing_start_frame,
        processing_end_frame,
        target_latency_frames,
        tail_frames,
        discarded_prefix_frames: processing_start_frame
            .map(|origin| (requested_start_frame as usize).saturating_sub(origin))
            .unwrap_or(0),
        finalization_scope,
        work: work.unwrap_or_default(),
        stages,
        peak_rss_bytes: audit::peak_rss_bytes(),
    })
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RenderEstimateOutput {
    pub cache_hits: usize,
    pub cache_misses: usize,
    pub audio_seconds_to_process: f64,
    pub estimated_wall_clock_ms: f64,
    pub source_duration_frames: usize,
    pub source_duration_seconds: f64,
    pub target_latency_frames: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preroll: Option<EstimateMs>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub inspection_files: Option<usize>,
}

#[derive(Debug, Serialize)]
pub struct EstimateMs {
    pub unit: &'static str,
    pub value: f64,
}

const COST_MODEL_VERSION: &str = "render-cost-v1";

fn estimated_wall_clock_v1(
    render_hit: bool,
    cache_checks: usize,
    audio_seconds: f64,
    work_units: usize,
    final_quality: bool,
    analysis: bool,
) -> f64 {
    debug_assert_eq!(COST_MODEL_VERSION, "render-cost-v1");
    if render_hit {
        return 1.0 + cache_checks as f64 * 0.25;
    }
    let quality_factor = if final_quality { 1.35 } else { 1.0 };
    let analysis_factor = if analysis { 1.5 } else { 1.0 };
    5.0 + cache_checks as f64 * 0.5
        + audio_seconds * work_units.max(1) as f64 * 12.0 * quality_factor * analysis_factor
}

/// Enforces the project's declared true-peak ceiling.
///
/// Per the API reference this constraint never inserts a limiter, changes gain,
/// or normalizes anything: an export render that violates it fails with
/// `MASTER_CONSTRAINT_VIOLATION`, while a preview or analysis render reports a
/// warning and still produces audio, so an author can hear what is wrong.
fn check_ceiling(
    project: &ProjectIr,
    measurements: &Measurements,
    intent: &str,
) -> Result<Vec<Value>> {
    let master = project
        .masters
        .get(&project.roots.master)
        .ok_or_else(|| EngineError::new("INVALID_IR", "master root is missing"))?;
    let Some(ceiling) = master.ceiling_dbtp else {
        return Ok(vec![]);
    };
    if !ceiling.is_finite() {
        return Err(EngineError::new(
            "INVALID_UNIT_VALUE",
            "ceiling must be finite",
        ));
    }
    let Some(true_peak) = measurements.peak.true_peak.value.as_ref() else {
        return Ok(vec![]);
    };
    if true_peak.value <= ceiling {
        return Ok(vec![]);
    }
    let message = format!(
        "true peak {:.2} dBTP exceeds the declared ceiling of {ceiling:.2} dBTP",
        true_peak.value
    );
    if intent == "export" {
        return Err(EngineError::new("MASTER_CONSTRAINT_VIOLATION", message));
    }
    Ok(vec![json!({
        "severity": "warning",
        "code": "MASTER_CONSTRAINT_VIOLATION",
        "message": message,
    })])
}

fn apply_bus_fader_and_pan(
    seed: i64,
    audio: &mut DecodedAudio,
    bus: &crate::ir::types::BusIr,
    latency: usize,
) -> Result<()> {
    audit::record_effect("bus-fader-pan", audio.frames());
    apply_fader_and_pan(seed, audio, &bus.gain_db, &bus.pan, 0, latency)
}

pub(crate) fn apply_fader_and_pan(
    seed: i64,
    audio: &mut DecodedAudio,
    gain_db: &RouteValue,
    pan: &RouteValue,
    absolute_origin: usize,
    latency: usize,
) -> Result<()> {
    RouteFader::new_seeded(seed, gain_db, pan)?.process_range(
        audio,
        0,
        audio.frames(),
        absolute_origin,
        latency,
    )
}

pub(crate) fn constant_tempo_bpm(project: &ProjectIr) -> Result<Option<f64>> {
    let points = project
        ._tempo_map
        .get("points")
        .and_then(Value::as_array)
        .ok_or_else(|| EngineError::new("INVALID_TEMPO_MAP", "tempoMap points must be an array"))?;
    if points.len() != 1 {
        return Ok(None);
    }
    let bpm = points[0]
        .get("bpm")
        .and_then(|value| value.get("value"))
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite() && *value > 0.0)
        .ok_or_else(|| EngineError::new("INVALID_TEMPO", "project tempo must be positive"))?;
    Ok(Some(bpm))
}

fn effect_chain_latency(project: &ProjectIr, chain: &[String], sample_rate: u32) -> Result<usize> {
    chain.iter().try_fold(0_usize, |latency, effect_id| {
        let effect = project.effects.get(effect_id).ok_or_else(|| {
            EngineError::new(
                "INVALID_IR",
                format!("processor chain refers to missing effect: {effect_id}"),
            )
        })?;
        let effect_latency = match effect {
            crate::ir::types::EffectIr::Compressor(_) => {
                compressor::latency_frames(effect, sample_rate)?
            }
            crate::ir::types::EffectIr::Limiter(_) => limiter::latency_frames(effect, sample_rate)?,
            crate::ir::types::EffectIr::Delay(_) => 0,
            crate::ir::types::EffectIr::Reverb(_) => 0,
            crate::ir::types::EffectIr::Wasm(_) => 0,
            crate::ir::types::EffectIr::Distortion(_) => distortion::latency_frames(effect)?,
            crate::ir::types::EffectIr::Eq { .. } => 0,
        };
        latency
            .checked_add(effect_latency)
            .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "processor latency is too large"))
    })
}

fn apply_effect_chain(
    seed: i64,
    project: &ProjectIr,
    audio: &mut DecodedAudio,
    chain: &[String],
    input_active_start: usize,
    input_active_end: usize,
) -> Result<(usize, usize)> {
    let mut latency = 0_usize;
    let mut tail = 0_usize;
    let mut active_end = input_active_end;
    for effect_id in chain {
        let effect = project.effects.get(effect_id).ok_or_else(|| {
            EngineError::new(
                "INVALID_IR",
                format!("processor chain refers to missing effect: {effect_id}"),
            )
        })?;
        let effect_kind = match effect {
            crate::ir::types::EffectIr::Eq { .. } => "eq",
            crate::ir::types::EffectIr::Compressor(_) => "compressor",
            crate::ir::types::EffectIr::Limiter(_) => "limiter",
            crate::ir::types::EffectIr::Delay(_) => "delay",
            crate::ir::types::EffectIr::Reverb(_) => "reverb",
            crate::ir::types::EffectIr::Wasm(_) => "wasm-v1",
            crate::ir::types::EffectIr::Distortion(_) => "distortion",
        };
        audit::record_effect(effect_kind, audio.frames());
        match effect {
            crate::ir::types::EffectIr::Eq { .. } => eq::process_at(
                seed,
                audio,
                effect,
                0,
                input_active_start.checked_add(latency).ok_or_else(|| {
                    EngineError::new("RESOURCE_LIMIT", "processor origin is too large")
                })?,
            )?,
            crate::ir::types::EffectIr::Compressor(_) => {
                compressor::process_at(
                    seed,
                    audio,
                    effect,
                    0,
                    input_active_start.checked_add(latency).ok_or_else(|| {
                        EngineError::new("RESOURCE_LIMIT", "processor origin is too large")
                    })?,
                )?;
                let effect_latency = compressor::latency_frames(effect, audio.sample_rate)?;
                latency = latency.checked_add(effect_latency).ok_or_else(|| {
                    EngineError::new("RESOURCE_LIMIT", "processor latency is too large")
                })?;
                active_end = active_end.checked_add(effect_latency).ok_or_else(|| {
                    EngineError::new("RESOURCE_LIMIT", "processor extent is too large")
                })?;
            }
            crate::ir::types::EffectIr::Limiter(_) => {
                limiter::process(audio, effect)?;
                let effect_latency = limiter::latency_frames(effect, audio.sample_rate)?;
                latency = latency.checked_add(effect_latency).ok_or_else(|| {
                    EngineError::new("RESOURCE_LIMIT", "processor latency is too large")
                })?;
                active_end = active_end.checked_add(effect_latency).ok_or_else(|| {
                    EngineError::new("RESOURCE_LIMIT", "processor extent is too large")
                })?;
            }
            crate::ir::types::EffectIr::Delay(_) => {
                let tempo_bpm = constant_tempo_bpm(project)?;
                delay_effect::process_at(
                    seed,
                    audio,
                    effect,
                    tempo_bpm,
                    0,
                    input_active_start.checked_add(latency).ok_or_else(|| {
                        EngineError::new("RESOURCE_LIMIT", "processor origin is too large")
                    })?,
                )?;
                let effect_tail = delay_effect::tail_frames(effect, audio.sample_rate, tempo_bpm)?;
                tail = tail.checked_add(effect_tail).ok_or_else(|| {
                    EngineError::new("RESOURCE_LIMIT", "processor tail is too large")
                })?;
                active_end = active_end.checked_add(effect_tail).ok_or_else(|| {
                    EngineError::new("RESOURCE_LIMIT", "processor extent is too large")
                })?;
                for channel in &mut audio.data {
                    let truncate_at = active_end.min(channel.len());
                    channel[truncate_at..].fill(0.0);
                }
            }
            crate::ir::types::EffectIr::Reverb(_) => {
                reverb::process_at(
                    seed,
                    audio,
                    effect,
                    0,
                    input_active_start.checked_add(latency).ok_or_else(|| {
                        EngineError::new("RESOURCE_LIMIT", "processor origin is too large")
                    })?,
                )?;
                let effect_tail = reverb::tail_frames(effect, audio.sample_rate)?;
                tail = tail.checked_add(effect_tail).ok_or_else(|| {
                    EngineError::new("RESOURCE_LIMIT", "processor tail is too large")
                })?;
                active_end = active_end.checked_add(effect_tail).ok_or_else(|| {
                    EngineError::new("RESOURCE_LIMIT", "processor extent is too large")
                })?;
                for channel in &mut audio.data {
                    let truncate_at = active_end.min(channel.len());
                    channel[truncate_at..].fill(0.0);
                }
            }
            crate::ir::types::EffectIr::Wasm(spec) => {
                let mut processor = crate::dsp::wasm::Processor::new(spec)?;
                processor.bind_seed(seed)?;
                let extra = crate::dsp::wasm::tail_frames(spec, audio.sample_rate)?;
                active_end = active_end
                    .checked_add(extra)
                    .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "DSP extent overflow"))?;
                tail += extra;
                processor.process(audio, 0, input_active_start + latency, active_end)?;
            }
            crate::ir::types::EffectIr::Distortion(_) => {
                distortion::process(
                    seed,
                    audio,
                    effect,
                    input_active_start.checked_add(latency).ok_or_else(|| {
                        EngineError::new("RESOURCE_LIMIT", "processor origin is too large")
                    })?,
                    active_end,
                )?;
                let effect_latency = distortion::latency_frames(effect)?;
                latency = latency.checked_add(effect_latency).ok_or_else(|| {
                    EngineError::new("RESOURCE_LIMIT", "processor latency is too large")
                })?;
                active_end = active_end.checked_add(effect_latency).ok_or_else(|| {
                    EngineError::new("RESOURCE_LIMIT", "processor extent is too large")
                })?;
            }
        }
    }
    Ok((latency, tail))
}

pub(crate) fn resolve_duration(
    project: &ProjectIr,
    graph: &crate::ir::types::GraphIr,
    object_cache: &mut CacheContext<'_>,
    sample_rate: u32,
) -> Result<f64> {
    if project.standalone.source_kind == "playable" {
        let playable = project.standalone.playable.as_ref().ok_or_else(|| {
            EngineError::new("INVALID_IR", "playable standalone source lacks metadata")
        })?;
        let beat = parse_beat(
            &playable.duration_beats.numerator,
            &playable.duration_beats.denominator,
        )?;
        let frame = compile_tempo_map(project)?
            .frame_at(beat, sample_rate)
            .map_err(schedule_error)?;
        // The musical extent ends at the last NoteOff; the tail is the longest
        // release still sounding past it. Validation checks it against the
        // instruments, so it is never a silent extension of the render.
        return Ok(frame as f64 / sample_rate as f64 + playable.tail_seconds);
    }
    if project.standalone.source_kind == "arrangement" {
        let metadata = project.standalone.arrangement.as_ref().ok_or_else(|| {
            EngineError::new("INVALID_IR", "arrangement source lacks duration metadata")
        })?;
        let beat = parse_beat(
            &metadata.duration_beats.numerator,
            &metadata.duration_beats.denominator,
        )?;
        let frame = compile_tempo_map(project)?
            .frame_at(beat, sample_rate)
            .map_err(schedule_error)?;
        return Ok(frame as f64 / sample_rate as f64 + metadata.tail_seconds);
    }
    if let Some(duration) = project.standalone.duration_seconds {
        if !duration.is_finite() || duration <= 0.0 {
            return Err(EngineError::new(
                "INVALID_UNIT_VALUE",
                "standalone duration must be positive",
            ));
        }
        return Ok(duration);
    }
    if project.standalone.source_kind == "buffer" {
        return buffer_duration_seconds(object_cache, project, graph);
    }
    Err(EngineError::new(
        "INVALID_UNIT_VALUE",
        "unbounded signal requires duration",
    ))
}

#[derive(Clone, PartialEq)]
struct PlayableEvent {
    onset_frame: u64,
    note_off_frame: u64,
    migration_identity: [u8; 32],
    id: Arc<str>,
    sample_index: Option<usize>,
    frequency_hz: f32,
    velocity: f32,
    gate: f64,
    random_seed: u64,
    /// This event's parameter bindings, resolved to plain numbers once at
    /// compile time so the per-sample evaluator never re-reads JSON.
    parameters: Arc<[(Arc<str>, f64)]>,
}

fn schedule_error(error: crate::scheduler::ScheduleError) -> EngineError {
    EngineError::new(error.code, error.message)
}

fn parse_beat(numerator: &str, denominator: &str) -> Result<BeatTime> {
    BeatTime::from_decimal_strings(numerator, denominator).map_err(schedule_error)
}

fn decimal_beat(value: f64) -> Result<BeatTime> {
    if !value.is_finite() {
        return Err(EngineError::new("INVALID_NOTE", "gate must be finite"));
    }
    let text = value.to_string();
    let (negative, value) = match text.strip_prefix('-') {
        Some(rest) => (true, rest),
        None => (false, text.as_str()),
    };
    let mut pieces = value.split('.');
    let whole = pieces.next().unwrap_or("0");
    let fraction = pieces.next().unwrap_or("");
    if pieces.next().is_some() {
        return Err(EngineError::new(
            "INVALID_NOTE",
            "gate decimal is malformed",
        ));
    }
    let denominator = 10_i64.checked_pow(fraction.len() as u32).ok_or_else(|| {
        EngineError::new("PATTERN_RESOURCE_LIMIT", "gate denominator exceeds limits")
    })?;
    let joined = format!("{whole}{fraction}");
    let unsigned = joined
        .parse::<i64>()
        .map_err(|_| EngineError::new("PATTERN_RESOURCE_LIMIT", "gate exceeds limits"))?;
    BeatTime::new(
        if negative { -unsigned } else { unsigned },
        denominator as u64,
    )
    .map_err(schedule_error)
}

/// One playable layer's render-time state. Each layer owns an independent
/// voice pool and allocator; the layers are summed into one output block.
struct PlayableLayer {
    tap_id: String,
    instrument_id: String,
    program: InstrumentProgram,
    allocator: VoiceAllocator,
    choke_group: Option<ChokeGroupId>,
    /// NoteOn/NoteOff events for this layer, in canonical frame order.
    timed: Vec<crate::scheduler::TimedEvent>,
    values: BTreeMap<String, PlayableEvent>,
    migration_bindings: BTreeMap<[u8; 32], Option<Arc<str>>>,
    event_index: usize,
    /// This layer's level as a linear multiplier, from its declared dB gain.
    gain: f32,
    output_envelope: Option<SectionEnvelope>,
}

/// Analytic instance output boundary in compensated source-output frames.
/// Applied before bus routing, identically to the sum and its canonical taps.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SectionEnvelope {
    fade_in: Option<(usize, usize)>,
    fade_out: Option<(usize, usize)>,
    cut: Option<usize>,
}
impl SectionEnvelope {
    fn compile(
        placement: &crate::ir::arrangement::SectionPlacement,
        tempo: &TempoMap,
        rate: u32,
    ) -> Result<Option<Self>> {
        let frame = |beat| -> Result<usize> {
            usize::try_from(tempo.frame_at(beat, rate).map_err(schedule_error)?).map_err(|_| {
                EngineError::new("RESOURCE_LIMIT", "section frame exceeds addressable range")
            })
        };
        let window = |pair: Option<(BeatTime, BeatTime)>| -> Result<Option<(usize, usize)>> {
            pair.map(|(a, b)| Ok((frame(a)?, frame(b)?))).transpose()
        };
        let value = Self {
            fade_in: window(placement.fade_in)?,
            fade_out: window(placement.fade_out)?,
            cut: placement.cut.map(frame).transpose()?,
        };
        Ok(
            (value.fade_in.is_some() || value.fade_out.is_some() || value.cut.is_some())
                .then_some(value),
        )
    }
    fn align(&mut self, latency: usize) -> Result<()> {
        let add = |value: &mut usize| -> Result<()> {
            *value = value.checked_add(latency).ok_or_else(|| {
                EngineError::new(
                    "RESOURCE_LIMIT",
                    "section alignment exceeds addressable range",
                )
            })?;
            Ok(())
        };
        for pair in self.fade_in.iter_mut().chain(&mut self.fade_out) {
            add(&mut pair.0)?;
            add(&mut pair.1)?;
        }
        if let Some(cut) = &mut self.cut {
            add(cut)?;
        }
        Ok(())
    }
    fn gain(&self, frame: usize) -> f32 {
        if self.cut.is_some_and(|end| frame >= end) {
            return 0.0;
        }
        let ramp = |(start, end): (usize, usize)| -> f64 {
            if frame >= end {
                1.0
            } else if frame <= start {
                0.0
            } else {
                (frame - start) as f64 / (end - start) as f64
            }
        };
        (self.fade_in.map_or(1.0, ramp) * self.fade_out.map_or(1.0, |window| 1.0 - ramp(window)))
            as f32
    }
}

impl PlayableLayer {
    /// Empty prepared population; indexed chase is a separate scheduler step.
    fn initialize_empty(&mut self, frame: usize) -> Result<()> {
        self.program.initialize(frame)?;
        self.allocator.initialize();
        self.event_index = self
            .timed
            .partition_point(|event| event.frame < frame as u64);
        Ok(())
    }

    /// Events belong to authored time, even while an already-cut source drains
    /// intrinsic lookahead. Later NoteOff/choke events cannot alter that prefix.
    fn event_end(&self) -> Option<usize> {
        self.output_envelope
            .as_ref()
            .and_then(|envelope| envelope.cut)
            .map(|end| end.saturating_sub(self.program.latency_frames()))
            .or(self.program.source_end())
    }
    fn checkpoint_state_bytes_bound(&self) -> Result<usize> {
        self.state_bytes_bound(false)
    }

    fn state_bytes_bound(&self, prepared: bool) -> Result<usize> {
        let mut binding_bytes = 0;
        let mut note_id_bytes = 0;
        for event in self.values.values() {
            let id_bytes = serde_json::to_vec(event.id.as_ref())?.len();
            note_id_bytes = note_id_bytes.max(id_bytes);
            let bytes = event
                .parameters
                .iter()
                .try_fold(id_bytes, |total, (name, _)| {
                    total
                        .checked_add(serde_json::to_vec(name.as_ref())?.len())
                        .and_then(|value| value.checked_add(128))
                        .ok_or_else(|| {
                            EngineError::new("RESOURCE_LIMIT", "voice parameter state is too large")
                        })
                })?;
            binding_bytes = binding_bytes.max(bytes);
        }
        let group_bytes = self
            .choke_group
            .as_ref()
            .map(|group| serde_json::to_vec(group.as_str()).map(|bytes| bytes.len()))
            .transpose()?
            .unwrap_or(0);
        let allocator = note_id_bytes
            .checked_add(group_bytes)
            .and_then(|value| value.checked_add(1024))
            .and_then(|value| value.checked_mul(self.allocator.max_voices()))
            .ok_or_else(|| {
                EngineError::new("RESOURCE_LIMIT", "allocator state bound is too large")
            })?;
        let program = if prepared {
            self.program.prepared_state_bytes_bound(binding_bytes)?
        } else {
            self.program.checkpoint_state_bytes_bound(binding_bytes)?
        };
        program
            .checked_add(allocator)
            .and_then(|value| value.checked_add(self.tap_id.len().saturating_mul(6)))
            .and_then(|value| value.checked_add(self.instrument_id.len().saturating_mul(6)))
            .and_then(|value| value.checked_add(1024))
            .ok_or_else(|| {
                EngineError::new("RESOURCE_LIMIT", "playable layer state bound is too large")
            })
    }
    /// The frame of this layer's next unprocessed event, if any.
    fn next_event_frame(&self) -> Option<u64> {
        self.timed.get(self.event_index).map(|event| event.frame)
    }
}

struct SampleNote {
    binding: NoteBinding,
    start_frame: usize,
    note_off_frame: usize,
    source_index: usize,
    pitched: bool,
}

pub(crate) fn prepare_sample_source(
    project: &ProjectIr,
    source: &SampleSource,
    sample_rate: u32,
    seed: i64,
    object_cache: &mut CacheContext<'_>,
) -> Result<(Arc<DecodedAudio>, Arc<str>)> {
    let (key, frames, channels) = match source {
        SampleSource::Buffer(reference) => {
            let name = string_param(reference, "logicalName")?;
            let asset = project.assets.get(name).ok_or_else(|| {
                EngineError::new("MISSING_SAMPLE", format!("missing sample: {name}"))
            })?;
            let key = sha256_prefixed(
                canonical_json(&json!({"sampleSource":"buffer-v1",
                "pcmHash":asset.pcm_hash,"sampleRate":asset.sample_rate,"channels":asset.channels,
                "frames":asset.frames,"transforms":reference["transforms"]}))?
                .as_bytes(),
            );
            (key, asset.frames, asset.channels)
        }
        SampleSource::Materialization(id) => {
            let spec = materialization_spec_by_id(
                project,
                id,
                sample_rate,
                seed,
                object_cache.schema(),
                object_cache.profile_hash(),
            )?;
            (spec.materialization_hash, spec.total_frames, 2)
        }
    };
    if let Some(audio) = object_cache.playback.audio(&key) {
        return Ok((audio, Arc::from(key)));
    }
    let reservation = object_cache
        .playback
        .reserve_audio(key.clone(), frames, channels)?;
    let decoded = match source {
        SampleSource::Buffer(reference) => {
            let name = string_param(reference, "logicalName")?;
            prepare_buffer_reference(
                object_cache,
                project,
                reference,
                project.assets[name].sample_rate,
            )
        }
        SampleSource::Materialization(id) => {
            prepare_materialization_by_id(project, id, sample_rate, seed, object_cache)
        }
    };
    match decoded {
        Ok(audio) => Ok((
            object_cache.playback.finish_audio(reservation, audio)?,
            Arc::from(key),
        )),
        Err(error) => {
            object_cache.playback.cancel_audio(reservation);
            Err(error)
        }
    }
}

// Explicit template and render context match the two ordinary preparation callers.
#[allow(clippy::too_many_arguments)]
fn prepare_sample_program(
    project: &ProjectIr,
    template: &SampleTemplate,
    graph_hash: &str,
    max_voices: usize,
    sample_rate: u32,
    seed: i64,
    cut_frame: Option<usize>,
    notes: Vec<SampleNote>,
    object_cache: &mut CacheContext<'_>,
) -> Result<InstrumentProgram> {
    let bytes = notes.iter().try_fold(0_usize, |bytes, note| {
        bytes
            .checked_add(std::mem::size_of::<PreparedSampleEvent>() + 128)
            .and_then(|bytes| bytes.checked_add(note.binding.note_id.len()))
    });
    if bytes.is_none_or(|bytes| bytes > 64 * 1024 * 1024) {
        return Err(EngineError::new(
            "RESOURCE_LIMIT",
            "prepared sample events exceed 64 MiB",
        ));
    }
    let mut sources = BTreeMap::<usize, (Arc<DecodedAudio>, Arc<str>)>::new();
    let mut prepared = Vec::with_capacity(notes.len());
    for note in notes {
        if let std::collections::btree_map::Entry::Vacant(entry) = sources.entry(note.source_index)
        {
            let source = template.sources.get(note.source_index).ok_or_else(|| {
                EngineError::new(
                    "INVALID_VARIANT_INDEX",
                    "sample event selects an unavailable source",
                )
            })?;
            entry.insert(prepare_sample_source(
                project,
                source,
                sample_rate,
                seed,
                object_cache,
            )?);
        }
        let (audio, identity) = &sources[&note.source_index];
        let (frequency, root) = if note.pitched {
            (note.binding.frequency_hz, template.require_pitch()?)
        } else {
            (1.0, 1.0)
        };
        let rate = crate::audio::sample_rate::PlaybackRate::new(
            audio.sample_rate,
            sample_rate,
            frequency,
            root,
        )?;
        let kernel = object_cache.playback.kernel(rate, template.sinc)?;
        prepared.push(
            PreparedSampleEvent::new(
                note.binding,
                note.start_frame,
                note.source_index,
                identity.clone(),
                audio.clone(),
                kernel,
            )?
            .with_source(
                template.resolve_region(audio.frames(), audio.sample_rate)?,
                note.note_off_frame,
            )?,
        );
    }
    let identity = sha256_prefixed(canonical_json(&json!({"sampleProgram":"v2","graph":graph_hash,
        "sources":sources.iter().map(|(index,(_,identity))| json!({"index":index,"identity":identity.as_ref()})).collect::<Vec<_>>()
    }))?.as_bytes());
    let mut program = SampleProgram::new(
        identity,
        sample_rate,
        max_voices,
        template.gated,
        cut_frame,
        prepared,
    )?;
    program.configure_amplitude(template.amp_envelope.clone())?;
    Ok(InstrumentProgram::Sample(program))
}

enum PlayablePlacement<'a> {
    OneShot,
    Section {
        instance_id: &'a str,
        offset: BeatTime,
        length: BeatTime,
        cycle: BeatTime,
    },
    Ghost {
        cycle: BeatTime,
        frames: usize,
    },
}

type PlacedPlayableEvent<'a> = (&'a crate::ir::types::PatternEventIr, BeatTime, String);

fn place_playable_events<'a>(
    project: &'a ProjectIr,
    source: &crate::ir::types::PlayableSourceIr,
    tempo_map: &TempoMap,
    sample_rate: u32,
    placement: PlayablePlacement<'_>,
    reservation: Option<&mut super::preparation::PlanReservation>,
) -> Result<Vec<PlacedPlayableEvent<'a>>> {
    let pattern = project
        .patterns
        .get(&source.pattern)
        .ok_or_else(|| EngineError::new("INVALID_IR", "playable source pattern missing"))?;
    let mut placed = Vec::new();
    if pattern.events.is_empty() {
        return Ok(placed);
    }
    // Temporary preflight also has a bounded expansion; Interactive passes its
    // shared plan reservation so all retained layers charge the same owner.
    let mut local = super::preparation::PlanReservation::default();
    let reservation = reservation.unwrap_or(&mut local);
    let instrument = project
        .instruments
        .get(&source.instrument)
        .ok_or_else(|| EngineError::new("INVALID_IR", "placement instrument missing"))?;
    let binding_bytes = |bindings: &crate::ir::types::EventParameterBindingIr| {
        bindings.values.iter().try_fold(0, |bytes, (name, value)| {
            super::preparation::add(
                bytes,
                super::preparation::add(
                    super::preparation::multiply(name.len(), 4)?,
                    super::preparation::value_bytes(value)?,
                )?,
            )
        })
    };
    let variant_bytes = instrument
        .variants
        .iter()
        .try_fold(0, |bytes: usize, variant| {
            Ok::<_, EngineError>(bytes.max(binding_bytes(&variant.parameters)?))
        })?;
    let mut push = |event: &'a crate::ir::types::PatternEventIr, onset, id: String| -> Result<()> {
        // Placement growth, two timed events, native binding/map entries and
        // sample-note metadata. String/parameter copies are charged explicitly.
        let bindings = event
            .parameters
            .as_ref()
            .map(&binding_bytes)
            .transpose()?
            .unwrap_or(0);
        let bytes = super::preparation::add(1024, super::preparation::multiply(id.len(), 8)?)?;
        let bytes = super::preparation::add(
            bytes,
            super::preparation::multiply(super::preparation::add(bindings, variant_bytes)?, 2)?,
        )?;
        reservation.reserve(bytes)?;
        placed.push((event, onset, id));
        Ok(())
    };
    match placement {
        PlayablePlacement::Section {
            instance_id,
            offset,
            length,
            cycle,
        } => {
            let mut any_in_range = false;
            for event in &pattern.events {
                if parse_beat(&event.onset.numerator, &event.onset.denominator)? < length {
                    any_in_range = true;
                    break;
                }
            }
            if !any_in_range {
                return Ok(placed);
            }
            let mut cycle_offset = BeatTime::ZERO;
            let mut cycle_index = 0_u64;
            while cycle_offset < length {
                for event in &pattern.events {
                    let local = cycle_offset
                        .checked_add(parse_beat(
                            &event.onset.numerator,
                            &event.onset.denominator,
                        )?)
                        .map_err(schedule_error)?;
                    if local < length {
                        push(
                            event,
                            offset.checked_add(local).map_err(schedule_error)?,
                            format!("{instance_id}:{cycle_index}:{}", event.id),
                        )?;
                    }
                }
                cycle_offset = cycle_offset.checked_add(cycle).map_err(schedule_error)?;
                cycle_index = cycle_index.checked_add(1).ok_or_else(|| {
                    EngineError::new(
                        "PATTERN_RESOURCE_LIMIT",
                        "section repetition exceeds limits",
                    )
                })?;
            }
        }
        PlayablePlacement::Ghost { cycle, frames } => {
            let mut cycle_offset = BeatTime::ZERO;
            let mut cycle_index = 0_u64;
            while tempo_map
                .frame_at(cycle_offset, sample_rate)
                .map_err(schedule_error)?
                < frames as i64
            {
                for event in &pattern.events {
                    let onset = cycle_offset
                        .checked_add(parse_beat(
                            &event.onset.numerator,
                            &event.onset.denominator,
                        )?)
                        .map_err(schedule_error)?;
                    push(
                        event,
                        onset,
                        format!("ghost:{}:{cycle_index}:{}", source.pattern, event.id),
                    )?;
                }
                cycle_offset = cycle_offset.checked_add(cycle).map_err(schedule_error)?;
                cycle_index = cycle_index.checked_add(1).ok_or_else(|| {
                    EngineError::new("PATTERN_RESOURCE_LIMIT", "ghost repetition exceeds limits")
                })?;
            }
        }
        PlayablePlacement::OneShot => {
            for event in &pattern.events {
                push(
                    event,
                    parse_beat(&event.onset.numerator, &event.onset.denominator)?,
                    event.id.clone(),
                )?;
            }
        }
    }
    Ok(placed)
}

fn schedule_placed_events(
    placed: &[PlacedPlayableEvent<'_>],
    tempo_map: &TempoMap,
    sample_rate: u32,
) -> Result<Vec<crate::scheduler::TimedEvent>> {
    let capacity = super::preparation::multiply(placed.len(), 2)?;
    let mut timed = Vec::with_capacity(capacity);
    for (event, onset, placed_id) in placed {
        let note = NoteEvent::new(
            CanonicalEventId::new(Arc::<str>::from(placed_id.as_str())).map_err(schedule_error)?,
            *onset,
            parse_beat(&event.duration.numerator, &event.duration.denominator)?,
            decimal_beat(event.gate)?,
        )
        .map_err(schedule_error)?;
        if let Some(scheduled) =
            schedule_note(&note, tempo_map, sample_rate).map_err(schedule_error)?
        {
            if let Some(on) = scheduled.note_on.clip_to_project() {
                timed.push(on);
            }
            if let Some(off) = scheduled.note_off.clip_to_project() {
                timed.push(off);
            }
        }
    }
    sort_timed_events(&mut timed);
    Ok(timed)
}

/// Only unchoked synth envelopes have a fixed native release bound. Other
/// owners use the scheduler's conservative total-NoteOn bound.
fn reachable_voice_slots(
    instrument: &crate::ir::types::InstrumentIr,
    architecture: &VoiceTemplate,
    timed: &[crate::scheduler::TimedEvent],
    sample_rate: u32,
) -> usize {
    let release = match architecture {
        VoiceTemplate::Synth(spec) if instrument.choke_group.is_none() => {
            Some((spec.amp_envelope.release_seconds * f64::from(sample_rate)).ceil() as u64)
        }
        _ => None,
    };
    VoiceAllocator::reachable_capacity(instrument.max_voices, timed, release)
}

fn compile_playable_layer(
    project: &ProjectIr,
    source: &crate::ir::types::PlayableSourceIr,
    tempo_map: &TempoMap,
    sample_rate: u32,
    seed: i64,
    placement: PlayablePlacement<'_>,
    object_cache: &mut CacheContext<'_>,
) -> Result<PlayableLayer> {
    let instrument = project
        .instruments
        .get(&source.instrument)
        .ok_or_else(|| EngineError::new("INVALID_IR", "playable source instrument missing"))?;
    let graph = project
        .dsp_graphs
        .get(&instrument.graph)
        .ok_or_else(|| EngineError::new("INVALID_IR", "instrument voice graph missing"))?;
    if let Some(reservation) = &mut object_cache.preparation {
        let bytes = [&source.pattern, &source.instrument]
            .into_iter()
            .chain(instrument.choke_group.iter())
            .try_fold(1024, |bytes, id| {
                super::preparation::add(bytes, super::preparation::multiply(id.len(), 2)?)
            })?;
        reservation.reserve(bytes)?;
    }
    let architecture = if let Some(template) = object_cache.voice_templates.get(&instrument.id) {
        template.clone()
    } else {
        if let Some(reservation) = &mut object_cache.preparation {
            reservation.reserve(super::preparation::voice_configuration_bytes(graph)?)?;
        }
        let architecture = compile_voice_template(graph, instrument)?;
        object_cache
            .voice_templates
            .insert(instrument.id.clone(), architecture.clone());
        architecture
    };
    let cut_frame = if let PlayablePlacement::Section { offset, length, .. } = &placement {
        Some(
            usize::try_from(
                tempo_map
                    .frame_at(
                        offset.checked_add(*length).map_err(schedule_error)?,
                        sample_rate,
                    )
                    .map_err(schedule_error)?,
            )
            .map_err(|_| {
                EngineError::new(
                    "RESOURCE_LIMIT",
                    "sample section cut is outside addressable frames",
                )
            })?,
        )
    } else {
        None
    };
    let policy = match instrument.steal.as_str() {
        "oldest" => VoiceStealingPolicy::Oldest,
        "quietest" => VoiceStealingPolicy::Quietest,
        "none" => VoiceStealingPolicy::None,
        _ => {
            return Err(EngineError::new(
                "INVALID_INSTRUMENT",
                "unknown voice stealing policy",
            ));
        }
    };
    let choke_group = instrument
        .choke_group
        .as_ref()
        .and_then(|group| ChokeGroupId::new(Arc::from(group.as_str())));
    let placed = place_playable_events(
        project,
        source,
        tempo_map,
        sample_rate,
        placement,
        object_cache.preparation.as_mut(),
    )?;
    let timed = schedule_placed_events(&placed, tempo_map, sample_rate)?;
    let max_voices = reachable_voice_slots(instrument, &architecture, &timed, sample_rate);
    if let Some(reservation) = &mut object_cache.preparation {
        // Application inspects only the live pool and builds bounded move
        // descriptors, including candidate NoteOff Arc identities.
        reservation.reserve(super::preparation::add(
            super::preparation::multiply(max_voices, 128)?,
            128,
        )?)?;
    }
    let allocator = VoiceAllocator::new(max_voices, policy);
    let pattern = &project.patterns[&source.pattern];
    let mut values = BTreeMap::<String, PlayableEvent>::new();
    for (event, _onset, placed_id) in placed {
        let id = Arc::<str>::from(placed_id.as_str());
        // Ordered by name: the map is a BTreeMap, so a voice sees the same
        // bindings in the same order no matter how the document was parsed.
        let parameters = match &event.parameters {
            Some(bindings) => {
                let mut resolved = bindings
                    .variant
                    .as_ref()
                    .and_then(|name| {
                        instrument
                            .variants
                            .iter()
                            .find(|variant| &variant.name == name)
                    })
                    .map(|variant| variant.parameters.values.clone())
                    .unwrap_or_default();
                for (name, value) in &bindings.values {
                    resolved.insert(name.clone(), value.clone());
                }
                resolved
                    .iter()
                    .map(|(name, value)| {
                        crate::value::unit_or_number(value)
                            .filter(|number| number.is_finite())
                            .map(|number| (Arc::<str>::from(name.as_str()), number))
                            .ok_or_else(|| {
                                EngineError::new(
                                    "INVALID_UNIT_VALUE",
                                    "event parameter binding must be a finite value",
                                )
                            })
                    })
                    .collect::<Result<Vec<_>>>()?
                    .into()
            }
            None => Arc::from(Vec::new()),
        };
        let stream = instrument
            .random_stream_id
            .as_deref()
            .unwrap_or(&instrument.id);
        let namespace = format!("{seed}:{stream}");
        values.insert(
            placed_id.clone(),
            PlayableEvent {
                onset_frame: u64::MAX,
                note_off_frame: u64::MAX,
                migration_identity: [0; 32],
                id,
                sample_index: event.sample_index,
                frequency_hz: event.pitch.frequency_hz,
                velocity: event.velocity,
                gate: event.gate,
                random_seed: stable_voice_seed(&namespace, &placed_id),
                parameters,
            },
        );
    }
    if let Some(reservation) = &mut object_cache.preparation {
        reservation.reserve(super::preparation::multiply(values.len(), 192)?)?;
    }
    for event in &timed {
        let value = values
            .get_mut(event.event_id.as_str())
            .expect("compiled event binding");
        match event.kind {
            EventKind::NoteOn => value.onset_frame = event.frame,
            EventKind::NoteOff => value.note_off_frame = event.frame,
            _ => {}
        }
    }
    let mut migration_bindings = BTreeMap::new();
    if object_cache.preparation.is_some() {
        use sha2::Digest;
        for value in values.values_mut() {
            let mut digest = sha2::Sha256::new();
            digest.update(value.onset_frame.to_le_bytes());
            digest.update(value.note_off_frame.to_le_bytes());
            digest.update(value.frequency_hz.to_bits().to_le_bytes());
            digest.update(value.velocity.to_bits().to_le_bytes());
            digest.update(value.gate.to_bits().to_le_bytes());
            digest.update((value.sample_index.unwrap_or(usize::MAX) as u64).to_le_bytes());
            for (name, parameter) in value.parameters.iter() {
                digest.update((name.len() as u64).to_le_bytes());
                digest.update(name.as_bytes());
                digest.update(parameter.to_bits().to_le_bytes());
            }
            value.migration_identity = digest.finalize().into();
            migration_bindings
                .entry(value.migration_identity)
                .and_modify(|entry| *entry = None)
                .or_insert_with(|| Some(value.id.clone()));
        }
    }
    if !source.gain_db.is_finite() {
        return Err(EngineError::new(
            "INVALID_UNIT_VALUE",
            "playable layer gain must be finite",
        ));
    }
    if let (Some(reservation), VoiceTemplate::Synth(spec)) =
        (&mut object_cache.preparation, &architecture)
    {
        reservation.reserve(crate::instrument::voice_workspace_bytes(spec, max_voices)?)?;
    }
    let program = match architecture {
        VoiceTemplate::Synth(spec) => InstrumentProgram::new(spec, max_voices, sample_rate, seed)?,
        VoiceTemplate::Sample(spec) => {
            let note_offs = timed
                .iter()
                .filter(|event| event.kind == EventKind::NoteOff)
                .map(|event| (event.event_id.as_str(), event.frame as usize))
                .collect::<BTreeMap<_, _>>();
            let notes = timed
                .iter()
                .filter(|event| event.kind == EventKind::NoteOn)
                .map(|event| {
                    let value = &values[event.event_id.as_str()];
                    SampleNote {
                        binding: NoteBinding {
                            note_id: value.id.clone(),
                            frequency_hz: value.frequency_hz,
                            velocity: value.velocity,
                            gate: value.gate as f32,
                            random_seed: value.random_seed,
                            parameters: value.parameters.clone(),
                        },
                        start_frame: event.frame as usize,
                        note_off_frame: note_offs[event.event_id.as_str()],
                        source_index: value.sample_index.unwrap_or(0),
                        pitched: pattern.kind == "note-pattern",
                    }
                })
                .collect();
            prepare_sample_program(
                project,
                &spec,
                &graph.nodes[&graph.root].structural_hash,
                max_voices,
                sample_rate,
                seed,
                cut_frame,
                notes,
                object_cache,
            )?
        }
    };
    let mut layer = PlayableLayer {
        tap_id: source.pattern.clone(),
        instrument_id: source.instrument.clone(),
        program,
        allocator,
        choke_group,
        timed,
        values,
        migration_bindings,
        event_index: 0,
        gain: 10.0_f32.powf(source.gain_db as f32 / 20.0),
        output_envelope: None,
    };
    layer.initialize_empty(0)?;
    Ok(layer)
}

/// Retained form of the ordinary playable scheduler. The same event indices,
/// allocators and voice programs used by one-shot rendering survive across
/// adjacent dev-session advances.
#[path = "migration.rs"]
mod migration;

pub(crate) struct PlayableSession {
    chase: Option<chase::VoiceIndex>,
    scratch: PlayableScratch,
    layers: Vec<PlayableLayer>,
    sample_rate: u32,
    cursor: usize,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PlayableLayerCheckpoint {
    pattern_id: String,
    instrument_id: String,
    event_index: usize,
    event_count: usize,
    allocator: Value,
    program: Value,
    output_envelope: Option<SectionEnvelope>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PlayableSessionCheckpoint {
    version: String,
    frame: usize,
    sample_rate: u32,
    layers: Vec<PlayableLayerCheckpoint>,
}

fn expected_layer_event_index(layer: &PlayableLayer, frame: usize) -> usize {
    let logical_end = layer.event_end().map_or(frame, |end| frame.min(end));
    layer
        .timed
        .partition_point(|event| event.frame < logical_end as u64)
}

fn playable_voice_state_is_consistent(layer: &PlayableLayer, slot: usize) -> bool {
    let allocator_id = layer.allocator.note_id(slot).map(CanonicalEventId::as_str);
    let program_id = layer.program.slot_note_id(slot);
    let base = allocator_id == program_id
        && layer.allocator.slot_is_active(slot) == program_id.is_some()
        && layer.allocator.slot_is_releasing(slot) == layer.program.slot_is_released(slot)
        && layer.allocator.slot_onset_frame(slot) == layer.program.slot_start_frame(slot)
        && layer.allocator.slot_detector_bits(slot)
            == layer.program.slot_detector_level(slot).map(f32::to_bits)
        && layer.allocator.slot_choke_group(slot)
            == program_id.and_then(|_| layer.choke_group.as_ref().map(ChokeGroupId::as_str));
    let Some(id) = program_id else {
        return base;
    };
    let Some(expected) = layer.values.get(id) else {
        return false;
    };
    let Some(binding) = layer.program.slot_binding(slot) else {
        return false;
    };
    base && binding.note_id == expected.id
        && binding.frequency_hz.to_bits() == expected.frequency_hz.to_bits()
        && binding.velocity.to_bits() == expected.velocity.to_bits()
        && binding.gate.to_bits() == (expected.gate as f32).to_bits()
        && binding.random_seed == expected.random_seed
        && binding.parameters.as_ref() == expected.parameters.as_ref()
}

fn capture_playable_layer(layer: &PlayableLayer, frame: usize) -> Result<PlayableLayerCheckpoint> {
    let expected = expected_layer_event_index(layer, frame);
    if layer.event_index != expected {
        return Err(EngineError::new(
            "INVALID_CHECKPOINT",
            "playable checkpoint event cursor differs from its exact frame",
        ));
    }
    for slot in 0..layer.allocator.max_voices() {
        if !playable_voice_state_is_consistent(layer, slot) {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "playable checkpoint allocator and voice pool diverged",
            ));
        }
    }
    Ok(PlayableLayerCheckpoint {
        pattern_id: layer.tap_id.clone(),
        instrument_id: layer.instrument_id.clone(),
        event_index: layer.event_index,
        event_count: layer.timed.len(),
        allocator: layer.allocator.checkpoint()?,
        program: layer.program.checkpoint()?,
        output_envelope: layer.output_envelope.clone(),
    })
}

fn restore_playable_layer(
    layer: &mut PlayableLayer,
    state: PlayableLayerCheckpoint,
    frame: usize,
) -> Result<()> {
    let expected = expected_layer_event_index(layer, frame);
    if state.pattern_id != layer.tap_id
        || state.instrument_id != layer.instrument_id
        || state.event_count != layer.timed.len()
        || state.event_index != expected
        || state.output_envelope != layer.output_envelope
    {
        return Err(EngineError::new(
            "INVALID_CHECKPOINT",
            "playable checkpoint layer linkage or event cursor is incompatible",
        ));
    }
    layer
        .allocator
        .restore_checkpoint(&state.allocator, frame)?;
    layer.program.restore_checkpoint(&state.program, frame)?;
    for slot in 0..layer.allocator.max_voices() {
        if !playable_voice_state_is_consistent(layer, slot) {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "playable checkpoint allocator and voice pool linkage is incompatible",
            ));
        }
    }
    layer.event_index = state.event_index;
    Ok(())
}

impl PlayableSession {
    pub(crate) fn initialize(&mut self, frame: usize) -> Result<usize> {
        let visited = self
            .chase
            .as_mut()
            .ok_or_else(|| EngineError::new("INVALID_IR", "playable chase index is not prepared"))?
            .initialize(&mut self.layers, frame)?;
        self.cursor = frame;
        Ok(visited)
    }
    pub(crate) fn checkpoint_state_bytes_bound(&self) -> Result<usize> {
        let bytes = self.layers.iter().try_fold(1024_usize, |total, layer| {
            total
                .checked_add(layer.checkpoint_state_bytes_bound()?)
                .ok_or_else(|| {
                    EngineError::new("RESOURCE_LIMIT", "timeline state bound is too large")
                })
        })?;
        Ok(bytes)
    }

    pub(crate) fn latency_frames(&self) -> usize {
        self.layers
            .first()
            .map_or(0, |layer| layer.program.latency_frames())
    }
    pub(crate) fn cursor(&self) -> usize {
        self.cursor
    }

    pub(crate) fn source_ids(&self) -> BTreeSet<String> {
        self.layers
            .iter()
            .map(|layer| layer.tap_id.clone())
            .collect()
    }

    pub(crate) fn advance(&mut self, frames: usize) -> Result<DecodedAudio> {
        self.advance_with_gains(frames, None)
    }

    pub(crate) fn advance_with_gains(
        &mut self,
        frames: usize,
        gains: Option<&BTreeMap<String, AuditionGain>>,
    ) -> Result<DecodedAudio> {
        Ok(self.advance_sources(frames, gains, false)?.sum)
    }

    pub(crate) fn advance_sources(
        &mut self,
        frames: usize,
        gains: Option<&BTreeMap<String, AuditionGain>>,
        taps: bool,
    ) -> Result<ArrangementSessionBlock> {
        let start = self.cursor;
        let end = start
            .checked_add(frames)
            .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "playable cursor is too large"))?;
        let (sum, playable_taps) = render_playable_layers_range(
            &mut self.scratch,
            &mut self.layers,
            self.sample_rate,
            start,
            end,
            if taps {
                SourceTapSelection::All
            } else {
                SourceTapSelection::None
            },
            false,
            gains,
        )?;
        self.cursor = end;
        Ok(ArrangementSessionBlock {
            sum,
            playable_taps,
            clip_taps: BTreeMap::new(),
        })
    }

    pub(crate) fn capture_checkpoint(&self, frame: usize) -> Result<Value> {
        if self.cursor != frame {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "playable checkpoint frame differs from its session cursor",
            ));
        }
        Ok(serde_json::to_value(PlayableSessionCheckpoint {
            version: "playable-session-v1".into(),
            frame,
            sample_rate: self.sample_rate,
            layers: self
                .layers
                .iter()
                .map(|layer| capture_playable_layer(layer, frame))
                .collect::<Result<Vec<_>>>()?,
        })?)
    }

    pub(crate) fn restore_checkpoint(&mut self, value: &Value, frame: usize) -> Result<()> {
        if self.cursor != 0 {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "playable restore requires a fresh session",
            ));
        }
        let state: PlayableSessionCheckpoint =
            serde_json::from_value(value.clone()).map_err(|_| {
                EngineError::new("INVALID_CHECKPOINT", "playable checkpoint shape is invalid")
            })?;
        if state.version != "playable-session-v1"
            || state.frame != frame
            || state.sample_rate != self.sample_rate
            || state.layers.len() != self.layers.len()
        {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "playable checkpoint version, frame, rate, or layer extent is incompatible",
            ));
        }
        for (layer, checkpoint) in self.layers.iter_mut().zip(state.layers) {
            restore_playable_layer(layer, checkpoint, frame)?;
        }
        self.cursor = frame;
        Ok(())
    }
}

pub(crate) fn open_playable_session(
    project: &ProjectIr,
    sample_rate: u32,
    seed: i64,
    object_cache: &mut CacheContext<'_>,
) -> Result<PlayableSession> {
    let playable = project
        .standalone
        .playable
        .as_ref()
        .ok_or_else(|| EngineError::new("INVALID_IR", "playable source lacks metadata"))?;
    let tempo_map = compile_tempo_map(project)?;
    let mut layers = playable
        .sources
        .iter()
        .map(|source| {
            compile_playable_layer(
                project,
                source,
                &tempo_map,
                sample_rate,
                seed,
                PlayablePlacement::OneShot,
                object_cache,
            )
        })
        .collect::<Result<Vec<_>>>()?;
    let latency = layers
        .iter()
        .map(|layer| layer.program.latency_frames())
        .max()
        .unwrap_or(0);
    let source_end = playable_duration_frames(project, sample_rate)?;
    for layer in &mut layers {
        layer.program.configure_timing(latency, source_end)?;
    }
    if let Some(reservation) = &mut object_cache.preparation {
        reservation.reserve(super::preparation::add(
            2 * (crate::audio::buffer::BLOCK_SIZE * 8 + std::mem::size_of::<AudioBlock>()),
            source_batch::workspace_bytes(layers.len())?,
        )?)?;
    }
    let chase = object_cache
        .preparation
        .as_mut()
        .map(|reservation| chase::VoiceIndex::prepare(&mut layers, reservation))
        .transpose()?;
    Ok(PlayableSession {
        chase,
        scratch: PlayableScratch::new(layers.len())?,
        layers,
        sample_rate,
        cursor: 0,
    })
}

// Preflight uses the same native placement, clock and reachability proof as
// allocation. Final admission additionally charges bindings, alignment/routes.
fn instrument_voice_state_reservation(
    project: &ProjectIr,
    source: &crate::ir::types::PlayableSourceIr,
    tempo: &TempoMap,
    sample_rate: u32,
    placement: PlayablePlacement<'_>,
) -> Result<usize> {
    let instrument = project
        .instruments
        .get(&source.instrument)
        .ok_or_else(|| EngineError::new("INVALID_IR", "session instrument is missing"))?;
    let graph = project
        .dsp_graphs
        .get(&instrument.graph)
        .ok_or_else(|| EngineError::new("INVALID_IR", "session instrument graph is missing"))?;
    let architecture = compile_voice_template(graph, instrument)?;
    let placed = place_playable_events(project, source, tempo, sample_rate, placement, None)?;
    let timed = schedule_placed_events(&placed, tempo, sample_rate)?;
    let slots = reachable_voice_slots(instrument, &architecture, &timed, sample_rate);
    let per_voice = match architecture {
        VoiceTemplate::Synth(spec) => spec.voice_state_bytes_bound()?,
        VoiceTemplate::Sample(_) => 1024,
    };
    per_voice
        .checked_add(1024)
        .and_then(|bytes| bytes.checked_mul(slots))
        .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "session voice state is too large"))
}

pub(crate) fn playable_session_voice_state_reservation(
    project: &ProjectIr,
    sample_rate: u32,
) -> Result<usize> {
    let playable = project
        .standalone
        .playable
        .as_ref()
        .ok_or_else(|| EngineError::new("INVALID_IR", "playable source lacks metadata"))?;
    let tempo = compile_tempo_map(project)?;
    playable.sources.iter().try_fold(0_usize, |total, source| {
        total
            .checked_add(instrument_voice_state_reservation(
                project,
                source,
                &tempo,
                sample_rate,
                PlayablePlacement::OneShot,
            )?)
            .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "playable state is too large"))
    })
}

fn instrument_latency_frames(project: &ProjectIr, id: &str) -> Result<usize> {
    let instrument = project
        .instruments
        .get(id)
        .ok_or_else(|| EngineError::new("INVALID_IR", "latency instrument is missing"))?;
    let graph = project
        .dsp_graphs
        .get(&instrument.graph)
        .ok_or_else(|| EngineError::new("INVALID_IR", "latency instrument graph is missing"))?;
    Ok(compile_voice_template(graph, instrument)?.nonlinear_latency_frames())
}
fn clip_latency_frames(project: &ProjectIr, id: &str) -> Result<usize> {
    let clip = project
        .clips
        .get(id)
        .ok_or_else(|| EngineError::new("INVALID_IR", "latency clip is missing"))?;
    let graph = project
        .dsp_graphs
        .get(&clip.graph)
        .ok_or_else(|| EngineError::new("INVALID_IR", "latency clip graph is missing"))?;
    crate::dsp::graph_timing::latency_frames(&compile_plan(graph, &clip.root)?)
}
/// All scheduled source taps share this origin before bus routing. Events and
/// controls keep their authored clocks; only output and clip placement align.
pub(crate) fn timeline_source_latency_frames(project: &ProjectIr) -> Result<usize> {
    // Latency belongs to an immutable source definition, not each placement.
    // Repeated sections and ghost sources must not recompile its voice graph.
    let mut instruments = BTreeSet::new();
    let mut clips = BTreeSet::new();
    if project.standalone.source_kind == "playable" {
        let playable = project
            .standalone
            .playable
            .as_ref()
            .ok_or_else(|| EngineError::new("INVALID_IR", "playable latency lacks metadata"))?;
        for source in &playable.sources {
            instruments.insert(source.instrument.as_str());
        }
    } else if project.standalone.source_kind == "arrangement" {
        let arrangement = project
            .arrangements
            .get(&project.roots.arrangement)
            .ok_or_else(|| EngineError::new("INVALID_IR", "latency arrangement is missing"))?;
        for item in &arrangement.items {
            match item {
                crate::ir::types::ArrangementItemIr::Section {
                    section,
                    local_overrides,
                    ..
                } => {
                    let effective = local_overrides
                        .first()
                        .map(|value| value.replacement_section.as_str())
                        .unwrap_or(section);
                    let definition = project.sections.get(effective).ok_or_else(|| {
                        EngineError::new("INVALID_IR", "latency section is missing")
                    })?;
                    for source in &definition.sources {
                        instruments.insert(source.source.instrument.as_str());
                    }
                    for clip in &definition.clips {
                        clips.insert(clip.as_str());
                    }
                }
                crate::ir::types::ArrangementItemIr::Clip { clip, .. } => {
                    clips.insert(clip.as_str());
                }
            }
        }
        for bus in project.buses.values() {
            if let Some(duck) = bus.duck.as_ref()
                && let DuckSourceIr::GhostPattern { sources } = &duck.source
            {
                for source in sources {
                    instruments.insert(source.source.instrument.as_str());
                }
            }
        }
    }
    let mut latency = 0;
    for instrument in instruments {
        latency = latency.max(instrument_latency_frames(project, instrument)?);
    }
    for clip in clips {
        latency = latency.max(clip_latency_frames(project, clip)?);
    }
    Ok(latency)
}

pub(crate) fn playable_duration_frames(project: &ProjectIr, sample_rate: u32) -> Result<usize> {
    let playable = project
        .standalone
        .playable
        .as_ref()
        .ok_or_else(|| EngineError::new("INVALID_IR", "playable source lacks metadata"))?;
    let beat = parse_beat(
        &playable.duration_beats.numerator,
        &playable.duration_beats.denominator,
    )?;
    let musical_frames = compile_tempo_map(project)?
        .frame_at(beat, sample_rate)
        .map_err(schedule_error)?;
    let duration_seconds = musical_frames as f64 / f64::from(sample_rate) + playable.tail_seconds;
    round_ties_even(duration_seconds * f64::from(sample_rate))?
        .try_into()
        .map_err(|_| EngineError::new("RESOURCE_LIMIT", "playable duration is too large"))
}

#[derive(Clone, Copy)]
enum SourceTapSelection<'a> {
    All,
    None,
    Selected(&'a BTreeSet<String>),
}

impl SourceTapSelection<'_> {
    fn contains(self, id: &str) -> bool {
        match self {
            Self::All => true,
            Self::None => false,
            Self::Selected(ids) => ids.contains(id),
        }
    }
}

struct ArrangementAudio {
    sum: DecodedAudio,
    playable_taps: BTreeMap<String, DecodedAudio>,
    clip_taps: BTreeMap<String, DecodedAudio>,
}

fn empty_audio(sample_rate: u32, frames: usize) -> DecodedAudio {
    DecodedAudio {
        channels: 2,
        sample_rate,
        data: vec![vec![0.0; frames], vec![0.0; frames]],
    }
}

fn pad_audio(audio: &mut DecodedAudio, frames: usize) {
    for channel in &mut audio.data {
        channel.resize(frames, 0.0);
    }
}

fn delay_audio(audio: &mut DecodedAudio, delay_frames: usize) {
    if delay_frames == 0 {
        return;
    }
    for channel in &mut audio.data {
        let frames = channel.len();
        if delay_frames >= frames {
            channel.fill(0.0);
        } else {
            channel.copy_within(..frames - delay_frames, delay_frames);
            channel[..delay_frames].fill(0.0);
        }
    }
}

fn slice_routed_tap(
    audio: &DecodedAudio,
    start_frame: u64,
    end_frame: usize,
    latency_frames: usize,
) -> Result<DecodedAudio> {
    let start = (start_frame as usize)
        .checked_add(latency_frames)
        .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "analysis tap start is too large"))?;
    let end = end_frame
        .checked_add(latency_frames)
        .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "analysis tap end is too large"))?;
    if end > audio.frames() || start > end {
        return Err(EngineError::new(
            "INVALID_IR",
            "analysis tap range exceeds its routed buffer",
        ));
    }
    Ok(DecodedAudio {
        channels: 2,
        sample_rate: audio.sample_rate,
        data: vec![
            audio.data[0][start..end].to_vec(),
            audio.data[1][start..end].to_vec(),
        ],
    })
}

fn pad_arrangement_audio(sources: &mut ArrangementAudio, frames: usize) {
    pad_audio(&mut sources.sum, frames);
    for tap in sources.playable_taps.values_mut() {
        pad_audio(tap, frames);
    }
    for tap in sources.clip_taps.values_mut() {
        pad_audio(tap, frames);
    }
}

fn add_audio(output: &mut DecodedAudio, input: &DecodedAudio) -> Result<()> {
    if output.sample_rate != input.sample_rate || output.frames() != input.frames() {
        return Err(EngineError::new(
            "INVALID_IR",
            "routed audio extents do not match",
        ));
    }
    for channel in 0..2 {
        for (destination, source) in output.data[channel].iter_mut().zip(&input.data[channel]) {
            *destination += *source;
        }
    }
    Ok(())
}

fn apply_gain_db(
    seed: i64,
    audio: &mut DecodedAudio,
    gain_db: &RouteValue,
    latency: usize,
) -> Result<()> {
    apply_fader_and_pan(seed, audio, gain_db, &RouteValue::Static(0.0), 0, latency)
}

#[derive(Clone)]
struct ClipPlacement {
    clip_id: String,
    start_frame: usize,
    end_frame: usize,
    preparation_frames: usize,
    output_envelope: Option<SectionEnvelope>,
}

enum ArrangementPlacement<'a> {
    Playable {
        source: &'a crate::ir::types::PlayableSourceIr,
        placement: PlayablePlacement<'a>,
        envelope: Option<SectionEnvelope>,
    },
    Clip {
        clip: ClipPlacement,
        start: BeatTime,
        end: BeatTime,
    },
}

/// Visit native effective placements without preparing voices, assets or DSP.
/// Playback consumes this traversal directly. Metadata consumers can share it
/// without retaining a second plan; callers own their retention budget.
fn visit_arrangement_timeline<'a>(
    project: &'a ProjectIr,
    sample_rate: u32,
    tempo_map: &TempoMap,
    mut visit: impl FnMut(ArrangementPlacement<'a>) -> Result<()>,
) -> Result<()> {
    let arrangement = project
        .arrangements
        .get(&project.roots.arrangement)
        .ok_or_else(|| EngineError::new("INVALID_IR", "arrangement root is missing"))?;
    let placements = crate::ir::arrangement::layout(project)?;
    for item in &arrangement.items {
        match item {
            crate::ir::types::ArrangementItemIr::Section {
                instance_id,
                section,
                local_overrides,
                ..
            } => {
                let placement = &placements[instance_id];
                let cursor = placement.start;
                let envelope = SectionEnvelope::compile(placement, tempo_map, sample_rate)?;
                let effective = local_overrides
                    .first()
                    .map(|value| value.replacement_section.as_str())
                    .unwrap_or(section.as_str());
                let definition = project.sections.get(effective).ok_or_else(|| {
                    EngineError::new("INVALID_IR", "effective section is missing")
                })?;
                let length = parse_beat(
                    &definition.length_beats.numerator,
                    &definition.length_beats.denominator,
                )?;
                for source in &definition.sources {
                    let cycle = parse_beat(
                        &source.cycle_beats.numerator,
                        &source.cycle_beats.denominator,
                    )?;
                    visit(ArrangementPlacement::Playable {
                        source: &source.source,
                        placement: PlayablePlacement::Section {
                            instance_id,
                            offset: cursor,
                            length,
                            cycle,
                        },
                        envelope: envelope.clone(),
                    })?;
                }
                for clip_id in &definition.clips {
                    let clip = project
                        .clips
                        .get(clip_id)
                        .ok_or_else(|| EngineError::new("INVALID_IR", "section clip is missing"))?;
                    let local_start = parse_beat(
                        &clip.timeline_start.numerator,
                        &clip.timeline_start.denominator,
                    )?;
                    let duration = parse_beat(
                        &clip.timeline_duration.numerator,
                        &clip.timeline_duration.denominator,
                    )?;
                    let local_end = local_start
                        .checked_add(duration)
                        .map_err(schedule_error)?
                        .min(length);
                    visit(clip_placement(
                        clip_id,
                        cursor.checked_add(local_start).map_err(schedule_error)?,
                        cursor.checked_add(local_end).map_err(schedule_error)?,
                        cursor
                            .checked_add(local_start.checked_add(duration).map_err(schedule_error)?)
                            .map_err(schedule_error)?,
                        envelope.clone(),
                        tempo_map,
                        sample_rate,
                    )?)?;
                }
            }
            crate::ir::types::ArrangementItemIr::Clip { clip, .. } => {
                let definition = project
                    .clips
                    .get(clip)
                    .ok_or_else(|| EngineError::new("INVALID_IR", "direct clip is missing"))?;
                let start = parse_beat(
                    &definition.timeline_start.numerator,
                    &definition.timeline_start.denominator,
                )?;
                let duration = parse_beat(
                    &definition.timeline_duration.numerator,
                    &definition.timeline_duration.denominator,
                )?;
                visit(clip_placement(
                    clip,
                    start,
                    start.checked_add(duration).map_err(schedule_error)?,
                    start.checked_add(duration).map_err(schedule_error)?,
                    None,
                    tempo_map,
                    sample_rate,
                )?)?;
            }
        }
    }
    Ok(())
}

fn clip_placement(
    clip_id: &str,
    start: BeatTime,
    end: BeatTime,
    full_end: BeatTime,
    output_envelope: Option<SectionEnvelope>,
    tempo_map: &TempoMap,
    sample_rate: u32,
) -> Result<ArrangementPlacement<'static>> {
    Ok(ArrangementPlacement::Clip {
        start,
        end,
        clip: ClipPlacement {
            clip_id: clip_id.to_owned(),
            output_envelope,
            start_frame: tempo_map
                .frame_at(start, sample_rate)
                .map_err(schedule_error)? as usize,
            end_frame: tempo_map
                .frame_at(end, sample_rate)
                .map_err(schedule_error)? as usize,
            preparation_frames: (tempo_map
                .frame_at(full_end, sample_rate)
                .map_err(schedule_error)?
                - tempo_map
                    .frame_at(start, sample_rate)
                    .map_err(schedule_error)?) as usize,
        },
    })
}

fn compile_arrangement_timeline(
    project: &ProjectIr,
    sample_rate: u32,
    seed: i64,
    object_cache: &mut CacheContext<'_>,
) -> Result<(Vec<PlayableLayer>, Vec<ClipPlacement>)> {
    let tempo_map = compile_tempo_map(project)?;
    let mut layers = Vec::new();
    let mut clips = Vec::new();
    visit_arrangement_timeline(project, sample_rate, &tempo_map, |placement| {
        match placement {
            ArrangementPlacement::Playable {
                source,
                placement,
                envelope,
            } => {
                let mut layer = compile_playable_layer(
                    project,
                    source,
                    &tempo_map,
                    sample_rate,
                    seed,
                    placement,
                    object_cache,
                )?;
                layer.output_envelope = envelope;
                layers.push(layer);
            }
            ArrangementPlacement::Clip { clip, .. } => {
                if let Some(reservation) = &mut object_cache.preparation {
                    reservation.reserve(super::preparation::add(
                        1024,
                        super::preparation::multiply(clip.clip_id.len(), 2)?,
                    )?)?;
                }
                clips.push(clip);
            }
        }
        Ok(())
    })?;
    Ok((layers, clips))
}

struct SessionClip {
    migration_identity: Option<String>,
    placement: ClipPlacement,
    execution: runtime::RetainedGraphExecution,
    gain: f32,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SessionClipCheckpoint {
    clip_id: String,
    start_frame: usize,
    end_frame: usize,
    target_structural_hash: String,
    cursor: usize,
    state: Option<Value>,
    output_envelope: Option<SectionEnvelope>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ArrangementSessionCheckpoint {
    version: String,
    frame: usize,
    sample_rate: u32,
    layers: Vec<PlayableLayerCheckpoint>,
    ghost_layers: Vec<PlayableLayerCheckpoint>,
    clips: Vec<SessionClipCheckpoint>,
}

/// Retained arrangement scheduler for the effect-free dev-session boundary.
/// Its playable and clip state advances only with adjacent source frames.
pub(crate) struct ArrangementSession {
    chase: Option<chase::VoiceIndex>,
    ghost_chase: Option<chase::VoiceIndex>,
    clip_chase: Option<chase::ClipIndex>,
    scratch: PlayableScratch,
    layers: Vec<PlayableLayer>,
    ghost_layers: Vec<PlayableLayer>,
    clips: Vec<SessionClip>,
    sample_rate: u32,
    cursor: usize,
    last_clip_frames: usize,
    latency_frames: usize,
}

pub(crate) struct ArrangementSessionBlock {
    pub(crate) sum: DecodedAudio,
    pub(crate) playable_taps: BTreeMap<String, DecodedAudio>,
    pub(crate) clip_taps: BTreeMap<String, DecodedAudio>,
}

impl ArrangementSession {
    pub(crate) fn initialize(&mut self, frame: usize) -> Result<usize> {
        let mut visited = self
            .chase
            .as_mut()
            .ok_or_else(|| {
                EngineError::new("INVALID_IR", "arrangement chase index is not prepared")
            })?
            .initialize(&mut self.layers, frame)?;
        visited += self
            .ghost_chase
            .as_mut()
            .ok_or_else(|| EngineError::new("INVALID_IR", "ghost chase index is not prepared"))?
            .initialize(&mut self.ghost_layers, frame)?;
        visited += self
            .clip_chase
            .as_mut()
            .ok_or_else(|| EngineError::new("INVALID_IR", "clip chase index is not prepared"))?
            .initialize(&mut self.clips, frame)?;
        self.cursor = frame;
        self.last_clip_frames = 0;
        Ok(visited)
    }
    pub(crate) fn delivery_workspace_bytes_bound(&self) -> Result<usize> {
        // Every layer/clip may expose a tap; duplicate pattern IDs only reduce
        // the actual count. Includes source sums, temporary clip/ghost output
        // and vector/map metadata while one <=512-frame block is delivered.
        let blocks = super::preparation::add(
            super::preparation::add(self.layers.len(), self.ghost_layers.len())?,
            super::preparation::add(self.clips.len(), 8)?,
        )?;
        super::preparation::multiply(blocks, crate::audio::buffer::BLOCK_SIZE * 8 + 256)
    }

    pub(crate) fn prepared_state_bytes_bound(&self) -> Result<usize> {
        let bytes =
            self.layers
                .iter()
                .chain(&self.ghost_layers)
                .try_fold(1024_usize, |total, layer| {
                    total
                        .checked_add(layer.state_bytes_bound(true)?)
                        .ok_or_else(|| {
                            EngineError::new("RESOURCE_LIMIT", "timeline state bound is too large")
                        })
                })?;
        self.clips.iter().try_fold(bytes, |total, clip| {
            total
                .checked_add(clip.execution.prepared_state_bytes_bound()?)
                .and_then(|value| value.checked_add(clip.placement.clip_id.len().saturating_mul(6)))
                .and_then(|value| value.checked_add(1024))
                .ok_or_else(|| {
                    EngineError::new(
                        "RESOURCE_LIMIT",
                        "arrangement clip state bound is too large",
                    )
                })
        })
    }

    pub(crate) fn checkpoint_state_bytes_bound(&self) -> Result<usize> {
        let bytes =
            self.layers
                .iter()
                .chain(&self.ghost_layers)
                .try_fold(1024_usize, |total, layer| {
                    total
                        .checked_add(layer.checkpoint_state_bytes_bound()?)
                        .ok_or_else(|| {
                            EngineError::new("RESOURCE_LIMIT", "timeline state bound is too large")
                        })
                })?;
        self.clips.iter().try_fold(bytes, |total, clip| {
            total
                .checked_add(clip.execution.checkpoint_state_bytes_bound()?)
                .and_then(|value| value.checked_add(clip.placement.clip_id.len().saturating_mul(6)))
                .and_then(|value| value.checked_add(1024))
                .ok_or_else(|| {
                    EngineError::new(
                        "RESOURCE_LIMIT",
                        "arrangement clip state bound is too large",
                    )
                })
        })
    }

    pub(crate) fn latency_frames(&self) -> usize {
        self.latency_frames
    }
    pub(crate) fn cursor(&self) -> usize {
        self.cursor
    }

    pub(crate) fn last_clip_frames(&self) -> usize {
        self.last_clip_frames
    }

    pub(crate) fn audible_source_ids(&self) -> (BTreeSet<String>, BTreeSet<String>) {
        (
            self.layers
                .iter()
                .map(|layer| layer.tap_id.clone())
                .collect(),
            self.clips
                .iter()
                .map(|clip| clip.placement.clip_id.clone())
                .collect(),
        )
    }

    pub(crate) fn source_ids(&self) -> (BTreeSet<String>, BTreeSet<String>) {
        (
            self.layers
                .iter()
                .chain(&self.ghost_layers)
                .map(|layer| layer.tap_id.clone())
                .collect(),
            self.clips
                .iter()
                .map(|clip| clip.placement.clip_id.clone())
                .collect(),
        )
    }

    pub(crate) fn advance_with_source_gains(
        &mut self,
        frames: usize,
        gains: &crate::dsp::audition_source::SourceGains,
        retain_taps: bool,
    ) -> Result<ArrangementSessionBlock> {
        self.advance_with_selected_taps(
            frames,
            if retain_taps {
                SourceTapSelection::All
            } else {
                SourceTapSelection::None
            },
            if retain_taps {
                SourceTapSelection::All
            } else {
                SourceTapSelection::None
            },
            Some(gains),
        )
    }

    #[cfg(test)]
    pub(crate) fn advance_with_taps(&mut self, frames: usize) -> Result<ArrangementSessionBlock> {
        self.advance_with_selected_taps(
            frames,
            SourceTapSelection::All,
            SourceTapSelection::All,
            None,
        )
    }

    fn advance_with_selected_taps(
        &mut self,
        frames: usize,
        playable_selection: SourceTapSelection<'_>,
        clip_selection: SourceTapSelection<'_>,
        gains: Option<&crate::dsp::audition_source::SourceGains>,
    ) -> Result<ArrangementSessionBlock> {
        let start = self.cursor;
        let end = start
            .checked_add(frames)
            .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "arrangement cursor is too large"))?;
        let (mut audio, mut playable_taps) = render_playable_layers_range(
            &mut self.scratch,
            &mut self.layers,
            self.sample_rate,
            start,
            end,
            playable_selection,
            false,
            gains.map(|gains| &gains.patterns),
        )?;
        let mut clip_taps = self
            .clips
            .iter()
            .filter(|clip| clip_selection.contains(&clip.placement.clip_id))
            .map(|clip| {
                (
                    clip.placement.clip_id.clone(),
                    empty_audio(self.sample_rate, frames),
                )
            })
            .collect::<BTreeMap<_, _>>();
        if !self.ghost_layers.is_empty() {
            let (_, ghost_taps) = render_playable_layers_range(
                &mut self.scratch,
                &mut self.ghost_layers,
                self.sample_rate,
                start,
                end,
                playable_selection,
                true,
                gains.map(|gains| &gains.patterns),
            )?;
            for (pattern, tap) in ghost_taps {
                if playable_taps.insert(pattern, tap).is_some() {
                    return Err(EngineError::new(
                        "INVALID_ROUTE",
                        "a ghost detector pattern is also arrangement-scheduled",
                    ));
                }
            }
        }
        let mut clip_frames = 0_usize;
        for clip in &mut self.clips {
            let overlap_start = start.max(clip.placement.start_frame);
            let overlap_end = end.min(clip.placement.end_frame);
            if overlap_end <= overlap_start {
                continue;
            }
            let local_start = overlap_start - clip.placement.start_frame;
            if local_start != clip.execution.cursor() {
                return Err(EngineError::new(
                    "SESSION_DISCONTINUITY",
                    "clip cursor diverged from arrangement cursor",
                ));
            }
            let chunk = overlap_end - overlap_start;
            clip_frames = clip_frames.checked_add(chunk).ok_or_else(|| {
                EngineError::new("RESOURCE_LIMIT", "session clip work is too large")
            })?;
            let rendered = clip.execution.advance(chunk)?;
            let output_offset = overlap_start - start;
            for channel in 0..2 {
                for offset in 0..chunk {
                    let mut sample = rendered.data[channel][offset]
                        * clip.gain
                        * clip
                            .placement
                            .output_envelope
                            .as_ref()
                            .map_or(1.0, |envelope| envelope.gain(overlap_start + offset));
                    if let Some(gain) =
                        gains.and_then(|gains| gains.clips.get(&clip.placement.clip_id))
                        && !gain.is_neutral(overlap_start + offset)
                    {
                        sample *= gain.at(overlap_start + offset);
                    }
                    audio.data[channel][output_offset + offset] += sample;
                    if let Some(tap) = clip_taps.get_mut(&clip.placement.clip_id) {
                        tap.data[channel][output_offset + offset] += sample;
                    }
                }
            }
        }
        self.last_clip_frames = clip_frames;
        self.cursor = end;
        Ok(ArrangementSessionBlock {
            sum: audio,
            playable_taps,
            clip_taps,
        })
    }

    pub(crate) fn capture_checkpoint(&self, frame: usize) -> Result<Value> {
        if self.cursor != frame {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "arrangement checkpoint frame differs from its session cursor",
            ));
        }
        let clips = self
            .clips
            .iter()
            .map(|clip| {
                let duration = clip
                    .placement
                    .end_frame
                    .saturating_sub(clip.placement.start_frame);
                let cursor = frame
                    .saturating_sub(clip.placement.start_frame)
                    .min(duration);
                if clip.execution.cursor() != cursor {
                    return Err(EngineError::new(
                        "INVALID_CHECKPOINT",
                        "arrangement checkpoint clip cursor differs from its placement frame",
                    ));
                }
                let state = if cursor == 0 {
                    None
                } else {
                    Some(
                        serde_json::from_slice(
                            &clip.execution.capture_complete_checkpoint(cursor)?,
                        )
                        .map_err(|_| {
                            EngineError::new(
                                "INVALID_CHECKPOINT",
                                "arrangement clip checkpoint is not valid JSON",
                            )
                        })?,
                    )
                };
                Ok(SessionClipCheckpoint {
                    clip_id: clip.placement.clip_id.clone(),
                    start_frame: clip.placement.start_frame,
                    end_frame: clip.placement.end_frame,
                    target_structural_hash: clip.execution.target_structural_hash().to_owned(),
                    cursor,
                    state,
                    output_envelope: clip.placement.output_envelope.clone(),
                })
            })
            .collect::<Result<Vec<_>>>()?;
        Ok(serde_json::to_value(ArrangementSessionCheckpoint {
            version: "arrangement-session-v2".into(),
            frame,
            sample_rate: self.sample_rate,
            layers: self
                .layers
                .iter()
                .map(|layer| capture_playable_layer(layer, frame))
                .collect::<Result<Vec<_>>>()?,
            ghost_layers: self
                .ghost_layers
                .iter()
                .map(|layer| capture_playable_layer(layer, frame))
                .collect::<Result<Vec<_>>>()?,
            clips,
        })?)
    }

    pub(crate) fn restore_checkpoint(&mut self, value: &Value, frame: usize) -> Result<()> {
        if self.cursor != 0 {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "arrangement restore requires a fresh session",
            ));
        }
        let state: ArrangementSessionCheckpoint =
            serde_json::from_value(value.clone()).map_err(|_| {
                EngineError::new(
                    "INVALID_CHECKPOINT",
                    "arrangement checkpoint shape is invalid",
                )
            })?;
        if state.version != "arrangement-session-v2"
            || state.frame != frame
            || state.sample_rate != self.sample_rate
            || state.layers.len() != self.layers.len()
            || state.ghost_layers.len() != self.ghost_layers.len()
            || state.clips.len() != self.clips.len()
        {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "arrangement checkpoint version, frame, rate, or extent is incompatible",
            ));
        }
        for (layer, checkpoint) in self.layers.iter_mut().zip(state.layers) {
            restore_playable_layer(layer, checkpoint, frame)?;
        }
        for (layer, checkpoint) in self.ghost_layers.iter_mut().zip(state.ghost_layers) {
            restore_playable_layer(layer, checkpoint, frame)?;
        }
        for (clip, checkpoint) in self.clips.iter_mut().zip(state.clips) {
            let duration = clip
                .placement
                .end_frame
                .saturating_sub(clip.placement.start_frame);
            let expected_cursor = frame
                .saturating_sub(clip.placement.start_frame)
                .min(duration);
            if checkpoint.clip_id != clip.placement.clip_id
                || checkpoint.start_frame != clip.placement.start_frame
                || checkpoint.end_frame != clip.placement.end_frame
                || checkpoint.target_structural_hash != clip.execution.target_structural_hash()
                || checkpoint.cursor != expected_cursor
                || checkpoint.output_envelope != clip.placement.output_envelope
                || clip.execution.cursor() != 0
                || (checkpoint.state.is_none() != (expected_cursor == 0))
            {
                return Err(EngineError::new(
                    "INVALID_CHECKPOINT",
                    "arrangement checkpoint clip linkage or cursor is incompatible",
                ));
            }
            if let Some(graph_state) = checkpoint.state {
                clip.execution.restore_complete_checkpoint(
                    &serde_json::to_vec(&graph_state)?,
                    expected_cursor,
                )?;
            }
        }
        self.cursor = frame;
        self.last_clip_frames = 0;
        Ok(())
    }
}

fn prepare_session_clip(
    project: &ProjectIr,
    mut placement: ClipPlacement,
    source_latency: usize,
    sample_rate: u32,
    seed: i64,
    object_cache: &mut CacheContext<'_>,
) -> Result<SessionClip> {
    let frames = placement.end_frame.saturating_sub(placement.start_frame);
    let definition = project
        .clips
        .get(&placement.clip_id)
        .ok_or_else(|| EngineError::new("INVALID_IR", "session clip definition is missing"))?;
    let graph = project
        .dsp_graphs
        .get(&definition.graph)
        .ok_or_else(|| EngineError::new("INVALID_IR", "session clip graph is missing"))?;
    let mut plan = compile_plan(graph, &definition.root)?;
    let clip_latency = crate::dsp::graph_timing::latency_frames(&plan)?;
    if let Some(envelope) = &mut placement.output_envelope {
        envelope.align(source_latency)?;
    }
    placement.start_frame = placement
        .start_frame
        .checked_add(source_latency - clip_latency)
        .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "clip aligned start is too large"))?;
    placement.end_frame = placement
        .end_frame
        .checked_add(source_latency)
        .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "clip aligned end is too large"))?;
    let execution = if let Some(adaptation) = &definition.adaptation {
        let (player, identity) = prepare_adapted_clip(
            project,
            &plan.nodes[0].ir,
            adaptation,
            placement.preparation_frames,
            sample_rate,
            seed,
            object_cache,
        )?;
        // Derived execution identity binds prepared content and its full
        // finite window, including when a section truncates playback.
        plan.nodes[0].ir.structural_hash = identity;
        runtime::RetainedGraphExecution::new(plan, vec![Box::new(player)], sample_rate, frames)?
    } else {
        prepare_graph_execution(plan, project, sample_rate, seed, frames, object_cache)?
    };
    let gain = 10.0_f32.powf(definition.gain_db as f32 / 20.0);
    if !definition.gain_db.is_finite() || !gain.is_finite() {
        return Err(EngineError::new(
            "INVALID_UNIT_VALUE",
            "session clip gain must be finite and f32-representable",
        ));
    }
    Ok(SessionClip {
        migration_identity: None,
        placement,
        execution,
        gain,
    })
}

#[allow(clippy::too_many_arguments)]
fn prepare_adapted_clip(
    project: &ProjectIr,
    node: &crate::ir::types::NodeIr,
    adaptation: &crate::audio::clip_adaptation::ClipAdaptation,
    frames: usize,
    sample_rate: u32,
    seed: i64,
    cache: &mut CacheContext<'_>,
) -> Result<(crate::dsp::sample_player::SamplePlayer, String)> {
    use crate::audio::clip_adaptation;
    use crate::dsp::sample_player::SamplePlayer;
    let (reference, source_frames, source_rate, channels) = if node.kind == "sample-player" {
        let name = string_param(&node.parameters, "logicalName")?;
        let asset = project
            .assets
            .get(name)
            .ok_or_else(|| EngineError::new("MISSING_SAMPLE", "clip source asset is missing"))?;
        (
            SampleSource::Buffer(node.parameters.clone()),
            asset.frames,
            asset.sample_rate,
            asset.channels,
        )
    } else {
        let id = string_param(&node.parameters, "materialization")?;
        let spec = materialization_spec_by_id(
            project,
            id,
            sample_rate,
            seed,
            cache.schema(),
            cache.profile_hash(),
        )?;
        (
            SampleSource::Materialization(id.to_owned()),
            spec.total_frames,
            sample_rate,
            2,
        )
    };
    clip_adaptation::admit_preparation(
        source_frames,
        source_rate,
        channels,
        adaptation,
        frames,
        sample_rate,
    )?;
    // Reuse the ordinary source owner: reserve its trusted upper bound before
    // decoding/nested rendering and share the same immutable PCM with voices.
    let (source, source_key) =
        prepare_sample_source(project, &reference, sample_rate, seed, cache)?;
    // Every slice of the same immutable PCM uses the same content digest.
    // The native loader already verified untransformed samples against the
    // locked hash. Transforms and materializations need their own digest.
    let source_hash = cache
        .clip_source_hashes
        .entry(source_key)
        .or_insert_with(|| {
            if let SampleSource::Buffer(reference) = &reference
                && reference["transforms"]
                    .as_array()
                    .is_some_and(Vec::is_empty)
                && let Some(asset) = reference["logicalName"]
                    .as_str()
                    .and_then(|name| project.assets.get(name))
            {
                return asset.pcm_hash.clone();
            }
            hash_pcm(&source)
        });
    let identity = json!({"version":clip_adaptation::VERSION, "sourceHash":source_hash,
        "sourceRate":source.sample_rate,"sourceFrames":source.frames(),"channels":source.channels,
        "sampleRate":sample_rate,"frames":frames,"adaptation":adaptation});
    let hash = sha256_prefixed(canonical_json(&identity)?.as_bytes());
    // A native-rate slice needs only a view onto already admitted, verified
    // PCM. Keep that source live for the next Interactive candidate. Neither
    // the disk cache nor a separate copy of every slice belongs on this path.
    if cache.preparation.is_some()
        && source.sample_rate == sample_rate
        && !adaptation.reverse
        && !adaptation.stretch
        && adaptation.rate == 1.0
        && adaptation.transpose == 0.0
        && adaptation.fade_in_ms == 0.0
        && adaptation.fade_out_ms == 0.0
    {
        let [start, end] = clip_adaptation::selection(&source, adaptation)?;
        return Ok((
            SamplePlayer::window(source, start, frames.min(end - start)),
            hash,
        ));
    }
    if let Some(audio) = cache.playback.audio(&hash) {
        return Ok((SamplePlayer::shared(audio), hash));
    }
    let reservation = cache
        .playback
        .reserve_audio(hash.clone(), frames, source.channels)?;
    let result = (|| {
        let guard = cache.clip_preparation_guard(&hash)?;
        let key = guard.cache_key();
        match guard.lookup()? {
            Lookup::Hit(object) => {
                let verified = (|| -> Result<DecodedAudio> {
                    let audio =
                        decode_planar_pcm(&object.pcm, source.channels, sample_rate, frames)?;
                    let manifest: Value = serde_json::from_slice(&object.manifest)?;
                    if manifest
                        != json!({"identity":identity,"hash":hash,"pcmHash":hash_pcm(&audio)})
                    {
                        return Err(EngineError::new(
                            "CACHE_CORRUPT",
                            "clip preparation identity or PCM checksum differs",
                        ));
                    }
                    Ok(audio)
                })();
                match verified {
                    Ok(audio) => {
                        cache.report.hit(key);
                        return Ok(audio);
                    }
                    Err(error) => {
                        let reason = error.message;
                        let quarantine = guard.quarantine(&reason)?;
                        cache.report.corrupt(&key, reason, &quarantine);
                    }
                }
            }
            Lookup::Corrupt(reason) => {
                let quarantine = guard.quarantine(&reason)?;
                cache.report.corrupt(&key, reason, &quarantine);
            }
            Lookup::Miss => cache.report.miss(key),
        }
        let audio = clip_adaptation::prepare(&source, adaptation, frames, sample_rate)?;
        let manifest = serde_json::to_vec(
            &json!({"identity":identity,"hash":hash,"pcmHash":hash_pcm(&audio)}),
        )?;
        guard.publish(&crate::artifact::cache::DecodedAssetObject {
            pcm: encode_planar_pcm(&audio),
            manifest,
        })?;
        Ok(audio)
    })();
    match result {
        Ok(audio) => Ok((
            SamplePlayer::shared(cache.playback.finish_audio(reservation, audio)?),
            hash,
        )),
        Err(error) => {
            cache.playback.cancel_audio(reservation);
            Err(error)
        }
    }
}

pub(crate) fn open_arrangement_execution(
    project: &ProjectIr,
    sample_rate: u32,
    seed: i64,
    object_cache: &mut CacheContext<'_>,
) -> Result<ArrangementSession> {
    let (mut layers, placements) =
        compile_arrangement_timeline(project, sample_rate, seed, object_cache)?;
    let source_latency = timeline_source_latency_frames(project)?;
    let tempo_map = compile_tempo_map(project)?;
    let ghost_frames = arrangement_duration_frames(project, sample_rate)?;
    let scheduled_patterns = layers
        .iter()
        .map(|layer| layer.tap_id.clone())
        .collect::<BTreeSet<_>>();
    let mut ghost_patterns = BTreeSet::new();
    let mut ghost_layers = Vec::new();
    for bus in project.buses.values() {
        let Some(duck) = bus.duck.as_ref() else {
            continue;
        };
        let DuckSourceIr::GhostPattern { sources } = &duck.source else {
            continue;
        };
        for source in sources {
            if scheduled_patterns.contains(&source.source.pattern) {
                return Err(EngineError::new(
                    "INVALID_ROUTE",
                    "a ghost detector pattern is also arrangement-scheduled",
                ));
            }
            if !ghost_patterns.insert(source.source.pattern.clone()) {
                continue;
            }
            let cycle = parse_beat(
                &source.cycle_beats.numerator,
                &source.cycle_beats.denominator,
            )?;
            ghost_layers.push(compile_playable_layer(
                project,
                &source.source,
                &tempo_map,
                sample_rate,
                seed,
                PlayablePlacement::Ghost {
                    cycle,
                    frames: ghost_frames,
                },
                object_cache,
            )?);
        }
    }
    for layer in layers.iter_mut().chain(&mut ghost_layers) {
        // The output cut is applied after intrinsic processing. Stopping a
        // nonlinear voice at the unprocessed cut frame would change its last
        // latency-width prefix (the compensated FIR output still needs those
        // inputs). Render only that bounded lookahead, then retire the source;
        // the instance envelope still cuts at the exact audible boundary.
        let source_end = match layer.output_envelope.as_ref().and_then(|value| value.cut) {
            Some(end) => end
                .checked_add(layer.program.latency_frames())
                .ok_or_else(|| {
                    EngineError::new(
                        "RESOURCE_LIMIT",
                        "section cut lookahead exceeds addressable frames",
                    )
                })?,
            None => ghost_frames,
        };
        layer.program.configure_timing(source_latency, source_end)?;
        if let Some(envelope) = &mut layer.output_envelope {
            envelope.align(source_latency)?;
        }
    }
    let mut clips = Vec::with_capacity(placements.len());
    for placement in placements {
        clips.push(prepare_session_clip(
            project,
            placement,
            source_latency,
            sample_rate,
            seed,
            object_cache,
        )?);
    }

    if let Some(reservation) = &mut object_cache.preparation {
        reservation.reserve(super::preparation::add(
            2 * (crate::audio::buffer::BLOCK_SIZE * 8 + std::mem::size_of::<AudioBlock>()),
            source_batch::workspace_bytes(layers.len().max(ghost_layers.len()))?,
        )?)?;
    }
    let chase = object_cache
        .preparation
        .as_mut()
        .map(|reservation| chase::VoiceIndex::prepare(&mut layers, reservation))
        .transpose()?;
    let ghost_chase = object_cache
        .preparation
        .as_mut()
        .map(|reservation| chase::VoiceIndex::prepare(&mut ghost_layers, reservation))
        .transpose()?;
    let clip_chase = object_cache
        .preparation
        .as_mut()
        .map(|reservation| chase::ClipIndex::prepare(&clips, reservation))
        .transpose()?;
    Ok(ArrangementSession {
        clip_chase,
        chase,
        ghost_chase,
        scratch: PlayableScratch::new(layers.len().max(ghost_layers.len()))?,
        layers,
        ghost_layers,
        clips,
        sample_rate,
        cursor: 0,
        last_clip_frames: 0,
        latency_frames: source_latency,
    })
}

pub(crate) fn arrangement_session_voice_state_reservation(
    project: &ProjectIr,
    sample_rate: u32,
) -> Result<usize> {
    let arrangement = project
        .arrangements
        .get(&project.roots.arrangement)
        .ok_or_else(|| EngineError::new("INVALID_IR", "arrangement root is missing"))?;
    let tempo = compile_tempo_map(project)?;
    let placements = crate::ir::arrangement::layout(project)?;
    let ghost_frames = arrangement_duration_frames(project, sample_rate)?;
    let mut total = 0_usize;
    let mut scheduled_patterns = BTreeSet::new();
    for item in &arrangement.items {
        let crate::ir::types::ArrangementItemIr::Section {
            section,
            instance_id,
            local_overrides,
            ..
        } = item
        else {
            continue;
        };
        let effective = local_overrides
            .first()
            .map(|value| value.replacement_section.as_str())
            .unwrap_or(section.as_str());
        let definition = project
            .sections
            .get(effective)
            .ok_or_else(|| EngineError::new("INVALID_IR", "effective section is missing"))?;
        for source in &definition.sources {
            scheduled_patterns.insert(source.source.pattern.as_str());
            let voices = instrument_voice_state_reservation(
                project,
                &source.source,
                &tempo,
                sample_rate,
                PlayablePlacement::Section {
                    instance_id,
                    offset: placements[instance_id].start,
                    length: parse_beat(
                        &definition.length_beats.numerator,
                        &definition.length_beats.denominator,
                    )?,
                    cycle: parse_beat(
                        &source.cycle_beats.numerator,
                        &source.cycle_beats.denominator,
                    )?,
                },
            )?;
            total = total.checked_add(voices).ok_or_else(|| {
                EngineError::new("RESOURCE_LIMIT", "arrangement voice extent is too large")
            })?;
        }
    }
    let mut ghost_patterns = BTreeSet::new();
    for bus in project.buses.values() {
        let Some(duck) = bus.duck.as_ref() else {
            continue;
        };
        let DuckSourceIr::GhostPattern { sources } = &duck.source else {
            continue;
        };
        for source in sources {
            if scheduled_patterns.contains(source.source.pattern.as_str())
                || !ghost_patterns.insert(source.source.pattern.as_str())
            {
                continue;
            }
            let voices = instrument_voice_state_reservation(
                project,
                &source.source,
                &tempo,
                sample_rate,
                PlayablePlacement::Ghost {
                    cycle: parse_beat(
                        &source.cycle_beats.numerator,
                        &source.cycle_beats.denominator,
                    )?,
                    frames: ghost_frames,
                },
            )?;
            total = total.checked_add(voices).ok_or_else(|| {
                EngineError::new("RESOURCE_LIMIT", "arrangement voice extent is too large")
            })?;
        }
    }
    Ok(total)
}

pub(crate) fn arrangement_duration_frames(project: &ProjectIr, sample_rate: u32) -> Result<usize> {
    let arrangement = project
        .standalone
        .arrangement
        .as_ref()
        .ok_or_else(|| EngineError::new("INVALID_IR", "arrangement source lacks metadata"))?;
    let beat = parse_beat(
        &arrangement.duration_beats.numerator,
        &arrangement.duration_beats.denominator,
    )?;
    let musical_frames = compile_tempo_map(project)?
        .frame_at(beat, sample_rate)
        .map_err(schedule_error)?;
    let duration_seconds =
        musical_frames as f64 / f64::from(sample_rate) + arrangement.tail_seconds;
    round_ties_even(duration_seconds * f64::from(sample_rate))?
        .try_into()
        .map_err(|_| EngineError::new("RESOURCE_LIMIT", "arrangement duration is too large"))
}

fn render_arrangement(
    project: &ProjectIr,
    sample_rate: u32,
    frames: usize,
    seed: i64,
    object_cache: &mut CacheContext<'_>,
) -> Result<ArrangementAudio> {
    audit::record_timeline(frames);
    #[cfg(test)]
    ARRANGEMENT_EXECUTED_FRAMES.set(ARRANGEMENT_EXECUTED_FRAMES.get() + frames);
    // Whole-domain rendering needs only source taps named by routes or duck
    // detectors. The arrangement sum still renders every layer and clip in
    // exactly the same order. Retained block callers may request all taps.
    let mut playable_taps_needed = BTreeSet::new();
    let mut clip_taps_needed = BTreeSet::new();
    for bus in project.buses.values() {
        for input in &bus.inputs {
            match input {
                BusInputIr::Playable { patterns } => {
                    playable_taps_needed.extend(patterns.iter().cloned())
                }
                BusInputIr::Clip { clip } => {
                    clip_taps_needed.insert(clip.clone());
                }
                _ => {}
            }
        }
        if let Some(duck) = bus.duck.as_ref() {
            match &duck.source {
                DuckSourceIr::PlacedPattern { patterns } => {
                    playable_taps_needed.extend(patterns.iter().cloned())
                }
                DuckSourceIr::GhostPattern { sources } => playable_taps_needed
                    .extend(sources.iter().map(|source| source.source.pattern.clone())),
                DuckSourceIr::Bus { .. } => {}
            }
        }
    }
    let mut session = open_arrangement_execution(project, sample_rate, seed, object_cache)?;
    let ArrangementSessionBlock {
        sum,
        playable_taps,
        clip_taps,
    } = session.advance_with_selected_taps(
        frames,
        SourceTapSelection::Selected(&playable_taps_needed),
        SourceTapSelection::Selected(&clip_taps_needed),
        None,
    )?;
    Ok(ArrangementAudio {
        sum,
        playable_taps,
        clip_taps,
    })
}

// The ordinary timeline owns its mixing buffers across processing calls.
// Arrangement and ghost layers process sequentially and share this workspace.
struct PlayableScratch {
    block: AudioBlock,
    tap_block: AudioBlock,
    sources: source_batch::Workspace,
}

impl PlayableScratch {
    fn new(layers: usize) -> Result<Self> {
        if layers >= 2 && super::workers::count() > 1 {
            super::workers::prepare()?;
        }
        Ok(Self {
            block: AudioBlock::new(),
            tap_block: AudioBlock::new(),
            sources: source_batch::Workspace::new(layers),
        })
    }
}

// The bounded render walk keeps source selection and listening gains explicit
// alongside its frame range, sample rate and persistent scratch/layer owners.
#[allow(clippy::too_many_arguments)]
fn render_playable_layers_range(
    scratch: &mut PlayableScratch,
    layers: &mut [PlayableLayer],
    sample_rate: u32,
    start_frame: usize,
    end_frame: usize,
    selection: SourceTapSelection<'_>,
    ghost: bool,
    gains: Option<&BTreeMap<String, AuditionGain>>,
) -> Result<(DecodedAudio, BTreeMap<String, DecodedAudio>)> {
    if end_frame < start_frame {
        return Err(EngineError::new(
            "INVALID_TIME_RANGE",
            "playable session end precedes its cursor",
        ));
    }
    let frames = end_frame - start_frame;
    let mut audio = empty_audio(sample_rate, frames);
    let mut taps = BTreeMap::new();
    for layer in layers.iter() {
        if selection.contains(&layer.tap_id) {
            taps.entry(layer.tap_id.clone())
                .or_insert_with(|| empty_audio(sample_rate, frames));
        }
    }
    let PlayableScratch {
        block,
        tap_block,
        sources,
    } = scratch;
    let mut frame = start_frame;
    while frame < end_frame {
        // Every layer's events due at this frame are applied before any audio
        // is rendered for it, so a NoteOn and the choke it causes land on the
        // same sample regardless of which layer they came from.
        apply_due_events(layers, frame as u64)?;
        if crate::render::audit::enabled() {
            let active = layers
                .iter()
                .map(|layer| {
                    (0..layer.allocator.max_voices())
                        .filter(|&slot| layer.program.slot_is_active(slot))
                        .count()
                })
                .sum();
            crate::render::audit::record_voice_population(active, ghost);
        }
        let source_end = layers
            .iter()
            .filter_map(|layer| layer.program.source_end())
            .filter(|end| *end > frame)
            .min();
        let until_event = layers
            .iter()
            .filter_map(|layer| {
                layer
                    .next_event_frame()
                    .filter(|next| layer.event_end().is_none_or(|end| *next < end as u64))
            })
            .min()
            .map(|next| next.saturating_sub(frame as u64) as usize)
            .unwrap_or(end_frame - frame);
        let chunk = (end_frame - frame)
            .min(crate::audio::buffer::BLOCK_SIZE)
            .min(until_event)
            .min(
                source_end
                    .filter(|end| *end > frame)
                    .map_or(usize::MAX, |end| end - frame),
            );
        if chunk == 0 {
            continue;
        }
        let parallel = sources.render_if_parallel(layers, chunk, frame as u64)?;
        block.clear(chunk);
        // `render_add` accumulates into the block without clearing it, so the
        // layers sum in place, each scaled by its own declared gain. Summing is
        // deliberately unnormalized; gain staging belongs to the author.
        for (index, layer) in layers.iter_mut().enumerate() {
            // Preserve event/allocator clocks but avoid per-frame synthesis,
            // envelope evaluation and tap summation for proven silent layers.
            if if parallel {
                sources.outputs[index].silent
            } else {
                layer.program.advance_silent(chunk, frame as u64)
            } {
                continue;
            }
            let prepared = parallel.then_some(&sources.outputs[index].audio);
            if let Some(audition) = gains
                .and_then(|gains| gains.get(&layer.tap_id))
                .filter(|gain| !gain.is_neutral(frame))
            {
                tap_block.clear(chunk);
                source_batch::add(layer, tap_block, None, chunk, frame as u64, prepared)?;
                let output_offset = frame - start_frame;
                for offset in 0..chunk {
                    let envelope = layer
                        .output_envelope
                        .as_ref()
                        .map_or(1.0, |envelope| envelope.gain(frame + offset));
                    let scale = audition.at(frame + offset);
                    let left = (tap_block.left[offset] * envelope) * scale;
                    let right = (tap_block.right[offset] * envelope) * scale;
                    block.left[offset] += left;
                    block.right[offset] += right;
                    if let Some(tap) = taps.get_mut(&layer.tap_id) {
                        tap.data[0][output_offset + offset] += left;
                        tap.data[1][output_offset + offset] += right;
                    }
                }
            } else if layer.output_envelope.is_some() {
                tap_block.clear(chunk);
                source_batch::add(layer, tap_block, None, chunk, frame as u64, prepared)?;
                let output_offset = frame - start_frame;
                for offset in 0..chunk {
                    let scale = layer.output_envelope.as_ref().unwrap().gain(frame + offset);
                    let left = tap_block.left[offset] * scale;
                    let right = tap_block.right[offset] * scale;
                    block.left[offset] += left;
                    block.right[offset] += right;
                    if let Some(tap) = taps.get_mut(&layer.tap_id) {
                        tap.data[0][output_offset + offset] += left;
                        tap.data[1][output_offset + offset] += right;
                    }
                }
            } else if let Some(tap) = taps.get_mut(&layer.tap_id) {
                tap_block.clear(chunk);
                source_batch::add(layer, block, Some(tap_block), chunk, frame as u64, prepared)?;
                let output_offset = frame - start_frame;
                for offset in 0..chunk {
                    tap.data[0][output_offset + offset] += tap_block.left[offset];
                    tap.data[1][output_offset + offset] += tap_block.right[offset];
                }
            } else {
                source_batch::add(layer, block, None, chunk, frame as u64, prepared)?;
            }
        }
        let output_offset = frame - start_frame;
        audio.data[0][output_offset..output_offset + chunk].copy_from_slice(&block.left[..chunk]);
        audio.data[1][output_offset..output_offset + chunk].copy_from_slice(&block.right[..chunk]);
        for layer in layers.iter_mut() {
            for slot in 0..layer.allocator.max_voices() {
                if let Some(level) = layer.program.slot_detector_level(slot) {
                    layer.allocator.set_detector_level(slot, level);
                }
            }
            retire_finished_slots(layer);
        }
        frame += chunk;
    }
    Ok((audio, taps))
}

/// Applies every layer's events scheduled at `frame`.
///
/// A NoteOn chokes every layer sharing its choke group, not just its own, so a
/// closed hat silences an open hat voiced by a different instrument. The choke
/// groups are therefore collected from *all* events due at this frame before
/// any of them is applied -- scanning only each layer's first due event would
/// miss a NoteOn that follows a NoteOff in the same layer at the same frame,
/// which is exactly the ordering `EventKind` imposes. Covered by
/// `a_noteon_sharing_a_frame_with_a_noteoff_still_chokes`. Chokes are then applied
/// before any NoteOn allocates, so a note never chokes itself.
/// Retires every allocator slot whose voice has stopped sounding.
fn retire_finished_slots(layer: &mut PlayableLayer) {
    for slot in 0..layer.allocator.max_voices() {
        if layer.allocator.state(slot).is_some() && !layer.program.slot_is_active(slot) {
            layer.allocator.retire(slot);
        }
    }
}

fn apply_due_events(layers: &mut [PlayableLayer], frame: u64) -> Result<()> {
    let mut choked = Vec::<ChokeGroupId>::new();
    let mut any_due = false;
    for layer in layers.iter() {
        if layer.event_end().is_some_and(|end| frame >= end as u64) {
            continue;
        }
        for event in &layer.timed[layer.event_index..] {
            if event.frame != frame {
                break;
            }
            any_due = true;
            if event.kind == EventKind::NoteOn
                && let Some(group) = &layer.choke_group
                && !choked.contains(group)
            {
                choked.push(group.clone());
            }
        }
    }
    if !any_due {
        return Ok(());
    }
    for layer in layers.iter_mut() {
        if layer.event_end().is_some_and(|end| frame >= end as u64) {
            continue;
        }
        let Some(group) = layer.choke_group.clone() else {
            continue;
        };
        if choked.contains(&group) {
            layer.allocator.release_choke_group(&group);
            layer.program.choke(0.003, frame)?;
        }
    }
    for layer in layers.iter_mut() {
        if layer.event_end().is_some_and(|end| frame >= end as u64) {
            continue;
        }
        while layer.next_event_frame() == Some(frame) {
            let event = layer.timed[layer.event_index].clone();
            let values = layer
                .values
                .get(event.event_id.as_str())
                .ok_or_else(|| EngineError::new("INVALID_IR", "scheduled event lacks source note"))?
                .clone();
            match event.kind {
                EventKind::NoteOff => {
                    if layer.program.note_off(event.event_id.as_str(), frame) {
                        layer.allocator.note_off(&event.event_id);
                    }
                }
                EventKind::NoteOn => {
                    // `EventKind` orders NoteOff before NoteOn on a frame, so a
                    // voice released here may already have finished -- with no
                    // amplitude release it is silent immediately. Slots are
                    // otherwise only retired after a rendered chunk, which is
                    // too late: a strict `steal: "none"` monophonic line would
                    // report overflow against a voice that is no longer
                    // sounding. Sync the allocator with the voice pool first. A
                    // voice that really is still sounding stays active, so
                    // genuine overflow is still reported.
                    retire_finished_slots(layer);
                    let start = VoiceStart {
                        note_id: event.event_id.clone(),
                        onset_frame: frame,
                        choke_group: layer.choke_group.clone(),
                    };
                    match layer.allocator.allocate(start) {
                        crate::scheduler::AllocationOutcome::Allocated(allocation) => {
                            layer.program.reuse_slot(
                                allocation.slot,
                                NoteBinding {
                                    note_id: values.id.clone(),
                                    frequency_hz: values.frequency_hz,
                                    velocity: values.velocity,
                                    gate: values.gate as f32,
                                    random_seed: values.random_seed,
                                    parameters: values.parameters.clone(),
                                },
                                frame,
                            )?;
                        }
                        crate::scheduler::AllocationOutcome::Overflow => {
                            return Err(EngineError::new(
                                "VOICE_OVERFLOW",
                                "instrument polyphony exhausted with steal: none",
                            ));
                        }
                    }
                }
                _ => {}
            }
            layer.event_index += 1;
        }
    }
    Ok(())
}

fn materialization_frames(record: &MaterializationIr, sample_rate: u32) -> Result<(usize, usize)> {
    let source_frames = round_ties_even(record.duration_ms * 0.001 * f64::from(sample_rate))?
        .try_into()
        .map_err(|_| EngineError::new("RESOURCE_LIMIT", "materialization source is too large"))?;
    let total_frames =
        round_ties_even((record.duration_ms + record.tail_ms) * 0.001 * f64::from(sample_rate))?
            .try_into()
            .map_err(|_| {
                EngineError::new("RESOURCE_LIMIT", "materialization extent is too large")
            })?;
    Ok((source_frames, total_frames))
}

fn materialization_dependencies(
    project: &ProjectIr,
    graph: &crate::ir::types::GraphIr,
) -> Result<(BTreeMap<String, String>, BTreeMap<String, String>)> {
    fn visit(
        project: &ProjectIr,
        graph: &crate::ir::types::GraphIr,
        visiting: &mut BTreeSet<String>,
        assets: &mut BTreeMap<String, String>,
        graphs: &mut BTreeMap<String, String>,
    ) -> Result<()> {
        if !visiting.insert(graph.id.clone()) {
            return Err(EngineError::new(
                "INVALID_ROUTE_CYCLE",
                "materialization asset dependencies contain a cycle",
            ));
        }
        if visiting.len() > 64 {
            return Err(EngineError::new(
                "RESOURCE_LIMIT",
                "materialization asset dependency depth exceeds 64",
            ));
        }
        for node in graph.nodes.values() {
            let mut references = Vec::new();
            let mut children = Vec::new();
            match node.kind.as_str() {
                "convolve" => references.push(
                    node.parameters
                        .get("impulse")
                        .ok_or_else(|| {
                            EngineError::new("INVALID_IR", "convolution impulse is missing")
                        })?
                        .clone(),
                ),
                "sample-player" => references.push(node.parameters.clone()),
                "voice-sample-player" => {
                    for source in SampleTemplate::parse(&node.parameters)?.sources {
                        match source {
                            SampleSource::Buffer(reference) => references.push(reference),
                            SampleSource::Materialization(id) => children.push(id),
                        }
                    }
                }
                "materialization-player" => {
                    children.push(string_param(&node.parameters, "materialization")?.to_owned())
                }
                _ => {}
            }
            for reference in references {
                let name = string_param(&reference, "logicalName")?;
                let asset = project.assets.get(name).ok_or_else(|| {
                    EngineError::new("MISSING_SAMPLE", format!("missing asset: {name}"))
                })?;
                assets.insert(name.to_owned(), asset.pcm_hash.clone());
            }
            for id in children {
                let record = project.materializations.get(&id).ok_or_else(|| {
                    EngineError::new("INVALID_IR", "sample materialization is missing")
                })?;
                let child = project.dsp_graphs.get(&record.graph).ok_or_else(|| {
                    EngineError::new("INVALID_IR", "sample materialization graph is missing")
                })?;
                graphs.insert(id, child.nodes[&child.root].structural_hash.clone());
                visit(project, child, visiting, assets, graphs)?;
            }
        }
        visiting.remove(&graph.id);
        Ok(())
    }
    let mut assets = BTreeMap::new();
    let mut graphs = BTreeMap::new();
    visit(
        project,
        graph,
        &mut BTreeSet::new(),
        &mut assets,
        &mut graphs,
    )?;
    Ok((assets, graphs))
}

fn materialization_identity(
    project: &ProjectIr,
    record: &MaterializationIr,
    graph: &crate::ir::types::GraphIr,
    resolved_seed: i64,
    sample_rate: u32,
    schema: &str,
    profile_hash: &str,
) -> Result<Value> {
    let voice_random_stream = if record.kind == "instrument" {
        let instrument_id = record.instrument.as_str().ok_or_else(|| {
            EngineError::new(
                "INVALID_IR",
                "instrument materialization lacks its instrument",
            )
        })?;
        let instrument = project.instruments.get(instrument_id).ok_or_else(|| {
            EngineError::new("INVALID_IR", "materialized instrument record is missing")
        })?;
        instrument
            .random_stream_id
            .as_deref()
            .unwrap_or(&graph.nodes[&graph.root].structural_hash)
    } else {
        ""
    };
    let (asset_dependencies, graph_dependencies) = materialization_dependencies(project, graph)?;
    let asset_pcm_hashes = asset_dependencies
        .values()
        .cloned()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect::<Vec<_>>();
    Ok(json!({
        "materializationIdentityVersion": "4",
        "kind": "materialization",
        "templateKind": record.kind,
        "schemaVersion": schema,
        "resolvedGraphHash": graph.nodes[&graph.root].structural_hash,
        "noteHz": record.note_hz,
        "velocity": record.velocity,
        "parameters": record.parameters,
        "voiceRandomStream": if record.kind == "instrument" { Value::String(voice_random_stream.to_owned()) } else { Value::Null },
        "durationMs": record.duration_ms,
        "tailMs": record.tail_ms,
        "resolvedSeed": resolved_seed,
        "sampleRate": sample_rate,
        "engineProfileHash": profile_hash,
        "assetPcmHashes": asset_pcm_hashes,
        "graphDependencies": graph_dependencies,
    }))
}

struct MaterializationObjectSpec {
    materialization_hash: String,
    template_kind: String,
    resolved_graph_hash: String,
    note_hz: Value,
    velocity: Value,
    parameters: Value,
    voice_random_stream: Value,
    duration_ms: f64,
    tail_ms: f64,
    resolved_seed: i64,
    engine_profile_hash: String,
    sample_rate: u32,
    source_frames: usize,
    total_frames: usize,
    asset_pcm_hashes: Vec<String>,
    asset_logical_names: Vec<String>,
    graph_dependencies: BTreeMap<String, String>,
}

fn materialization_spec(
    project: &ProjectIr,
    node: &crate::ir::types::NodeIr,
    sample_rate: u32,
    root_seed: i64,
    schema: &str,
    profile_hash: &str,
) -> Result<MaterializationObjectSpec> {
    materialization_spec_by_id(
        project,
        string_param(&node.parameters, "materialization")?,
        sample_rate,
        root_seed,
        schema,
        profile_hash,
    )
}

fn materialization_spec_by_id(
    project: &ProjectIr,
    materialization_id: &str,
    sample_rate: u32,
    root_seed: i64,
    schema: &str,
    profile_hash: &str,
) -> Result<MaterializationObjectSpec> {
    let record = project
        .materializations
        .get(materialization_id)
        .ok_or_else(|| {
            EngineError::new("INVALID_IR", "materialization player record is missing")
        })?;
    let graph = project
        .dsp_graphs
        .get(&record.graph)
        .ok_or_else(|| EngineError::new("INVALID_IR", "materialization child graph is missing"))?;
    let resolved_seed = record.seed.as_i64().unwrap_or(root_seed);
    let identity = materialization_identity(
        project,
        record,
        graph,
        resolved_seed,
        sample_rate,
        schema,
        profile_hash,
    )?;
    let (source_frames, total_frames) = materialization_frames(record, sample_rate)?;
    let (asset_dependencies, graph_dependencies) = materialization_dependencies(project, graph)?;
    let asset_pcm_hashes = asset_dependencies
        .values()
        .cloned()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect::<Vec<_>>();
    Ok(MaterializationObjectSpec {
        materialization_hash: sha256_prefixed(canonical_json(&identity)?.as_bytes()),
        template_kind: record.kind.clone(),
        resolved_graph_hash: graph.nodes[&graph.root].structural_hash.clone(),
        note_hz: record.note_hz.clone(),
        velocity: record.velocity.clone(),
        parameters: record.parameters.clone(),
        voice_random_stream: if record.kind == "instrument" {
            let instrument_id = record.instrument.as_str().ok_or_else(|| {
                EngineError::new(
                    "INVALID_IR",
                    "instrument materialization lacks its instrument",
                )
            })?;
            let instrument = project.instruments.get(instrument_id).ok_or_else(|| {
                EngineError::new("INVALID_IR", "materialized instrument record is missing")
            })?;
            Value::String(
                instrument
                    .random_stream_id
                    .clone()
                    .unwrap_or_else(|| graph.nodes[&graph.root].structural_hash.clone()),
            )
        } else {
            Value::Null
        },
        duration_ms: record.duration_ms,
        tail_ms: record.tail_ms,
        resolved_seed,
        engine_profile_hash: profile_hash.to_owned(),
        sample_rate,
        source_frames,
        total_frames,
        asset_pcm_hashes,
        asset_logical_names: asset_dependencies.into_keys().collect(),
        graph_dependencies,
    })
}

fn materialization_manifest(spec: &MaterializationObjectSpec, pcm_hash: &str) -> Result<Vec<u8>> {
    let byte_length = spec
        .total_frames
        .checked_mul(2)
        .and_then(|samples| samples.checked_mul(4))
        .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "materialization PCM is too large"))?;
    Ok(format!(
        "{}\n",
        canonical_json(&json!({
            "schemaVersion": "4",
            "kind": "materialization",
            "materializationIdentityVersion": "4",
            "materializationHash": spec.materialization_hash,
            "templateKind": spec.template_kind,
            "resolvedGraphHash": spec.resolved_graph_hash,
            "noteHz": spec.note_hz,
            "velocity": spec.velocity,
            "parameters": spec.parameters,
            "voiceRandomStream": spec.voice_random_stream,
            "resolvedSeed": spec.resolved_seed,
            "engineProfileHash": spec.engine_profile_hash,
            "sampleRate": spec.sample_rate,
            "channels": 2,
            "sourceFrames": spec.source_frames,
            "frames": spec.total_frames,
            "durationMs": spec.duration_ms,
            "tailMs": spec.tail_ms,
            "byteLength": byte_length,
            "pcmHash": pcm_hash,
            "assetPcmHashes": spec.asset_pcm_hashes,
            "graphDependencies": spec.graph_dependencies,
        }))?
    )
    .into_bytes())
}

fn validate_materialization_object(
    object: &MaterializationObject,
    spec: &MaterializationObjectSpec,
) -> std::result::Result<DecodedAudio, String> {
    let validate = || -> Result<DecodedAudio> {
        let audio = decode_planar_pcm(&object.pcm, 2, spec.sample_rate, spec.total_frames)?;
        let pcm_hash = hash_pcm(&audio);
        if sha256_prefixed(&object.pcm) != pcm_hash {
            return Err(EngineError::new(
                "CACHE_CORRUPT",
                "materialization PCM bytes do not match their content hash",
            ));
        }
        let expected = materialization_manifest(spec, &pcm_hash)?;
        if object.manifest != expected {
            return Err(EngineError::new(
                "CACHE_CORRUPT",
                "materialization manifest does not match its resolved template",
            ));
        }
        Ok(audio)
    };
    validate().map_err(|error| format!("{}: {}", error.code, error.message))
}

fn prepare_materialization_by_id(
    project: &ProjectIr,
    materialization_id: &str,
    sample_rate: u32,
    root_seed: i64,
    object_cache: &mut CacheContext<'_>,
) -> Result<DecodedAudio> {
    let record = project
        .materializations
        .get(materialization_id)
        .ok_or_else(|| {
            EngineError::new("INVALID_IR", "materialization player record is missing")
        })?;
    let graph = project
        .dsp_graphs
        .get(&record.graph)
        .ok_or_else(|| EngineError::new("INVALID_IR", "materialization child graph is missing"))?;
    let object_spec = materialization_spec_by_id(
        project,
        materialization_id,
        sample_rate,
        root_seed,
        object_cache.schema(),
        object_cache.profile_hash(),
    )?;
    // Materialization may run while the outer duration is being resolved.
    // Admit the child's complete history before cache lookup or native rendering.
    crate::dsp::stochastic_admission::project(project, sample_rate, object_spec.total_frames)?;
    let resolved_seed = object_spec.resolved_seed;
    let guard = if object_cache.materializations_read_only {
        None
    } else {
        Some(object_cache.materialization_guard(&object_spec.materialization_hash)?)
    };
    let key = guard.as_ref().map_or_else(
        || format!("materialization:{}", object_spec.materialization_hash),
        |guard| guard.cache_key(),
    );
    let source_frames = object_spec.source_frames;
    let total_frames = object_spec.total_frames;
    let lookup = match &guard {
        Some(guard) => guard.lookup()?,
        None => read_materialization(
            object_cache.artifact_root(),
            object_cache.schema(),
            object_cache.profile_hash(),
            &object_spec.materialization_hash,
        )?,
    };
    match lookup {
        Lookup::Hit(object) => match validate_materialization_object(&object, &object_spec) {
            Ok(audio) => {
                object_cache.report.hit(key);
                return Ok(audio);
            }
            Err(reason) => {
                if let Some(guard) = &guard {
                    let quarantine = guard.quarantine(&reason)?;
                    object_cache.report.corrupt(&key, reason, &quarantine);
                } else {
                    object_cache.report.miss(key.clone());
                }
            }
        },
        Lookup::Corrupt(reason) => {
            if let Some(guard) = &guard {
                let quarantine = guard.quarantine(&reason)?;
                object_cache.report.corrupt(&key, reason, &quarantine);
            } else {
                object_cache.report.miss(key.clone());
            }
        }
        Lookup::Miss => object_cache.report.miss(key),
    }

    #[cfg(test)]
    MATERIALIZATION_EXECUTIONS.set(MATERIALIZATION_EXECUTIONS.get() + 1);
    let audio = if record.kind == "instrument" {
        render_instrument_materialization(
            project,
            record,
            graph,
            sample_rate,
            resolved_seed,
            source_frames,
            total_frames,
            object_cache,
        )?
    } else {
        let plan = compile_plan(graph, &record.root)?;
        let processors = prepare_processors(
            &plan,
            project,
            sample_rate,
            resolved_seed,
            object_cache,
            source_frames,
        )?;
        runtime::execute(&plan, processors, sample_rate, total_frames, source_frames)?
    };
    if let Some(guard) = guard {
        let pcm = encode_planar_pcm(&audio);
        let pcm_hash = hash_pcm(&audio);
        let manifest = materialization_manifest(&object_spec, &pcm_hash)?;
        guard.publish(&MaterializationObject { pcm, manifest })?;
    }
    Ok(audio)
}

// Materialization owns both finite boundaries and the shared preparation context.
#[allow(clippy::too_many_arguments)]
fn render_instrument_materialization(
    project: &ProjectIr,
    record: &MaterializationIr,
    graph: &crate::ir::types::GraphIr,
    sample_rate: u32,
    resolved_seed: i64,
    source_frames: usize,
    total_frames: usize,
    object_cache: &mut CacheContext<'_>,
) -> Result<DecodedAudio> {
    let instrument_id = record.instrument.as_str().ok_or_else(|| {
        EngineError::new(
            "INVALID_IR",
            "instrument materialization lacks its instrument",
        )
    })?;
    let instrument = project.instruments.get(instrument_id).ok_or_else(|| {
        EngineError::new("INVALID_IR", "materialized instrument record is missing")
    })?;
    let template = compile_voice_template(graph, instrument)?;
    let note_id = Arc::<str>::from("materialization-note");
    let stream = instrument
        .random_stream_id
        .as_deref()
        .unwrap_or(&graph.nodes[&graph.root].structural_hash);
    let namespace = format!("{resolved_seed}:{stream}");
    let parameter_object = record
        .parameters
        .get("values")
        .and_then(Value::as_object)
        .ok_or_else(|| {
            EngineError::new(
                "INVALID_IR",
                "instrument materialization lacks parameter values",
            )
        })?;
    let mut parameters = parameter_object
        .iter()
        .map(|(name, value)| {
            crate::value::unit_or_number(value)
                .filter(|number| number.is_finite())
                .map(|number| (Arc::<str>::from(name.as_str()), number))
                .ok_or_else(|| {
                    EngineError::new(
                        "INVALID_UNIT_VALUE",
                        "materialized parameter binding must be a finite value",
                    )
                })
        })
        .collect::<Result<Vec<_>>>()?;
    parameters.sort_unstable_by(|left, right| left.0.cmp(&right.0));
    let binding = NoteBinding {
        note_id: note_id.clone(),
        frequency_hz: record.note_hz.as_f64().unwrap_or(440.0) as f32,
        velocity: record.velocity.as_f64().ok_or_else(|| {
            EngineError::new("INVALID_IR", "instrument materialization lacks velocity")
        })? as f32,
        gate: 1.0,
        random_seed: stable_voice_seed(&namespace, &note_id),
        parameters: Arc::from(parameters),
    };
    let mut program = match template {
        VoiceTemplate::Synth(spec) => InstrumentProgram::new(spec, 1, sample_rate, resolved_seed)?,
        VoiceTemplate::Sample(spec) => prepare_sample_program(
            project,
            &spec,
            &graph.nodes[&graph.root].structural_hash,
            1,
            sample_rate,
            resolved_seed,
            None,
            vec![SampleNote {
                binding: binding.clone(),
                start_frame: 0,
                note_off_frame: source_frames,
                source_index: 0,
                pitched: !record.note_hz.is_null(),
            }],
            object_cache,
        )?,
    };
    let latency = program.latency_frames();
    program.configure_timing(latency, total_frames)?;
    let processing_frames = total_frames.checked_add(latency).ok_or_else(|| {
        EngineError::new(
            "RESOURCE_LIMIT",
            "instrument materialization extent is too large",
        )
    })?;
    program.reuse_slot(0, binding, 0)?;

    let mut output = DecodedAudio {
        channels: 2,
        sample_rate,
        data: vec![vec![0.0; processing_frames], vec![0.0; processing_frames]],
    };
    let mut block = AudioBlock::new();
    let mut frame = 0_usize;
    let mut released = false;
    while frame < processing_frames {
        if !released && frame == source_frames {
            program.note_off(&note_id, frame as u64);
            released = true;
        }
        let mut frames = (processing_frames - frame).min(block.left.len());
        if !released && frame < source_frames && frame + frames > source_frames {
            frames = source_frames - frame;
        }
        block.clear(frames);
        program.render_add(&mut block, frames, 1.0, frame as u64)?;
        output.data[0][frame..frame + frames].copy_from_slice(&block.left[..frames]);
        output.data[1][frame..frame + frames].copy_from_slice(&block.right[..frames]);
        frame += frames;
    }
    for channel in &mut output.data {
        channel.drain(..latency);
    }
    Ok(output)
}

fn prepare_processors(
    plan: &ExecutionPlan,
    project: &ProjectIr,
    sample_rate: u32,
    seed: i64,
    object_cache: &mut CacheContext<'_>,
    source_end: usize,
) -> Result<Vec<Box<dyn Processor>>> {
    crate::dsp::graph_timing::admit_plan(plan)?;
    let delay_state = plan
        .nodes
        .iter()
        .filter(|node| node.ir.kind == "delay")
        .try_fold(0usize, |total, node| {
            total
                .checked_add(crate::dsp::delay::ring_state_bound(
                    &node.ir.parameters,
                    sample_rate,
                )?)
                .filter(|bytes| *bytes <= crate::dsp::processor::MAX_CHECKPOINT_STATE_BYTES)
                .ok_or_else(|| {
                    EngineError::new(
                        "RESOURCE_LIMIT",
                        "aggregate graph delay state exceeds 16 MiB",
                    )
                })
        })?;
    if let Some(reservation) = &mut object_cache.preparation {
        reservation.reserve(delay_state)?;
    }
    crate::dsp::stochastic_admission::Budget::default().plan(plan, sample_rate, source_end)?;
    let processors = plan
        .nodes
        .iter()
        .map(|node| {
            if node.ir.kind == "oscillator"
                && node.ir.parameters["antialias"] == true
                && node.ir.parameters["wave"] != "sine"
                && node.ir.parameters["frequency"].get("value").is_some()
                && let Some(reservation) = &mut object_cache.preparation
            {
                // Fixed-frequency graph harmonics own at most 4096 immutable
                // weights. Reserve before construction, including materializations.
                reservation.reserve(4096 * std::mem::size_of::<f64>())?;
            }
            let shared_audio = match node.ir.kind.as_str() {
                "sample-player" => Some(prepare_sample_player(
                    object_cache,
                    project,
                    &node.ir,
                    sample_rate,
                )?),
                "materialization-player" => Some(
                    prepare_sample_source(
                        project,
                        &SampleSource::Materialization(
                            string_param(&node.ir.parameters, "materialization")?.to_owned(),
                        ),
                        sample_rate,
                        seed,
                        object_cache,
                    )?
                    .0,
                ),
                _ => None,
            };
            if let Some(audio) = shared_audio {
                return Ok(
                    Box::new(crate::dsp::sample_player::SamplePlayer::shared(audio))
                        as Box<dyn Processor>,
                );
            }
            let sample_audio = match node.ir.kind.as_str() {
                "convolve" => Some(prepare_buffer_reference(
                    object_cache,
                    project,
                    node.ir.parameters.get("impulse").ok_or_else(|| {
                        EngineError::new("INVALID_IR", "convolution impulse is missing")
                    })?,
                    sample_rate,
                )?),
                _ => None,
            };
            factory::create(&node.ir, sample_rate, seed, sample_audio)
        })
        .collect::<Result<Vec<_>>>()?;
    crate::dsp::graph_timing::prepare(plan, processors, source_end)
}

pub(crate) fn prepare_graph_execution(
    plan: ExecutionPlan,
    project: &ProjectIr,
    sample_rate: u32,
    seed: i64,
    source_active_end_frame: usize,
    object_cache: &mut CacheContext<'_>,
) -> Result<runtime::RetainedGraphExecution> {
    if let Some(reservation) = &mut object_cache.preparation {
        let mut bytes = crate::dsp::graph_timing::workspace_bytes_bound(&plan)?;
        for node in &plan.nodes {
            // The retained execution plan and processor-owned parsed controls.
            bytes = super::preparation::add(
                bytes,
                super::preparation::multiply(super::preparation::node_bytes(&node.ir)?, 2)?,
            )?;
        }
        reservation.reserve(bytes)?;
    }
    let processors = prepare_processors(
        &plan,
        project,
        sample_rate,
        seed,
        object_cache,
        source_active_end_frame,
    )?;
    runtime::RetainedGraphExecution::new(plan, processors, sample_rate, source_active_end_frame)
}

#[derive(Clone)]
struct RenderedBus {
    pre_fader: Option<DecodedAudio>,
    post_fader: DecodedAudio,
    direct_inputs: Vec<DecodedAudio>,
    input_latency_frames: usize,
    latency_frames: usize,
    tail_frames: usize,
}

#[cfg(test)]
struct RoutedAudio {
    audio: DecodedAudio,
    latency_frames: usize,
    tail_frames: usize,
}

/// Executes the dependency-ordered route plan with the ordinary whole-domain
/// effect algorithms. In particular, every limiter completes before this
/// node's post-limiter audio can reach a nonlinear successor, send, or duck
/// detector.
#[allow(clippy::too_many_arguments)] // Explicit render seed accompanies the existing route/timing context.
fn render_authored_route_plan(
    seed: i64,
    project: &ProjectIr,
    sources: &ArrangementAudio,
    bus_id: &str,
    sample_rate: u32,
    frames: usize,
    source_active_frames: usize,
    capture_analysis: bool,
) -> Result<(RenderedBus, BTreeMap<String, RenderedBus>)> {
    let plan = AuthoredRoutePlan::compile(project, bus_id)?;
    let route_uses_delay = plan.nodes.iter().any(|node| {
        node.chain.iter().any(|effect_id| {
            project
                .effects
                .get(effect_id)
                .is_some_and(|effect| matches!(effect, EffectIr::Delay(_)))
        })
    });
    let tempo_bpm = route_uses_delay
        .then(|| constant_tempo_bpm(project))
        .transpose()?
        .flatten();
    let timings = plan.timings(project, sample_rate, source_active_frames, tempo_bpm)?;
    // Only analysis publication owns every bus and aligned direct input. Ordinary
    // rendering borrows unchanged inputs and drops buses after their last audio
    // or detector consumer; pre-fader sends explicitly keep the required tap.
    let mut last_use: Vec<usize> = (0..plan.nodes.len()).collect();
    let mut keep_pre_fader = vec![capture_analysis; plan.nodes.len()];
    for (index, node) in plan.nodes.iter().enumerate() {
        for input in &node.inputs {
            match input {
                RouteInputSource::Bus(bus) => last_use[*bus] = index,
                RouteInputSource::Send { bus, pre_fader, .. } => {
                    last_use[*bus] = index;
                    keep_pre_fader[*bus] |= pre_fader;
                }
                _ => {}
            }
        }
        if let Some(duck) = &node.duck
            && let RouteDuckDetector::Bus(bus) = &duck.detector
        {
            last_use[*bus] = index;
        }
    }
    let mut release_after = vec![Vec::new(); plan.nodes.len()];
    for (bus, last) in last_use.into_iter().enumerate() {
        if bus != plan.root {
            release_after[last].push(bus);
        }
    }
    struct RouteInput<'a> {
        audio: Cow<'a, DecodedAudio>,
        latency_frames: usize,
        tail_frames: usize,
    }
    let mut rendered = Vec::<Option<RenderedBus>>::with_capacity(plan.nodes.len());
    for (index, (node, timing)) in plan.nodes.iter().zip(&timings).enumerate() {
        audit::record_bus(frames);
        let mut routed = Vec::<RouteInput>::new();
        for input in &node.inputs {
            match input {
                RouteInputSource::Arrangement => routed.push(RouteInput {
                    audio: Cow::Borrowed(&sources.sum),
                    latency_frames: timeline_source_latency_frames(project)?,
                    tail_frames: 0,
                }),
                RouteInputSource::Playable(patterns) => {
                    for pattern in patterns {
                        let tap = sources.playable_taps.get(pattern).ok_or_else(|| {
                            EngineError::new(
                                "UNPLACED_BUS_INPUT",
                                format!("missing playable tap: {pattern}"),
                            )
                        })?;
                        routed.push(RouteInput {
                            audio: Cow::Borrowed(tap),
                            latency_frames: timeline_source_latency_frames(project)?,
                            tail_frames: 0,
                        });
                    }
                }
                RouteInputSource::Clip(clip) => {
                    let tap = sources.clip_taps.get(clip).ok_or_else(|| {
                        EngineError::new("UNPLACED_BUS_INPUT", format!("missing clip tap: {clip}"))
                    })?;
                    routed.push(RouteInput {
                        audio: Cow::Borrowed(tap),
                        latency_frames: timeline_source_latency_frames(project)?,
                        tail_frames: 0,
                    });
                }
                RouteInputSource::Bus(index) => {
                    let upstream = rendered[*index].as_ref().expect("live route dependency");
                    routed.push(RouteInput {
                        audio: Cow::Borrowed(&upstream.post_fader),
                        latency_frames: upstream.latency_frames,
                        tail_frames: upstream.tail_frames,
                    });
                }
                RouteInputSource::Send {
                    bus,
                    level_db,
                    pre_fader,
                } => {
                    let upstream = rendered[*bus].as_ref().expect("live route dependency");
                    let mut tapped = if *pre_fader {
                        upstream
                            .pre_fader
                            .as_ref()
                            .expect("planned pre-fader send")
                            .clone()
                    } else {
                        upstream.post_fader.clone()
                    };
                    apply_gain_db(seed, &mut tapped, level_db, upstream.latency_frames)?;
                    routed.push(RouteInput {
                        audio: Cow::Owned(tapped),
                        latency_frames: upstream.latency_frames,
                        tail_frames: upstream.tail_frames,
                    });
                }
            }
        }
        let derived_input_latency = routed
            .iter()
            .map(|input| input.latency_frames)
            .max()
            .unwrap_or(0);
        let derived_input_tail = routed
            .iter()
            .map(|input| input.tail_frames)
            .max()
            .unwrap_or(0);
        if derived_input_latency != timing.input_latency_frames
            || derived_input_tail != timing.input_tail_frames
        {
            return Err(EngineError::new(
                "INVALID_IR",
                "ordinary route input timing differs from the authored route plan",
            ));
        }
        let mut output = empty_audio(sample_rate, frames);
        let mut direct_inputs = Vec::with_capacity(routed.len());
        for mut input in routed {
            let compensation = timing.input_latency_frames - input.latency_frames;
            if compensation != 0 {
                delay_audio(input.audio.to_mut(), compensation);
            }
            add_audio(&mut output, &input.audio)?;
            if capture_analysis {
                direct_inputs.push(input.audio.into_owned());
            }
        }
        let (chain_latency, chain_tail) = apply_effect_chain(
            seed,
            project,
            &mut output,
            &node.chain,
            timing.input_latency_frames,
            timing.input_active_end,
        )?;
        if chain_latency != timing.chain_latency_frames || chain_tail != timing.chain_tail_frames {
            return Err(EngineError::new(
                "INVALID_IR",
                "ordinary effect timing differs from the authored route plan",
            ));
        }
        if let Some(duck_plan) = &node.duck {
            let mut detector = match &duck_plan.detector {
                RouteDuckDetector::Bus(index) => {
                    let upstream = rendered[*index].as_ref().expect("live route dependency");
                    RouteInput {
                        audio: Cow::Borrowed(&upstream.post_fader),
                        latency_frames: upstream.latency_frames,
                        tail_frames: upstream.tail_frames,
                    }
                }
                RouteDuckDetector::Patterns(patterns) => {
                    let mut detector = empty_audio(sample_rate, frames);
                    for pattern in patterns {
                        let tap = sources.playable_taps.get(pattern).ok_or_else(|| {
                            EngineError::new(
                                "UNPLACED_BUS_INPUT",
                                format!("missing detector tap: {pattern}"),
                            )
                        })?;
                        add_audio(&mut detector, tap)?;
                    }
                    RouteInput {
                        audio: Cow::Owned(detector),
                        latency_frames: timeline_source_latency_frames(project)?,
                        tail_frames: 0,
                    }
                }
            };
            delay_audio(&mut output, timing.program_compensation_frames);
            if timing.detector_compensation_frames != 0 {
                delay_audio(detector.audio.to_mut(), timing.detector_compensation_frames);
            }
            audit::record_effect("duck", output.frames());
            duck::process(&mut output, &detector.audio, &duck_plan.config)?;
        }
        if let Some(width_config) = &node.width {
            audit::record_effect("width", output.frames());
            width::process_at(seed, &mut output, width_config, 0, timing.latency_frames)?;
        }
        let pre_fader = keep_pre_fader[index].then(|| output.clone());
        audit::record_effect("bus-fader-pan", output.frames());
        apply_fader_and_pan(
            seed,
            &mut output,
            &node.gain_db,
            &node.pan,
            0,
            timing.latency_frames,
        )?;
        let bus = RenderedBus {
            pre_fader,
            post_fader: output,
            direct_inputs,
            input_latency_frames: timing.input_latency_frames,
            latency_frames: timing.latency_frames,
            tail_frames: timing.tail_frames,
        };
        rendered.push(Some(bus));
        if !capture_analysis {
            for upstream in &release_after[index] {
                rendered[*upstream] = None;
            }
        }
    }
    let (root, cache) = if capture_analysis {
        let root = rendered[plan.root].as_ref().expect("rendered root").clone();
        let cache = plan
            .nodes
            .iter()
            .zip(rendered)
            .map(|(node, bus)| (node.bus_id.clone(), bus.expect("captured bus")))
            .collect();
        (root, cache)
    } else {
        (
            rendered[plan.root].take().expect("rendered root"),
            BTreeMap::new(),
        )
    };
    #[cfg(test)]
    {
        let mut oracle_cache = BTreeMap::new();
        let oracle = render_arrangement_bus_oracle(
            seed,
            project,
            sources,
            bus_id,
            sample_rate,
            frames,
            source_active_frames,
            &mut oracle_cache,
        )?;
        let same_output = |actual: &RenderedBus, expected: &RenderedBus| {
            actual.latency_frames == expected.latency_frames
                && actual.tail_frames == expected.tail_frames
                && actual.input_latency_frames == expected.input_latency_frames
                && hash_pcm(&actual.post_fader) == hash_pcm(&expected.post_fader)
        };
        let same_capture = |actual: &RenderedBus, expected: &RenderedBus| {
            same_output(actual, expected)
                && actual.pre_fader.as_ref().map(hash_pcm)
                    == expected.pre_fader.as_ref().map(hash_pcm)
                && actual.direct_inputs.len() == expected.direct_inputs.len()
                && actual
                    .direct_inputs
                    .iter()
                    .zip(&expected.direct_inputs)
                    .all(|(actual, expected)| hash_pcm(actual) == hash_pcm(expected))
        };
        let same_analysis = !capture_analysis
            || (same_capture(&root, &oracle)
                && cache.len() == oracle_cache.len()
                && cache.iter().all(|(id, actual)| {
                    oracle_cache
                        .get(id)
                        .is_some_and(|expected| same_capture(actual, expected))
                }));
        if !same_output(&root, &oracle) || !same_analysis {
            return Err(EngineError::new(
                "SHARED_ROUTE_ORACLE_MISMATCH",
                format!("shared authored route differs from recursive oracle at {bus_id}"),
            ));
        }
    }
    Ok((root, cache))
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)] // Independent test oracle keeps explicit seed and render context.
fn render_arrangement_bus_oracle(
    seed: i64,
    project: &ProjectIr,
    sources: &ArrangementAudio,
    bus_id: &str,
    sample_rate: u32,
    frames: usize,
    source_active_frames: usize,
    cache: &mut BTreeMap<String, RenderedBus>,
) -> Result<RenderedBus> {
    if let Some(rendered) = cache.get(bus_id) {
        return Ok(rendered.clone());
    }
    audit::record_bus(frames);
    let bus = project
        .buses
        .get(bus_id)
        .ok_or_else(|| EngineError::new("INVALID_IR", format!("missing bus: {bus_id}")))?;
    let mut routed = Vec::<RoutedAudio>::new();
    for input in &bus.inputs {
        match input {
            BusInputIr::Arrangement { arrangement } => {
                if arrangement != &project.roots.arrangement {
                    return Err(EngineError::new(
                        "UNPLACED_BUS_INPUT",
                        "bus arrangement input is not the project arrangement",
                    ));
                }
                routed.push(RoutedAudio {
                    audio: sources.sum.clone(),
                    latency_frames: timeline_source_latency_frames(project)?,
                    tail_frames: 0,
                });
            }
            BusInputIr::Playable { patterns } => {
                for pattern in patterns {
                    let tap = sources.playable_taps.get(pattern).ok_or_else(|| {
                        EngineError::new(
                            "UNPLACED_BUS_INPUT",
                            format!("missing playable tap: {pattern}"),
                        )
                    })?;
                    routed.push(RoutedAudio {
                        audio: tap.clone(),
                        latency_frames: timeline_source_latency_frames(project)?,
                        tail_frames: 0,
                    });
                }
            }
            BusInputIr::Clip { clip } => {
                let tap = sources.clip_taps.get(clip).ok_or_else(|| {
                    EngineError::new("UNPLACED_BUS_INPUT", format!("missing clip tap: {clip}"))
                })?;
                routed.push(RoutedAudio {
                    audio: tap.clone(),
                    latency_frames: timeline_source_latency_frames(project)?,
                    tail_frames: 0,
                });
            }
            BusInputIr::Bus { bus } => {
                let upstream = render_arrangement_bus_oracle(
                    seed,
                    project,
                    sources,
                    bus,
                    sample_rate,
                    frames,
                    source_active_frames,
                    cache,
                )?;
                routed.push(RoutedAudio {
                    audio: upstream.post_fader,
                    latency_frames: upstream.latency_frames,
                    tail_frames: upstream.tail_frames,
                });
            }
            BusInputIr::Send {
                source,
                level_db,
                pre_fader,
            } => {
                let upstream = render_arrangement_bus_oracle(
                    seed,
                    project,
                    sources,
                    source,
                    sample_rate,
                    frames,
                    source_active_frames,
                    cache,
                )?;
                let mut tapped = if *pre_fader {
                    upstream.pre_fader.expect("oracle pre-fader send")
                } else {
                    upstream.post_fader
                };
                apply_gain_db(seed, &mut tapped, level_db, upstream.latency_frames)?;
                routed.push(RoutedAudio {
                    audio: tapped,
                    latency_frames: upstream.latency_frames,
                    tail_frames: upstream.tail_frames,
                });
            }
            BusInputIr::Graph { .. } => {
                return Err(EngineError::new(
                    "INVALID_IR",
                    "arrangement bus cannot render an unplaced graph",
                ));
            }
        }
    }
    let input_latency = routed
        .iter()
        .map(|input| input.latency_frames)
        .max()
        .unwrap_or(0);
    let input_tail = routed
        .iter()
        .map(|input| input.tail_frames)
        .max()
        .unwrap_or(0);
    let mut output = empty_audio(sample_rate, frames);
    let mut direct_inputs = Vec::with_capacity(routed.len());
    for mut input in routed {
        delay_audio(&mut input.audio, input_latency - input.latency_frames);
        direct_inputs.push(input.audio.clone());
        add_audio(&mut output, &input.audio)?;
    }
    let input_active_end = source_active_frames
        .checked_add(input_latency)
        .and_then(|end| end.checked_add(input_tail))
        .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "bus input extent is too large"))?;
    let (chain_latency, chain_tail) = apply_effect_chain(
        seed,
        project,
        &mut output,
        &bus.chain,
        input_latency,
        input_active_end,
    )?;
    let mut latency_frames = input_latency
        .checked_add(chain_latency)
        .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "bus processor latency is too large"))?;
    let tail_frames = input_tail
        .checked_add(chain_tail)
        .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "bus processor tail is too large"))?;
    if let Some(duck_config) = bus.duck.as_ref() {
        let mut detector = match &duck_config.source {
            DuckSourceIr::Bus { bus } => {
                let rendered = render_arrangement_bus_oracle(
                    seed,
                    project,
                    sources,
                    bus,
                    sample_rate,
                    frames,
                    source_active_frames,
                    cache,
                )?;
                RoutedAudio {
                    audio: rendered.post_fader,
                    latency_frames: rendered.latency_frames,
                    tail_frames: rendered.tail_frames,
                }
            }
            DuckSourceIr::PlacedPattern { patterns } => {
                let mut detector = empty_audio(sample_rate, frames);
                for pattern in patterns {
                    let tap = sources.playable_taps.get(pattern).ok_or_else(|| {
                        EngineError::new(
                            "UNPLACED_BUS_INPUT",
                            format!("missing placed detector tap: {pattern}"),
                        )
                    })?;
                    add_audio(&mut detector, tap)?;
                }
                RoutedAudio {
                    audio: detector,
                    latency_frames: timeline_source_latency_frames(project)?,
                    tail_frames: 0,
                }
            }
            DuckSourceIr::GhostPattern { sources: ghost } => {
                let mut detector = empty_audio(sample_rate, frames);
                for source in ghost {
                    let tap = sources
                        .playable_taps
                        .get(&source.source.pattern)
                        .ok_or_else(|| {
                            EngineError::new(
                                "INVALID_IR",
                                format!("missing ghost detector tap: {}", source.source.pattern),
                            )
                        })?;
                    add_audio(&mut detector, tap)?;
                }
                RoutedAudio {
                    audio: detector,
                    latency_frames: timeline_source_latency_frames(project)?,
                    tail_frames: 0,
                }
            }
        };
        let aligned_latency = latency_frames.max(detector.latency_frames);
        delay_audio(&mut output, aligned_latency - latency_frames);
        delay_audio(
            &mut detector.audio,
            aligned_latency - detector.latency_frames,
        );
        audit::record_effect("duck", output.frames());
        duck::process(&mut output, &detector.audio, duck_config)?;
        latency_frames = aligned_latency;
    }
    if let Some(width_config) = bus.width.as_ref() {
        audit::record_effect("width", output.frames());
        width::process_at(seed, &mut output, width_config, 0, latency_frames)?;
    }
    let pre_fader = Some(output.clone());
    apply_bus_fader_and_pan(seed, &mut output, bus, latency_frames)?;
    let rendered = RenderedBus {
        pre_fader,
        post_fader: output,
        direct_inputs,
        input_latency_frames: input_latency,
        latency_frames,
        tail_frames,
    };
    cache.insert(bus_id.to_owned(), rendered.clone());
    Ok(rendered)
}

fn bus_latency_frames(
    project: &ProjectIr,
    bus_id: &str,
    sample_rate: u32,
    cache: &mut BTreeMap<String, usize>,
    visiting: &mut BTreeSet<String>,
) -> Result<usize> {
    if let Some(latency) = cache.get(bus_id) {
        return Ok(*latency);
    }
    if !visiting.insert(bus_id.to_owned()) {
        return Err(EngineError::new(
            "INVALID_ROUTE_CYCLE",
            format!("bus latency cycle at {bus_id}"),
        ));
    }
    let bus = project
        .buses
        .get(bus_id)
        .ok_or_else(|| EngineError::new("INVALID_IR", format!("missing bus: {bus_id}")))?;
    let mut input_latency = 0_usize;
    for input in &bus.inputs {
        let latency = match input {
            BusInputIr::Bus { bus } => {
                bus_latency_frames(project, bus, sample_rate, cache, visiting)?
            }
            BusInputIr::Send { source, .. } => {
                bus_latency_frames(project, source, sample_rate, cache, visiting)?
            }
            BusInputIr::Arrangement { .. }
            | BusInputIr::Playable { .. }
            | BusInputIr::Clip { .. } => timeline_source_latency_frames(project)?,
            BusInputIr::Graph { graph, root } => {
                crate::dsp::graph_timing::latency_frames(&compile_plan(
                    project.dsp_graphs.get(graph).ok_or_else(|| {
                        EngineError::new("INVALID_IR", "latency graph is missing")
                    })?,
                    root,
                )?)?
            }
        };
        input_latency = input_latency.max(latency);
    }
    let chain_latency = effect_chain_latency(project, &bus.chain, sample_rate)?;
    let mut latency = input_latency
        .checked_add(chain_latency)
        .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "bus latency is too large"))?;
    if let Some(duck) = bus.duck.as_ref()
        && let DuckSourceIr::Bus { bus } = &duck.source
    {
        latency = latency.max(bus_latency_frames(
            project,
            bus,
            sample_rate,
            cache,
            visiting,
        )?);
    }
    visiting.remove(bus_id);
    cache.insert(bus_id.to_owned(), latency);
    Ok(latency)
}

fn target_latency_frames(project: &ProjectIr, target: &str, sample_rate: u32) -> Result<usize> {
    let master = &project.masters[&project.roots.master];
    if !matches!(
        project.standalone.source_kind.as_str(),
        "playable" | "arrangement"
    ) && target != project.roots.master
        && !project.buses.contains_key(target)
    {
        let bus = &project.buses[&master.input];
        if let Some(BusInputIr::Graph { graph, .. }) = bus.inputs.first() {
            let graph = &project.dsp_graphs[graph];
            let root = resolve_target(project, graph, target)?;
            return crate::dsp::graph_timing::latency_frames(&compile_plan(graph, &root)?);
        }
    }
    let bus_id = if target == project.roots.master {
        master.input.as_str()
    } else if project.buses.contains_key(target) {
        target
    } else {
        master.input.as_str()
    };
    let bus_latency = bus_latency_frames(
        project,
        bus_id,
        sample_rate,
        &mut BTreeMap::new(),
        &mut BTreeSet::new(),
    )?;
    if target == project.roots.master {
        bus_latency
            .checked_add(effect_chain_latency(project, &master.chain, sample_rate)?)
            .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "target latency is too large"))
    } else {
        Ok(bus_latency)
    }
}

fn effect_chain_tail_frames(
    project: &ProjectIr,
    chain: &[String],
    sample_rate: u32,
    tempo_bpm: Option<f64>,
) -> Result<usize> {
    chain.iter().try_fold(0_usize, |tail, effect_id| {
        let effect = project.effects.get(effect_id).ok_or_else(|| {
            EngineError::new(
                "INVALID_IR",
                format!("processor chain refers to missing effect: {effect_id}"),
            )
        })?;
        let effect_tail = match effect {
            crate::ir::types::EffectIr::Delay(_) => {
                delay_effect::tail_frames(effect, sample_rate, tempo_bpm)?
            }
            crate::ir::types::EffectIr::Reverb(_) => reverb::tail_frames(effect, sample_rate)?,
            crate::ir::types::EffectIr::Wasm(spec) => {
                crate::dsp::wasm::tail_frames(spec, sample_rate)?
            }
            crate::ir::types::EffectIr::Distortion(_) => 0,
            crate::ir::types::EffectIr::Eq { .. }
            | crate::ir::types::EffectIr::Compressor(_)
            | crate::ir::types::EffectIr::Limiter(_) => 0,
        };
        tail.checked_add(effect_tail)
            .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "processor tail is too large"))
    })
}

fn bus_tail_frames(
    project: &ProjectIr,
    bus_id: &str,
    sample_rate: u32,
    tempo_bpm: Option<f64>,
    object_cache: &mut CacheContext<'_>,
    memo: &mut BTreeMap<String, usize>,
    visiting: &mut BTreeSet<String>,
) -> Result<usize> {
    if let Some(tail) = memo.get(bus_id) {
        return Ok(*tail);
    }
    if !visiting.insert(bus_id.to_owned()) {
        return Err(EngineError::new(
            "INVALID_ROUTE_CYCLE",
            format!("bus tail cycle at {bus_id}"),
        ));
    }
    let bus = project
        .buses
        .get(bus_id)
        .ok_or_else(|| EngineError::new("INVALID_IR", format!("missing bus: {bus_id}")))?;
    let mut input_tail = 0_usize;
    for input in &bus.inputs {
        let tail = match input {
            BusInputIr::Bus { bus } => bus_tail_frames(
                project,
                bus,
                sample_rate,
                tempo_bpm,
                object_cache,
                memo,
                visiting,
            )?,
            BusInputIr::Send { source, .. } => bus_tail_frames(
                project,
                source,
                sample_rate,
                tempo_bpm,
                object_cache,
                memo,
                visiting,
            )?,
            BusInputIr::Arrangement { .. }
            | BusInputIr::Playable { .. }
            | BusInputIr::Clip { .. } => 0,
            BusInputIr::Graph { graph, root } => graph_tail_frames(
                project,
                project
                    .dsp_graphs
                    .get(graph)
                    .ok_or_else(|| EngineError::new("INVALID_IR", "bus tail graph is missing"))?,
                root,
                sample_rate,
                object_cache,
            )?,
        };
        input_tail = input_tail.max(tail);
    }
    let tail = input_tail
        .checked_add(effect_chain_tail_frames(
            project,
            &bus.chain,
            sample_rate,
            tempo_bpm,
        )?)
        .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "bus processor tail is too large"))?;
    visiting.remove(bus_id);
    memo.insert(bus_id.to_owned(), tail);
    Ok(tail)
}

pub(crate) fn graph_tail_frames(
    project: &ProjectIr,
    graph: &crate::ir::types::GraphIr,
    root: &str,
    sample_rate: u32,
    object_cache: &mut CacheContext<'_>,
) -> Result<usize> {
    let plan = compile_plan(graph, root)?;
    let mut tails = Vec::with_capacity(plan.nodes.len());
    for node in &plan.nodes {
        let input_tail = node
            .input_indices
            .iter()
            .map(|index| tails[*index])
            .max()
            .unwrap_or(0_usize);
        let own_tail = if node.ir.kind == "convolve" {
            let impulse = prepare_buffer_reference(
                object_cache,
                project,
                node.ir.parameters.get("impulse").ok_or_else(|| {
                    EngineError::new("INVALID_IR", "convolution impulse is missing")
                })?,
                sample_rate,
            )?;
            convolve::tail_frames(&node.ir.parameters, &impulse)?
        } else if node.ir.kind == "delay" {
            crate::dsp::delay::moving_tail_frames(&node.ir.parameters, sample_rate)?
        } else {
            0
        };
        tails.push(
            input_tail
                .checked_add(own_tail)
                .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "graph tail is too large"))?,
        );
    }
    Ok(tails[plan.root_index])
}

fn target_tail_frames(
    project: &ProjectIr,
    target: &str,
    sample_rate: u32,
    object_cache: &mut CacheContext<'_>,
) -> Result<usize> {
    if target != project.roots.master && !project.buses.contains_key(target) {
        let graph = project
            .dsp_graphs
            .values()
            .next()
            .ok_or_else(|| EngineError::new("INVALID_IR", "render source graph is missing"))?;
        let root = resolve_target(project, graph, target)?;
        return graph_tail_frames(project, graph, &root, sample_rate, object_cache);
    }
    let master = &project.masters[&project.roots.master];
    let bus_id = if target == project.roots.master {
        master.input.as_str()
    } else if project.buses.contains_key(target) {
        target
    } else {
        master.input.as_str()
    };
    let tempo_bpm = if project
        .effects
        .values()
        .any(|effect| matches!(effect, crate::ir::types::EffectIr::Delay(_)))
    {
        constant_tempo_bpm(project)?
    } else {
        None
    };
    let bus_tail = bus_tail_frames(
        project,
        bus_id,
        sample_rate,
        tempo_bpm,
        object_cache,
        &mut BTreeMap::new(),
        &mut BTreeSet::new(),
    )?;
    if target == project.roots.master {
        bus_tail
            .checked_add(effect_chain_tail_frames(
                project,
                &master.chain,
                sample_rate,
                tempo_bpm,
            )?)
            .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "target tail is too large"))
    } else {
        Ok(bus_tail)
    }
}

fn requested_tail_frames(
    project: &ProjectIr,
    target: &str,
    options: &RenderOptions,
    object_cache: &mut CacheContext<'_>,
) -> Result<usize> {
    match options.tail.as_str() {
        Some("truncate") => Ok(0),
        Some("auto") => target_tail_frames(project, target, options.sample_rate, object_cache),
        Some(_) => Err(EngineError::new(
            "INVALID_RENDER_OPTIONS",
            "unknown tail policy",
        )),
        None => {
            let milliseconds = options
                .tail
                .get("value")
                .and_then(Value::as_f64)
                .filter(|value| value.is_finite() && *value >= 0.0)
                .ok_or_else(|| {
                    EngineError::new("INVALID_RENDER_OPTIONS", "explicit tail must be finite Ms")
                })?;
            round_ties_even(milliseconds * 0.001 * f64::from(options.sample_rate))?
                .try_into()
                .map_err(|_| EngineError::new("RESOURCE_LIMIT", "explicit tail is too large"))
        }
    }
}

#[derive(Default)]
struct EstimateCacheKeys {
    hits: BTreeSet<String>,
    misses: BTreeSet<String>,
}

impl EstimateCacheKeys {
    fn record(&mut self, key: String, hit: bool) {
        if hit {
            if !self.misses.contains(&key) {
                self.hits.insert(key);
            }
        } else {
            self.hits.remove(&key);
            self.misses.insert(key);
        }
    }
}

fn readonly_buffer(
    artifact_root: &Path,
    schema: &str,
    profile_hash: &str,
    project: &ProjectIr,
    reference: &Value,
    sample_rate: u32,
    cache: &mut EstimateCacheKeys,
) -> Result<DecodedAudio> {
    let logical_name = reference
        .get("logicalName")
        .and_then(Value::as_str)
        .ok_or_else(|| EngineError::new("INVALID_IR", "buffer logical name is missing"))?;
    let asset = project.assets.get(logical_name).ok_or_else(|| {
        EngineError::new("MISSING_SAMPLE", format!("missing asset: {logical_name}"))
    })?;
    let (audio, hit) = prepare_buffer_reference_read_only(
        artifact_root,
        schema,
        profile_hash,
        project,
        reference,
        sample_rate,
    )?;
    cache.record(
        format!(
            "decoded-asset:{}",
            crate::assets::registry::asset_object_hash(asset)?
        ),
        hit,
    );
    Ok(audio)
}

#[allow(clippy::too_many_arguments)]
fn graph_tail_frames_read_only(
    artifact_root: &Path,
    schema: &str,
    profile_hash: &str,
    project: &ProjectIr,
    graph: &crate::ir::types::GraphIr,
    root: &str,
    sample_rate: u32,
    cache: &mut EstimateCacheKeys,
) -> Result<usize> {
    let plan = compile_plan(graph, root)?;
    let mut tails = Vec::with_capacity(plan.nodes.len());
    for node in &plan.nodes {
        let input_tail = node
            .input_indices
            .iter()
            .map(|index| tails[*index])
            .max()
            .unwrap_or(0_usize);
        let own_tail = if node.ir.kind == "convolve" {
            let impulse = readonly_buffer(
                artifact_root,
                schema,
                profile_hash,
                project,
                node.ir.parameters.get("impulse").ok_or_else(|| {
                    EngineError::new("INVALID_IR", "convolution impulse is missing")
                })?,
                sample_rate,
                cache,
            )?;
            convolve::tail_frames(&node.ir.parameters, &impulse)?
        } else if node.ir.kind == "delay" {
            crate::dsp::delay::moving_tail_frames(&node.ir.parameters, sample_rate)?
        } else {
            0
        };
        tails.push(
            input_tail
                .checked_add(own_tail)
                .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "graph tail is too large"))?,
        );
    }
    Ok(tails[plan.root_index])
}

#[allow(clippy::too_many_arguments)]
fn bus_tail_frames_read_only(
    artifact_root: &Path,
    schema: &str,
    profile_hash: &str,
    project: &ProjectIr,
    bus_id: &str,
    sample_rate: u32,
    tempo_bpm: Option<f64>,
    cache: &mut EstimateCacheKeys,
    memo: &mut BTreeMap<String, usize>,
    visiting: &mut BTreeSet<String>,
) -> Result<usize> {
    if let Some(tail) = memo.get(bus_id) {
        return Ok(*tail);
    }
    if !visiting.insert(bus_id.to_owned()) {
        return Err(EngineError::new(
            "INVALID_ROUTE_CYCLE",
            format!("bus tail cycle at {bus_id}"),
        ));
    }
    let bus = project
        .buses
        .get(bus_id)
        .ok_or_else(|| EngineError::new("INVALID_IR", format!("missing bus: {bus_id}")))?;
    let mut input_tail = 0_usize;
    for input in &bus.inputs {
        let tail = match input {
            BusInputIr::Bus { bus } | BusInputIr::Send { source: bus, .. } => {
                bus_tail_frames_read_only(
                    artifact_root,
                    schema,
                    profile_hash,
                    project,
                    bus,
                    sample_rate,
                    tempo_bpm,
                    cache,
                    memo,
                    visiting,
                )?
            }
            BusInputIr::Arrangement { .. }
            | BusInputIr::Playable { .. }
            | BusInputIr::Clip { .. } => 0,
            BusInputIr::Graph { graph, root } => graph_tail_frames_read_only(
                artifact_root,
                schema,
                profile_hash,
                project,
                project
                    .dsp_graphs
                    .get(graph)
                    .ok_or_else(|| EngineError::new("INVALID_IR", "bus tail graph is missing"))?,
                root,
                sample_rate,
                cache,
            )?,
        };
        input_tail = input_tail.max(tail);
    }
    let tail = input_tail
        .checked_add(effect_chain_tail_frames(
            project,
            &bus.chain,
            sample_rate,
            tempo_bpm,
        )?)
        .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "bus processor tail is too large"))?;
    visiting.remove(bus_id);
    memo.insert(bus_id.to_owned(), tail);
    Ok(tail)
}

fn target_tail_frames_read_only(
    artifact_root: &Path,
    schema: &str,
    profile_hash: &str,
    project: &ProjectIr,
    target: &str,
    sample_rate: u32,
    cache: &mut EstimateCacheKeys,
) -> Result<usize> {
    if target != project.roots.master && !project.buses.contains_key(target) {
        let graph = project
            .dsp_graphs
            .values()
            .next()
            .ok_or_else(|| EngineError::new("INVALID_IR", "render source graph is missing"))?;
        let root = resolve_target(project, graph, target)?;
        return graph_tail_frames_read_only(
            artifact_root,
            schema,
            profile_hash,
            project,
            graph,
            &root,
            sample_rate,
            cache,
        );
    }
    let master = &project.masters[&project.roots.master];
    let bus_id = if target == project.roots.master {
        master.input.as_str()
    } else {
        target
    };
    let tempo_bpm = project
        .effects
        .values()
        .any(|effect| matches!(effect, crate::ir::types::EffectIr::Delay(_)))
        .then(|| constant_tempo_bpm(project))
        .transpose()?
        .flatten();
    let bus_tail = bus_tail_frames_read_only(
        artifact_root,
        schema,
        profile_hash,
        project,
        bus_id,
        sample_rate,
        tempo_bpm,
        cache,
        &mut BTreeMap::new(),
        &mut BTreeSet::new(),
    )?;
    if target == project.roots.master {
        bus_tail
            .checked_add(effect_chain_tail_frames(
                project,
                &master.chain,
                sample_rate,
                tempo_bpm,
            )?)
            .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "target tail is too large"))
    } else {
        Ok(bus_tail)
    }
}

fn requested_tail_frames_read_only(
    artifact_root: &Path,
    schema: &str,
    profile_hash: &str,
    project: &ProjectIr,
    target: &str,
    options: &RenderOptions,
    cache: &mut EstimateCacheKeys,
) -> Result<usize> {
    match options.tail.as_str() {
        Some("truncate") => Ok(0),
        Some("auto") => target_tail_frames_read_only(
            artifact_root,
            schema,
            profile_hash,
            project,
            target,
            options.sample_rate,
            cache,
        ),
        Some(_) => Err(EngineError::new(
            "INVALID_RENDER_OPTIONS",
            "unknown tail policy",
        )),
        None => {
            let milliseconds = options
                .tail
                .get("value")
                .and_then(Value::as_f64)
                .filter(|value| value.is_finite() && *value >= 0.0)
                .ok_or_else(|| {
                    EngineError::new("INVALID_RENDER_OPTIONS", "explicit tail must be finite Ms")
                })?;
            round_ties_even(milliseconds * 0.001 * f64::from(options.sample_rate))?
                .try_into()
                .map_err(|_| EngineError::new("RESOURCE_LIMIT", "explicit tail is too large"))
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn render_request(
    project_hash: &str,
    target_structural_hash: &str,
    range: &SecondsRange,
    emitted_end_frame: usize,
    tail_frames: usize,
    target_latency: usize,
    canonical_seed: i64,
    options: &RenderOptions,
    profile_hash: &str,
    timeline_target: Option<&str>,
    checkpoint_hash: Option<&str>,
    analysis_tap_plan: &[PlannedTap],
) -> Value {
    let mut request = json!({
        "renderIdentityVersion": "3",
        "projectHash": project_hash,
        "targetStructuralHash": target_structural_hash,
        "range": { "startSeconds": range.start_seconds, "endSeconds": range.end_seconds },
        "emittedEndSeconds": emitted_end_frame as f64 / f64::from(options.sample_rate),
        "resolvedTailFrames": tail_frames,
        "sampleRate": options.sample_rate,
        "quality": options.quality,
        "intent": options.intent,
        "seed": canonical_seed,
        "encoding": options.encoding,
        "tail": options.tail,
        "engineProfileHash": profile_hash,
        "targetLatencyFrames": target_latency,
        "checkpoint": checkpoint_hash,
    });
    if let Some(target) = timeline_target {
        request["timelineTarget"] = Value::String(target.to_owned());
    }
    if !analysis_tap_plan.is_empty() {
        request["analysisTaps"] = json!(
            analysis_tap_plan
                .iter()
                .map(|tap| &tap.address)
                .collect::<Vec<_>>()
        );
    }
    request
}

fn engine_profile_hash(profile: &EngineProfile) -> Result<String> {
    Ok(sha256_prefixed(
        canonical_json(&serde_json::to_value(profile)?)?.as_bytes(),
    ))
}

#[allow(clippy::too_many_arguments)]
fn make_manifest(
    project: &ProjectIr,
    project_hash: &str,
    graph: &crate::ir::types::GraphIr,
    render_hash: &str,
    checkpoint_hash: Option<&str>,
    target: &str,
    target_latency: usize,
    processed_from_frame: usize,
    start_frame: u64,
    emitted_end_frame: usize,
    range: &SecondsRange,
    canonical_seed: i64,
    options: &RenderOptions,
    profile: EngineProfile,
    measurements: Measurements,
    analysis_taps: Vec<AnalysisTapReference>,
    pcm_hash: String,
    encoded_hash: String,
) -> RenderManifest {
    RenderManifest {
        schema_version: "1.9",
        render_identity_version: "3",
        project_hash: project_hash.to_owned(),
        render_hash: render_hash.to_owned(),
        checkpoint: checkpoint_hash.map(str::to_owned),
        target: target.to_owned(),
        latency: LatencyManifest::new(target_latency, options.sample_rate),
        range: RangeManifest::new(
            start_frame,
            emitted_end_frame as u64,
            range.start_seconds,
            emitted_end_frame as f64 / f64::from(options.sample_rate),
        ),
        sample_rate: options.sample_rate,
        seed: canonical_seed,
        quality: options.quality.clone(),
        intent: options.intent.clone(),
        measurement_detail: measurements.detail,
        tail: options.tail.clone(),
        stems: vec![],
        state_accuracy: "exact",
        preroll: "auto",
        engine_profile: profile,
        nodes: manifest_nodes(graph),
        assets: project.assets.clone(),
        measurements,
        analysis_taps,
        temporal_accuracy: super::manifest::temporal_accuracy(
            range.start_seconds,
            processed_from_frame as f64 / f64::from(options.sample_rate),
        ),
        output: OutputManifest::new(options.encoding.clone(), pcm_hash, encoded_hash),
    }
}

fn manifest_bytes(manifest: &RenderManifest) -> Result<Vec<u8>> {
    Ok(format!("{}\n", canonical_json(&serde_json::to_value(manifest)?)?).into_bytes())
}

fn manifest_analysis_tap_references(bytes: &[u8]) -> Result<Vec<AnalysisTapReference>> {
    let manifest: Value = serde_json::from_slice(bytes).map_err(|error| {
        EngineError::new(
            "CACHE_CORRUPT",
            format!("cached render manifest is invalid JSON: {error}"),
        )
    })?;
    serde_json::from_value(
        manifest.get("analysisTaps").cloned().ok_or_else(|| {
            EngineError::new("CACHE_CORRUPT", "cached manifest lacks analysis taps")
        })?,
    )
    .map_err(|error| {
        EngineError::new(
            "CACHE_CORRUPT",
            format!("cached analysis tap references are invalid: {error}"),
        )
    })
}

struct RestoredRender {
    wav: Vec<u8>,
    native_pcm_hash: String,
    encoded_file_hash: String,
    measurements: Measurements,
    diagnostics: Vec<Value>,
}

struct RestoredCheckpoint {
    frame: usize,
    processors: Vec<Box<dyn Processor>>,
    hash: String,
}

struct RestoredEffectCheckpoint {
    frame: usize,
    processor: Box<dyn EffectProcessor>,
    hash: String,
}

struct PendingCheckpoint {
    frame: usize,
    identity: Value,
    hash: String,
    guard: CheckpointCacheGuard,
}

struct EffectCheckpointStage {
    effect_id: String,
    effect_structural_hash: String,
    processor_kind: &'static str,
    tempo_bpm: Option<f64>,
    state_bytes_bound: usize,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum EffectCheckpointPlacement {
    Master,
    RootBus,
    WidthBus,
    SerialBus,
    ParallelBus,
}

struct ParallelCheckpointBranch {
    input: ParallelCheckpointInput,
    structural_hash: String,
    stages: Vec<EffectCheckpointStage>,
    gain_db: RouteValue,
    pan: RouteValue,
}

enum ParallelCheckpointInput {
    Playable {
        patterns: Vec<String>,
    },
    Send {
        patterns: Vec<String>,
        source_gain_db: RouteValue,
        source_pan: RouteValue,
        level_db: RouteValue,
        pre_fader: bool,
    },
}

struct EffectCheckpointRoute {
    stages: Vec<EffectCheckpointStage>,
    effect_structural_hash: String,
    processor_kind: &'static str,
    tempo_bpm: Option<f64>,
    input_active_end: usize,
    placement: EffectCheckpointPlacement,
    target_kind: &'static str,
    serial_steps: Option<Vec<SerialBusStepSpec>>,
    parallel_branches: Option<Vec<ParallelCheckpointBranch>>,
}

fn effect_checkpoint_stage(
    project: &ProjectIr,
    effect_id: &str,
    sample_rate: u32,
) -> Result<Option<EffectCheckpointStage>> {
    let effect = &project.effects[effect_id];
    let (processor_kind, tempo_bpm, state_bytes_bound) = match effect {
        EffectIr::Delay(_) => {
            let tempo_bpm = constant_tempo_bpm(project)?;
            let processor =
                delay_effect::DelayEffectProcessor::new(effect, sample_rate, tempo_bpm)?;
            if processor.delay_frames() > sample_rate as usize {
                return Ok(None);
            }
            (
                "delay-effect",
                tempo_bpm,
                delay_effect::checkpoint_state_bytes_bound(effect, sample_rate, tempo_bpm)?,
            )
        }
        EffectIr::Eq { .. } => ("eq-effect", None, eq::checkpoint_state_bytes_bound(effect)?),
        EffectIr::Reverb(_) => (
            "reverb-effect",
            None,
            reverb::checkpoint_state_bytes_bound(effect, sample_rate)?,
        ),
        _ => return Ok(None),
    };
    Ok(Some(EffectCheckpointStage {
        effect_id: effect_id.to_owned(),
        effect_structural_hash: effect.structural_hash().into(),
        processor_kind,
        tempo_bpm,
        state_bytes_bound,
    }))
}

fn checkpoint_state_fits(stages: &[EffectCheckpointStage], overhead: usize) -> bool {
    stages
        .iter()
        .try_fold(overhead, |sum, stage| {
            sum.checked_add(stage.state_bytes_bound)
        })
        .is_some_and(|bytes| bytes <= MAX_CHECKPOINT_STATE_BYTES)
}

fn effect_checkpoint_route(
    project: &ProjectIr,
    target: &str,
    duration_frames: usize,
    sample_rate: u32,
) -> Result<Option<EffectCheckpointRoute>> {
    if project.standalone.source_kind != "arrangement"
        || duration_frames > sample_rate as usize * 10
    {
        return Ok(None);
    }
    let master = &project.masters[&project.roots.master];
    let bus = &project.buses[&master.input];
    if let [BusInputIr::Arrangement { arrangement }] = bus.inputs.as_slice()
        && arrangement == &project.roots.arrangement
        && bus.duck.as_ref().is_none()
        && bus.width.as_ref().is_none()
    {
        let direct =
            if target == project.roots.master && !master.chain.is_empty() && bus.chain.is_empty() {
                Some((
                    master.chain.as_slice(),
                    EffectCheckpointPlacement::Master,
                    "arrangement-master",
                ))
            } else if (target == project.roots.master || target == master.input)
                && master.chain.is_empty()
                && !bus.chain.is_empty()
            {
                Some((
                    bus.chain.as_slice(),
                    EffectCheckpointPlacement::RootBus,
                    "arrangement-root-bus-chain",
                ))
            } else {
                None
            };
        if let Some((chain, placement, target_kind)) = direct {
            let mut stages = Vec::with_capacity(chain.len());
            for effect_id in chain {
                let Some(stage) = effect_checkpoint_stage(project, effect_id, sample_rate)? else {
                    return Ok(None);
                };
                stages.push(stage);
            }
            let overhead = if stages.len() > 1 { 4_usize * 1024 } else { 0 };
            if !checkpoint_state_fits(&stages, overhead) {
                return Ok(None);
            }
            let (effect_structural_hash, processor_kind, tempo_bpm) = if stages.len() == 1 {
                (
                    stages[0].effect_structural_hash.clone(),
                    stages[0].processor_kind,
                    stages[0].tempo_bpm,
                )
            } else {
                let identity = json!({
                    "effectCheckpointChainVersion": "1",
                    "stages": stages.iter().map(|stage| json!({
                        "processorKind": stage.processor_kind,
                        "effectStructuralHash": stage.effect_structural_hash,
                        "resolvedTempoBpm": stage.tempo_bpm,
                    })).collect::<Vec<_>>(),
                });
                (
                    sha256_prefixed(canonical_json(&identity)?.as_bytes()),
                    "effect-chain",
                    None,
                )
            };
            return Ok(Some(EffectCheckpointRoute {
                stages,
                effect_structural_hash,
                processor_kind,
                tempo_bpm,
                input_active_end: duration_frames,
                placement,
                target_kind,
                serial_steps: None,
                parallel_branches: None,
            }));
        }
    }

    if master.chain.is_empty()
        && bus.chain.is_empty()
        && bus.duck.as_ref().is_none()
        && let Some(width_config) = bus.width.as_ref()
        && width_config.mono_below_hz.as_option().is_some()
        && (target == project.roots.master || target == master.input)
        && let [
            BusInputIr::Bus { bus: first_id },
            BusInputIr::Bus { bus: second_id },
        ] = bus.inputs.as_slice()
        && first_id != second_id
    {
        let mut seen_patterns = BTreeSet::new();
        for child_id in [first_id, second_id] {
            let child = &project.buses[child_id];
            let [BusInputIr::Playable { patterns }] = child.inputs.as_slice() else {
                return Ok(None);
            };
            if patterns.is_empty()
                || !child.chain.is_empty()
                || child.duck.as_ref().is_some()
                || child.width.as_ref().is_some()
                || patterns
                    .iter()
                    .any(|pattern| !seen_patterns.insert(pattern.clone()))
            {
                return Ok(None);
            }
        }
        let identity = json!({
            "effectCheckpointWidthVersion": "1",
            "amount": width_config.amount,
            "monoBelowHz": width_config.mono_below_hz.as_option(),
        });
        return Ok(Some(EffectCheckpointRoute {
            stages: vec![],
            effect_structural_hash: sha256_prefixed(canonical_json(&identity)?.as_bytes()),
            processor_kind: "width",
            tempo_bpm: None,
            input_active_end: duration_frames,
            placement: EffectCheckpointPlacement::WidthBus,
            target_kind: "arrangement-root-bus-width",
            serial_steps: None,
            parallel_branches: None,
        }));
    }

    if !master.chain.is_empty() || bus.duck.as_ref().is_some() || bus.width.as_ref().is_some() {
        return Ok(None);
    }
    if bus.chain.is_empty()
        && let [
            BusInputIr::Bus { bus: first_id },
            BusInputIr::Bus { bus: second_id },
        ] = bus.inputs.as_slice()
        && first_id != second_id
    {
        for (source_id, return_id) in [(first_id, second_id), (second_id, first_id)] {
            let source = &project.buses[source_id];
            let send_return = &project.buses[return_id];
            let [BusInputIr::Playable { patterns }] = source.inputs.as_slice() else {
                continue;
            };
            let [
                BusInputIr::Send {
                    source: tapped_source,
                    level_db,
                    pre_fader,
                },
            ] = send_return.inputs.as_slice()
            else {
                continue;
            };
            if tapped_source != source_id
                || patterns.is_empty()
                || !source.chain.is_empty()
                || send_return.chain.is_empty()
                || source.duck.as_ref().is_some()
                || source.width.as_ref().is_some()
                || send_return.duck.as_ref().is_some()
                || send_return.width.as_ref().is_some()
            {
                continue;
            }
            let selected_ids = if target == return_id {
                vec![return_id]
            } else if target == master.input || target == project.roots.master {
                vec![first_id, second_id]
            } else {
                continue;
            };
            let target_kind = if target == return_id {
                "arrangement-send-return-chain"
            } else {
                "arrangement-send-root-bus-chain"
            };
            let mut stages = Vec::new();
            let mut parallel_branches = Vec::with_capacity(selected_ids.len());
            let mut route_branches = Vec::with_capacity(selected_ids.len());
            for selected_id in selected_ids {
                let (selected_bus, input, stage_ids, input_identity) = if selected_id == source_id {
                    (
                        source,
                        ParallelCheckpointInput::Playable {
                            patterns: patterns.clone(),
                        },
                        source.chain.as_slice(),
                        json!({ "kind": "dry-source" }),
                    )
                } else {
                    (
                        send_return,
                        ParallelCheckpointInput::Send {
                            patterns: patterns.clone(),
                            source_gain_db: source.gain_db.clone(),
                            source_pan: source.pan.clone(),
                            level_db: level_db.clone(),
                            pre_fader: *pre_fader,
                        },
                        send_return.chain.as_slice(),
                        json!({
                            "kind": "send-return",
                            "preFader": pre_fader,
                            "levelDb": level_db,
                        }),
                    )
                };
                let mut branch_stages = Vec::with_capacity(stage_ids.len());
                let mut branch_stage_identity = Vec::with_capacity(stage_ids.len());
                for effect_id in stage_ids {
                    let Some(stage) = effect_checkpoint_stage(project, effect_id, sample_rate)?
                    else {
                        return Ok(None);
                    };
                    branch_stage_identity.push(json!({
                        "processorKind": stage.processor_kind,
                        "effectStructuralHash": stage.effect_structural_hash,
                        "resolvedTempoBpm": stage.tempo_bpm,
                    }));
                    branch_stages.push(stage);
                }
                let branch_identity = json!({
                    "effectCheckpointSendBranchVersion": "1",
                    "input": input_identity,
                    "stages": branch_stage_identity,
                });
                let branch_structural_hash =
                    sha256_prefixed(canonical_json(&branch_identity)?.as_bytes());
                route_branches.push(json!({
                    "branchStructuralHash": branch_structural_hash,
                }));
                stages.extend(branch_stages.iter().map(|stage| EffectCheckpointStage {
                    effect_id: stage.effect_id.clone(),
                    effect_structural_hash: stage.effect_structural_hash.clone(),
                    processor_kind: stage.processor_kind,
                    tempo_bpm: stage.tempo_bpm,
                    state_bytes_bound: stage.state_bytes_bound,
                }));
                parallel_branches.push(ParallelCheckpointBranch {
                    input,
                    structural_hash: branch_structural_hash,
                    stages: branch_stages,
                    gain_db: selected_bus.gain_db.clone(),
                    pan: selected_bus.pan.clone(),
                });
            }
            if stages.is_empty() || !checkpoint_state_fits(&stages, 12_usize * 1024) {
                return Ok(None);
            }
            let route_identity = json!({
                "effectCheckpointSendRouteVersion": "1",
                "branches": route_branches,
            });
            return Ok(Some(EffectCheckpointRoute {
                stages,
                effect_structural_hash: sha256_prefixed(
                    canonical_json(&route_identity)?.as_bytes(),
                ),
                processor_kind: "parallel-bus-chain",
                tempo_bpm: None,
                input_active_end: duration_frames,
                placement: EffectCheckpointPlacement::ParallelBus,
                target_kind,
                serial_steps: None,
                parallel_branches: Some(parallel_branches),
            }));
        }
    }
    if bus.chain.is_empty()
        && let [
            BusInputIr::Bus { bus: first_id },
            BusInputIr::Bus { bus: second_id },
        ] = bus.inputs.as_slice()
        && first_id != second_id
    {
        let children = [&project.buses[first_id], &project.buses[second_id]];
        let selected = if target == first_id {
            vec![children[0]]
        } else if target == second_id {
            vec![children[1]]
        } else if target == master.input || target == project.roots.master {
            children.to_vec()
        } else {
            return Ok(None);
        };
        let target_kind = if target == first_id || target == second_id {
            "arrangement-parallel-branch-chain"
        } else {
            "arrangement-parallel-root-bus-chain"
        };
        let mut stages = Vec::new();
        let mut parallel_branches = Vec::with_capacity(selected.len());
        let mut route_branches = Vec::with_capacity(selected.len());
        let mut seen_patterns = BTreeSet::new();
        for child in selected {
            if child.duck.as_ref().is_some() || child.width.as_ref().is_some() {
                return Ok(None);
            }
            let [BusInputIr::Playable { patterns }] = child.inputs.as_slice() else {
                return Ok(None);
            };
            if patterns.is_empty()
                || patterns
                    .iter()
                    .any(|pattern| !seen_patterns.insert(pattern.clone()))
            {
                return Ok(None);
            }
            let mut branch_stages = Vec::with_capacity(child.chain.len());
            let mut branch_stage_identity = Vec::with_capacity(child.chain.len());
            for effect_id in &child.chain {
                let Some(stage) = effect_checkpoint_stage(project, effect_id, sample_rate)? else {
                    return Ok(None);
                };
                branch_stage_identity.push(json!({
                    "processorKind": stage.processor_kind,
                    "effectStructuralHash": stage.effect_structural_hash,
                    "resolvedTempoBpm": stage.tempo_bpm,
                }));
                branch_stages.push(stage);
            }
            let branch_identity = json!({
                "effectCheckpointParallelBranchVersion": "1",
                "stages": branch_stage_identity,
            });
            let branch_structural_hash =
                sha256_prefixed(canonical_json(&branch_identity)?.as_bytes());
            route_branches.push(json!({
                "branchStructuralHash": branch_structural_hash,
            }));
            stages.extend(branch_stages.iter().map(|stage| EffectCheckpointStage {
                effect_id: stage.effect_id.clone(),
                effect_structural_hash: stage.effect_structural_hash.clone(),
                processor_kind: stage.processor_kind,
                tempo_bpm: stage.tempo_bpm,
                state_bytes_bound: stage.state_bytes_bound,
            }));
            parallel_branches.push(ParallelCheckpointBranch {
                input: ParallelCheckpointInput::Playable {
                    patterns: patterns.clone(),
                },
                structural_hash: branch_structural_hash,
                stages: branch_stages,
                gain_db: child.gain_db.clone(),
                pan: child.pan.clone(),
            });
        }
        if stages.is_empty() || !checkpoint_state_fits(&stages, 12_usize * 1024) {
            return Ok(None);
        }
        let route_identity = json!({
            "effectCheckpointParallelBusRouteVersion": "1",
            "branches": route_branches,
        });
        return Ok(Some(EffectCheckpointRoute {
            stages,
            effect_structural_hash: sha256_prefixed(canonical_json(&route_identity)?.as_bytes()),
            processor_kind: "parallel-bus-chain",
            tempo_bpm: None,
            input_active_end: duration_frames,
            placement: EffectCheckpointPlacement::ParallelBus,
            target_kind,
            serial_steps: None,
            parallel_branches: Some(parallel_branches),
        }));
    }
    let [BusInputIr::Bus { bus: child_id }] = bus.inputs.as_slice() else {
        return Ok(None);
    };
    let child = &project.buses[child_id];
    let [BusInputIr::Arrangement { arrangement }] = child.inputs.as_slice() else {
        return Ok(None);
    };
    if arrangement != &project.roots.arrangement
        || child.duck.as_ref().is_some()
        || child.width.as_ref().is_some()
    {
        return Ok(None);
    }
    let selected = if target == child_id {
        vec![child]
    } else if target == master.input || target == project.roots.master {
        vec![child, bus]
    } else {
        return Ok(None);
    };
    let target_kind = if target == child_id {
        "arrangement-serial-child-bus-chain"
    } else {
        "arrangement-serial-root-bus-chain"
    };
    let mut stages = Vec::new();
    let mut serial_steps = Vec::new();
    let mut route_buses = Vec::with_capacity(selected.len());
    for (bus_index, selected_bus) in selected.iter().enumerate() {
        let mut route_stages = Vec::with_capacity(selected_bus.chain.len());
        for effect_id in &selected_bus.chain {
            let Some(stage) = effect_checkpoint_stage(project, effect_id, sample_rate)? else {
                return Ok(None);
            };
            route_stages.push(json!({
                "processorKind": stage.processor_kind,
                "effectStructuralHash": stage.effect_structural_hash,
                "resolvedTempoBpm": stage.tempo_bpm,
            }));
            serial_steps.push(SerialBusStepSpec::Effect {
                effect: project.effects[effect_id].clone(),
                tempo_bpm: stage.tempo_bpm,
            });
            stages.push(stage);
        }
        serial_steps.push(SerialBusStepSpec::Fader {
            gain_db: selected_bus.gain_db.clone(),
            pan: selected_bus.pan.clone(),
            latency_frames: timeline_source_latency_frames(project)?,
        });
        let downstream_stateful = selected[bus_index + 1..]
            .iter()
            .any(|downstream| !downstream.chain.is_empty());
        route_buses.push(json!({
            "stages": route_stages,
            "downstreamFader": downstream_stateful.then(|| json!({
                "gainDb": selected_bus.gain_db,
                "pan": selected_bus.pan,
            })),
        }));
    }
    if stages.is_empty() || !checkpoint_state_fits(&stages, 8_usize * 1024) {
        return Ok(None);
    }
    let route_identity = json!({
        "effectCheckpointSerialBusRouteVersion": "1",
        "buses": route_buses,
    });
    Ok(Some(EffectCheckpointRoute {
        stages,
        effect_structural_hash: sha256_prefixed(canonical_json(&route_identity)?.as_bytes()),
        processor_kind: "serial-bus-chain",
        tempo_bpm: None,
        input_active_end: duration_frames,
        placement: EffectCheckpointPlacement::SerialBus,
        target_kind,
        serial_steps: Some(serial_steps),
        parallel_branches: None,
    }))
}

fn new_effect_checkpoint_processor(
    seed: i64,
    project: &ProjectIr,
    route: &EffectCheckpointRoute,
    sample_rate: u32,
    inputs: Option<Vec<DecodedAudio>>,
) -> Result<Box<dyn EffectProcessor>> {
    let mut processor = unbound_effect_checkpoint_processor(project, route, sample_rate, inputs)?;
    processor.bind_seed(seed)?;
    Ok(processor)
}

fn unbound_effect_checkpoint_processor(
    project: &ProjectIr,
    route: &EffectCheckpointRoute,
    sample_rate: u32,
    parallel_inputs: Option<Vec<DecodedAudio>>,
) -> Result<Box<dyn EffectProcessor>> {
    if route.processor_kind == "width" {
        let master = &project.masters[&project.roots.master];
        let bus = &project.buses[&master.input];
        let width = bus.width.as_ref().ok_or_else(|| {
            EngineError::new("INVALID_IR", "width checkpoint route has no width config")
        })?;
        return Ok(Box::new(
            width::WidthProcessor::new(width, sample_rate)?
                .with_latency(timeline_source_latency_frames(project)?),
        ));
    }
    if route.processor_kind == "parallel-bus-chain" {
        let source_latency_frames = timeline_source_latency_frames(project)?;
        let branches = route.parallel_branches.as_ref().ok_or_else(|| {
            EngineError::new(
                "INVALID_IR",
                "parallel bus checkpoint route has no branches",
            )
        })?;
        let inputs = parallel_inputs.ok_or_else(|| {
            EngineError::new("INVALID_IR", "parallel bus checkpoint route has no inputs")
        })?;
        if inputs.len() != branches.len() {
            return Err(EngineError::new(
                "INVALID_IR",
                "parallel bus checkpoint input count is incompatible",
            ));
        }
        let specs = branches
            .iter()
            .zip(inputs)
            .map(|(branch, input)| ParallelBranchSpec {
                structural_hash: branch.structural_hash.clone(),
                effects: branch
                    .stages
                    .iter()
                    .map(|stage| ParallelEffectSpec {
                        effect: project.effects[&stage.effect_id].clone(),
                        tempo_bpm: stage.tempo_bpm,
                    })
                    .collect(),
                gain_db: branch.gain_db.clone(),
                pan: branch.pan.clone(),
                latency_frames: source_latency_frames,
                input,
            })
            .collect();
        return Ok(Box::new(ParallelBusChainProcessor::new(
            specs,
            sample_rate,
            route.input_active_end,
        )?));
    }
    if route.processor_kind == "serial-bus-chain" {
        return Ok(Box::new(SerialBusChainProcessor::new(
            route.serial_steps.clone().ok_or_else(|| {
                EngineError::new("INVALID_IR", "serial bus checkpoint route has no steps")
            })?,
            sample_rate,
            route.input_active_end,
        )?));
    }
    if route.processor_kind == "effect-chain" {
        let specs = route
            .stages
            .iter()
            .map(|stage| EffectChainStageSpec {
                effect: project.effects[&stage.effect_id].clone(),
                tempo_bpm: stage.tempo_bpm,
            })
            .collect();
        return Ok(Box::new(EffectChainProcessor::new(
            specs,
            sample_rate,
            route.input_active_end,
        )?));
    }
    let stage = route
        .stages
        .first()
        .ok_or_else(|| EngineError::new("INVALID_IR", "authored checkpoint route has no effect"))?;
    let effect = &project.effects[&stage.effect_id];
    match route.processor_kind {
        "delay-effect" => Ok(Box::new(delay_effect::DelayEffectProcessor::new(
            effect,
            sample_rate,
            route.tempo_bpm,
        )?)),
        "eq-effect" => Ok(Box::new(eq::EqEffectProcessor::new(effect, sample_rate)?)),
        "reverb-effect" => Ok(Box::new(reverb::ReverbEffectProcessor::new(
            effect,
            sample_rate,
        )?)),
        _ => Err(EngineError::new(
            "INVALID_IR",
            "unknown authored checkpoint processor kind",
        )),
    }
}

fn effect_checkpoint_dependency(
    input: &DecodedAudio,
    route: &EffectCheckpointRoute,
) -> Result<String> {
    if route.stages.len() > 1 {
        return Ok(sha256_prefixed(
            canonical_json(&json!({
                "effectCheckpointDependencyVersion": "2",
                "targetKind": route.target_kind,
                "inputPcmHash": hash_pcm(input),
                "processorKind": route.processor_kind,
                "effectStructuralHash": route.effect_structural_hash,
                "stages": route.stages.iter().map(|stage| json!({
                    "processorKind": stage.processor_kind,
                    "effectStructuralHash": stage.effect_structural_hash,
                    "resolvedTempoBpm": stage.tempo_bpm,
                })).collect::<Vec<_>>(),
            }))?
            .as_bytes(),
        ));
    }
    Ok(sha256_prefixed(
        canonical_json(&json!({
            "effectCheckpointDependencyVersion": "1",
            "targetKind": route.target_kind,
            "inputPcmHash": hash_pcm(input),
            "processorKind": route.processor_kind,
            "effectStructuralHash": route.effect_structural_hash,
            "resolvedTempoBpm": route.tempo_bpm,
        }))?
        .as_bytes(),
    ))
}

fn parallel_effect_checkpoint_dependency(
    inputs: &[DecodedAudio],
    route: &EffectCheckpointRoute,
) -> Result<String> {
    Ok(sha256_prefixed(
        canonical_json(&json!({
            "effectCheckpointDependencyVersion": "3",
            "targetKind": route.target_kind,
            "inputPcmHashes": inputs.iter().map(hash_pcm).collect::<Vec<_>>(),
            "processorKind": route.processor_kind,
            "effectStructuralHash": route.effect_structural_hash,
        }))?
        .as_bytes(),
    ))
}

fn parallel_checkpoint_inputs(
    seed: i64,
    project: &ProjectIr,
    sources: &ArrangementAudio,
    route: &EffectCheckpointRoute,
    sample_rate: u32,
    frames: usize,
) -> Result<Vec<DecodedAudio>> {
    let branches = route.parallel_branches.as_ref().ok_or_else(|| {
        EngineError::new(
            "INVALID_IR",
            "parallel bus checkpoint route has no branches",
        )
    })?;
    branches
        .iter()
        .map(|branch| {
            let mut input = empty_audio(sample_rate, frames);
            let patterns = match &branch.input {
                ParallelCheckpointInput::Playable { patterns }
                | ParallelCheckpointInput::Send { patterns, .. } => patterns,
            };
            for pattern in patterns {
                let tap = sources.playable_taps.get(pattern).ok_or_else(|| {
                    EngineError::new(
                        "UNPLACED_BUS_INPUT",
                        format!("missing parallel checkpoint tap: {pattern}"),
                    )
                })?;
                add_audio(&mut input, tap)?;
            }
            if let ParallelCheckpointInput::Send {
                source_gain_db,
                source_pan,
                level_db,
                pre_fader,
                ..
            } = &branch.input
            {
                if !pre_fader {
                    apply_fader_and_pan(
                        seed,
                        &mut input,
                        source_gain_db,
                        source_pan,
                        0,
                        timeline_source_latency_frames(project)?,
                    )?;
                }
                apply_gain_db(
                    seed,
                    &mut input,
                    level_db,
                    timeline_source_latency_frames(project)?,
                )?;
            }
            Ok(input)
        })
        .collect()
}

fn render_parallel_checkpoint_inputs(
    project: &ProjectIr,
    route: &EffectCheckpointRoute,
    sample_rate: u32,
    frame: usize,
    seed: i64,
    object_cache: &mut CacheContext<'_>,
) -> Result<Vec<DecodedAudio>> {
    let mut sources = render_arrangement(project, sample_rate, frame, seed, object_cache)?;
    pad_arrangement_audio(&mut sources, frame);
    parallel_checkpoint_inputs(seed, project, &sources, route, sample_rate, frame)
}

fn width_checkpoint_input(
    seed: i64,
    project: &ProjectIr,
    sources: &ArrangementAudio,
    sample_rate: u32,
    frames: usize,
    source_active_frames: usize,
) -> Result<DecodedAudio> {
    let master = &project.masters[&project.roots.master];
    let root = &project.buses[&master.input];
    let mut output = empty_audio(sample_rate, frames);
    for input in &root.inputs {
        let BusInputIr::Bus { bus } = input else {
            return Err(EngineError::new(
                "INVALID_IR",
                "width checkpoint root acquired an incompatible input",
            ));
        };
        let (rendered, _) = render_authored_route_plan(
            seed,
            project,
            sources,
            bus,
            sample_rate,
            frames,
            source_active_frames,
            false,
        )?;
        if rendered.latency_frames != timeline_source_latency_frames(project)?
            || rendered.tail_frames != 0
        {
            return Err(EngineError::new(
                "INVALID_IR",
                "width checkpoint input acquired latency or tail",
            ));
        }
        add_audio(&mut output, &rendered.post_fader)?;
    }
    Ok(output)
}

fn render_effect_checkpoint_input(
    project: &ProjectIr,
    route: &EffectCheckpointRoute,
    sample_rate: u32,
    frame: usize,
    seed: i64,
    object_cache: &mut CacheContext<'_>,
) -> Result<DecodedAudio> {
    let mut sources = render_arrangement(project, sample_rate, frame, seed, object_cache)?;
    pad_arrangement_audio(&mut sources, frame);
    if route.placement == EffectCheckpointPlacement::WidthBus {
        return width_checkpoint_input(seed, project, &sources, sample_rate, frame, frame);
    }
    if matches!(
        route.placement,
        EffectCheckpointPlacement::RootBus | EffectCheckpointPlacement::SerialBus
    ) {
        return Ok(sources.sum);
    }
    let master = &project.masters[&project.roots.master];
    let (rendered, _) = render_authored_route_plan(
        seed,
        project,
        &sources,
        &master.input,
        sample_rate,
        frame,
        frame,
        false,
    )?;
    if rendered.latency_frames != timeline_source_latency_frames(project)?
        || rendered.tail_frames != 0
    {
        return Err(EngineError::new(
            "INVALID_IR",
            "eligible authored-effect checkpoint input acquired latency or tail",
        ));
    }
    Ok(rendered.post_fader)
}

fn fresh_checkpoint_processors(
    plan: &ExecutionPlan,
    sample_rate: u32,
    seed: i64,
    source_end: usize,
) -> Result<Vec<Box<dyn Processor>>> {
    crate::dsp::graph_timing::admit_plan(plan)?;
    let processors = plan
        .nodes
        .iter()
        .map(|node| factory::create(&node.ir, sample_rate, seed, None))
        .collect::<Result<Vec<_>>>()?;
    crate::dsp::graph_timing::prepare(plan, processors, source_end)
}

#[allow(clippy::too_many_arguments)]
fn publish_checkpoint(
    plan: &ExecutionPlan,
    processors: &[Box<dyn Processor>],
    frame: usize,
    source_end: usize,
    target_hash: &str,
    sample_rate: u32,
    seed: i64,
    profile_hash: &str,
    object_cache: &mut CacheContext<'_>,
) -> Result<()> {
    let identity = checkpoint::identity(
        target_hash,
        frame,
        sample_rate,
        seed,
        object_cache.schema(),
        profile_hash,
    );
    let checkpoint_hash = checkpoint::hash(&identity)?;
    let guard = object_cache.checkpoint_guard(&checkpoint_hash)?;
    let cache_key = guard.cache_key();
    let captured = checkpoint::capture(plan, processors, frame)?;
    let replacement = checkpoint::object(&identity, &checkpoint_hash, captured)?;
    let publish = match guard.lookup()? {
        Lookup::Miss => {
            object_cache.report.miss(cache_key);
            true
        }
        Lookup::Corrupt(reason) => {
            let quarantine = guard.quarantine(&reason)?;
            object_cache.report.corrupt(&cache_key, reason, &quarantine);
            true
        }
        Lookup::Hit(object) => {
            let valid = (|| -> Result<()> {
                checkpoint::validate_object(&object, &identity, &checkpoint_hash)
                    .map_err(|reason| EngineError::new("INVALID_CHECKPOINT", reason))?;
                let mut restored =
                    fresh_checkpoint_processors(plan, sample_rate, seed, source_end)?;
                checkpoint::restore(plan, &mut restored, &object.state, frame)
            })();
            match valid {
                Ok(()) => {
                    object_cache.report.hit(cache_key);
                    false
                }
                Err(error) => {
                    let reason = format!("{}: {}", error.code, error.message);
                    let quarantine = guard.quarantine(&reason)?;
                    object_cache.report.corrupt(&cache_key, reason, &quarantine);
                    true
                }
            }
        }
    };
    if publish {
        guard.publish(&replacement)?;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn execute_with_checkpoint_publication(
    plan: &ExecutionPlan,
    mut processors: Vec<Box<dyn Processor>>,
    sample_rate: u32,
    frames: usize,
    source_active_frames: usize,
    target_hash: &str,
    seed: i64,
    profile_hash: &str,
    object_cache: &mut CacheContext<'_>,
) -> Result<DecodedAudio> {
    let interval = sample_rate as usize * checkpoint::INTERVAL_SECONDS;
    let mut output = DecodedAudio {
        channels: 2,
        sample_rate,
        data: vec![Vec::with_capacity(frames), Vec::with_capacity(frames)],
    };
    let mut frame = 0;
    while frame < frames {
        let next = (frame + interval).min(frames);
        let (segment, next_processors) = runtime::execute_from(
            plan,
            processors,
            sample_rate,
            frame,
            next - frame,
            source_active_frames,
        )?;
        output.data[0].extend_from_slice(&segment.data[0]);
        output.data[1].extend_from_slice(&segment.data[1]);
        processors = next_processors;
        frame = next;
        if frame < frames && frame < source_active_frames {
            publish_checkpoint(
                plan,
                &processors,
                frame,
                source_active_frames,
                target_hash,
                sample_rate,
                seed,
                profile_hash,
                object_cache,
            )?;
        }
    }
    Ok(output)
}

fn audio_prefix(audio: &DecodedAudio, frames: usize) -> DecodedAudio {
    DecodedAudio {
        channels: 2,
        sample_rate: audio.sample_rate,
        data: vec![
            audio.data[0][..frames].to_vec(),
            audio.data[1][..frames].to_vec(),
        ],
    }
}

fn parallel_audio_prefixes(inputs: &[DecodedAudio], frames: usize) -> Vec<DecodedAudio> {
    inputs
        .iter()
        .map(|input| audio_prefix(input, frames))
        .collect()
}

#[allow(clippy::too_many_arguments)]
fn publish_effect_checkpoint(
    project: &ProjectIr,
    input: &DecodedAudio,
    processor: &dyn EffectProcessor,
    frame: usize,
    route: &EffectCheckpointRoute,
    sample_rate: u32,
    seed: i64,
    profile_hash: &str,
    object_cache: &mut CacheContext<'_>,
) -> Result<()> {
    let dependency_hash = effect_checkpoint_dependency(&audio_prefix(input, frame), route)?;
    let identity = checkpoint::effect_identity(
        route.processor_kind,
        &dependency_hash,
        &route.effect_structural_hash,
        frame,
        sample_rate,
        seed,
        object_cache.schema(),
        profile_hash,
    );
    let checkpoint_hash = checkpoint::hash(&identity)?;
    let guard = object_cache.checkpoint_guard(&checkpoint_hash)?;
    let cache_key = guard.cache_key();
    let state =
        checkpoint::capture_effect(&route.effect_structural_hash, processor.checkpoint(), frame)?;
    let replacement = checkpoint::object(&identity, &checkpoint_hash, state)?;
    let publish = match guard.lookup()? {
        Lookup::Miss => {
            object_cache.report.miss(cache_key);
            true
        }
        Lookup::Corrupt(reason) => {
            let quarantine = guard.quarantine(&reason)?;
            object_cache.report.corrupt(&cache_key, reason, &quarantine);
            true
        }
        Lookup::Hit(object) => {
            let valid = (|| -> Result<()> {
                checkpoint::validate_object(&object, &identity, &checkpoint_hash)
                    .map_err(|reason| EngineError::new("INVALID_CHECKPOINT", reason))?;
                let state = checkpoint::restore_effect(
                    &object.state,
                    &route.effect_structural_hash,
                    frame,
                )?;
                let mut restored =
                    new_effect_checkpoint_processor(seed, project, route, sample_rate, None)?;
                if restored.kind() != route.processor_kind {
                    return Err(EngineError::new(
                        "INVALID_CHECKPOINT",
                        "effect checkpoint processor kind is incompatible",
                    ));
                }
                restored.restore_checkpoint(&state)?;
                Ok(())
            })();
            match valid {
                Ok(()) => {
                    object_cache.report.hit(cache_key);
                    false
                }
                Err(error) => {
                    let reason = format!("{}: {}", error.code, error.message);
                    let quarantine = guard.quarantine(&reason)?;
                    object_cache.report.corrupt(&cache_key, reason, &quarantine);
                    true
                }
            }
        }
    };
    if publish {
        guard.publish(&replacement)?;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn publish_parallel_effect_checkpoint(
    project: &ProjectIr,
    inputs: &[DecodedAudio],
    processor: &dyn EffectProcessor,
    frame: usize,
    route: &EffectCheckpointRoute,
    sample_rate: u32,
    seed: i64,
    profile_hash: &str,
    object_cache: &mut CacheContext<'_>,
) -> Result<()> {
    let prefixes = parallel_audio_prefixes(inputs, frame);
    let dependency_hash = parallel_effect_checkpoint_dependency(&prefixes, route)?;
    let identity = checkpoint::effect_identity(
        route.processor_kind,
        &dependency_hash,
        &route.effect_structural_hash,
        frame,
        sample_rate,
        seed,
        object_cache.schema(),
        profile_hash,
    );
    let checkpoint_hash = checkpoint::hash(&identity)?;
    let guard = object_cache.checkpoint_guard(&checkpoint_hash)?;
    let cache_key = guard.cache_key();
    let state =
        checkpoint::capture_effect(&route.effect_structural_hash, processor.checkpoint(), frame)?;
    let replacement = checkpoint::object(&identity, &checkpoint_hash, state)?;
    let publish = match guard.lookup()? {
        Lookup::Miss => {
            object_cache.report.miss(cache_key);
            true
        }
        Lookup::Corrupt(reason) => {
            let quarantine = guard.quarantine(&reason)?;
            object_cache.report.corrupt(&cache_key, reason, &quarantine);
            true
        }
        Lookup::Hit(object) => {
            let valid = (|| -> Result<()> {
                checkpoint::validate_object(&object, &identity, &checkpoint_hash)
                    .map_err(|reason| EngineError::new("INVALID_CHECKPOINT", reason))?;
                let state = checkpoint::restore_effect(
                    &object.state,
                    &route.effect_structural_hash,
                    frame,
                )?;
                let mut restored = new_effect_checkpoint_processor(
                    seed,
                    project,
                    route,
                    sample_rate,
                    Some(prefixes.clone()),
                )?;
                restored.restore_checkpoint(&state)
            })();
            match valid {
                Ok(()) => {
                    object_cache.report.hit(cache_key);
                    false
                }
                Err(error) => {
                    let reason = format!("{}: {}", error.code, error.message);
                    let quarantine = guard.quarantine(&reason)?;
                    object_cache.report.corrupt(&cache_key, reason, &quarantine);
                    true
                }
            }
        }
    };
    if publish {
        guard.publish(&replacement)?;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn apply_checkpointed_effect(
    project: &ProjectIr,
    audio: &mut DecodedAudio,
    input_active_end: usize,
    route: &EffectCheckpointRoute,
    restored: Option<RestoredEffectCheckpoint>,
    pending: Option<PendingCheckpoint>,
    checkpoint_enabled: bool,
    seed: i64,
    profile_hash: &str,
    object_cache: &mut CacheContext<'_>,
) -> Result<(usize, usize)> {
    let input = audio.clone();
    let processor = if let Some(restored) = restored {
        let mut processor = restored.processor;
        processor.process_range_at(
            audio,
            restored.frame,
            audio.frames(),
            0,
            timeline_source_latency_frames(project)?,
        )?;
        processor
    } else if let Some(pending) = pending {
        let mut processor =
            new_effect_checkpoint_processor(seed, project, route, audio.sample_rate, None)?;
        processor.process_range_at(
            audio,
            0,
            pending.frame,
            0,
            timeline_source_latency_frames(project)?,
        )?;
        let state = checkpoint::capture_effect(
            &route.effect_structural_hash,
            processor.checkpoint(),
            pending.frame,
        )?;
        pending.guard.publish(&checkpoint::object(
            &pending.identity,
            &pending.hash,
            state,
        )?)?;
        processor.process_range_at(
            audio,
            pending.frame,
            audio.frames(),
            0,
            timeline_source_latency_frames(project)?,
        )?;
        processor
    } else {
        let mut processor =
            new_effect_checkpoint_processor(seed, project, route, audio.sample_rate, None)?;
        if checkpoint_enabled
            && audio.frames() > audio.sample_rate as usize * checkpoint::INTERVAL_SECONDS
        {
            let interval = audio.sample_rate as usize * checkpoint::INTERVAL_SECONDS;
            let mut frame = 0;
            while frame < audio.frames() {
                let next = (frame + interval).min(audio.frames());
                processor.process_range_at(
                    audio,
                    frame,
                    next,
                    0,
                    timeline_source_latency_frames(project)?,
                )?;
                frame = next;
                if frame < audio.frames() && frame < input_active_end {
                    publish_effect_checkpoint(
                        project,
                        &input,
                        processor.as_ref(),
                        frame,
                        route,
                        audio.sample_rate,
                        seed,
                        profile_hash,
                        object_cache,
                    )?;
                }
            }
        } else {
            processor.process_range_at(
                audio,
                0,
                audio.frames(),
                0,
                timeline_source_latency_frames(project)?,
            )?;
        }
        processor
    };
    let tail = processor.tail_frames();
    let active_end = input_active_end
        .checked_add(tail)
        .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "processor extent is too large"))?;
    for channel in &mut audio.data {
        let truncate_at = active_end.min(channel.len());
        channel[truncate_at..].fill(0.0);
    }
    Ok((0, tail))
}

#[allow(clippy::too_many_arguments)]
fn apply_checkpointed_parallel_effect(
    project: &ProjectIr,
    output: &mut DecodedAudio,
    inputs: Vec<DecodedAudio>,
    input_active_end: usize,
    route: &EffectCheckpointRoute,
    restored: Option<RestoredEffectCheckpoint>,
    pending: Option<PendingCheckpoint>,
    checkpoint_enabled: bool,
    seed: i64,
    profile_hash: &str,
    object_cache: &mut CacheContext<'_>,
) -> Result<(usize, usize)> {
    let publication_inputs = inputs.clone();
    let processor = if let Some(restored) = restored {
        let mut processor = restored.processor;
        processor.replace_parallel_inputs(inputs)?;
        processor.process_range_at(
            output,
            restored.frame,
            output.frames(),
            0,
            timeline_source_latency_frames(project)?,
        )?;
        processor
    } else if let Some(pending) = pending {
        let mut processor = new_effect_checkpoint_processor(
            seed,
            project,
            route,
            output.sample_rate,
            Some(inputs),
        )?;
        processor.process_range_at(
            output,
            0,
            pending.frame,
            0,
            timeline_source_latency_frames(project)?,
        )?;
        let state = checkpoint::capture_effect(
            &route.effect_structural_hash,
            processor.checkpoint(),
            pending.frame,
        )?;
        pending.guard.publish(&checkpoint::object(
            &pending.identity,
            &pending.hash,
            state,
        )?)?;
        processor.process_range_at(
            output,
            pending.frame,
            output.frames(),
            0,
            timeline_source_latency_frames(project)?,
        )?;
        processor
    } else {
        let mut processor = new_effect_checkpoint_processor(
            seed,
            project,
            route,
            output.sample_rate,
            Some(inputs),
        )?;
        if checkpoint_enabled
            && output.frames() > output.sample_rate as usize * checkpoint::INTERVAL_SECONDS
        {
            let interval = output.sample_rate as usize * checkpoint::INTERVAL_SECONDS;
            let mut frame = 0;
            while frame < output.frames() {
                let next = (frame + interval).min(output.frames());
                processor.process_range_at(
                    output,
                    frame,
                    next,
                    0,
                    timeline_source_latency_frames(project)?,
                )?;
                frame = next;
                if frame < output.frames() && frame < input_active_end {
                    publish_parallel_effect_checkpoint(
                        project,
                        &publication_inputs,
                        processor.as_ref(),
                        frame,
                        route,
                        output.sample_rate,
                        seed,
                        profile_hash,
                        object_cache,
                    )?;
                }
            }
        } else {
            processor.process_range_at(
                output,
                0,
                output.frames(),
                0,
                timeline_source_latency_frames(project)?,
            )?;
        }
        processor
    };
    let tail = processor.tail_frames();
    let active_end = input_active_end
        .checked_add(tail)
        .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "processor extent is too large"))?;
    for channel in &mut output.data {
        let truncate_at = active_end.min(channel.len());
        channel[truncate_at..].fill(0.0);
    }
    Ok((0, tail))
}

#[allow(clippy::too_many_arguments)]
fn validate_cached_render(
    object: &RenderObject,
    project: &ProjectIr,
    project_hash: &str,
    graph: &crate::ir::types::GraphIr,
    render_hash: &str,
    checkpoint_hash: Option<&str>,
    target: &str,
    target_latency: usize,
    processed_from_frame: usize,
    start_frame: u64,
    emitted_end_frame: usize,
    range: &SecondsRange,
    canonical_seed: i64,
    options: &RenderOptions,
    profile: EngineProfile,
    analysis_taps: &[AnalysisTapReference],
) -> std::result::Result<RestoredRender, String> {
    let validate = || -> Result<RestoredRender> {
        let frames = emitted_end_frame
            .checked_sub(start_frame as usize)
            .ok_or_else(|| EngineError::new("CACHE_CORRUPT", "cached render extent is invalid"))?;
        let audio = decode_planar_pcm(&object.pcm, 2, options.sample_rate, frames)?;
        let native_pcm_hash = hash_pcm(&audio);
        if sha256_prefixed(&object.pcm) != native_pcm_hash {
            return Err(EngineError::new(
                "CACHE_CORRUPT",
                "cached native PCM hash is inconsistent",
            ));
        }
        let expected_wav = encode_wav(&audio, &options.encoding)?;
        let encoded_file_hash = sha256_prefixed(&expected_wav);
        let measurements = measure(&audio, options.intent != "preview");
        let expected_manifest = make_manifest(
            project,
            project_hash,
            graph,
            render_hash,
            checkpoint_hash,
            target,
            target_latency,
            processed_from_frame,
            start_frame,
            emitted_end_frame,
            range,
            canonical_seed,
            options,
            profile,
            measurements.clone(),
            analysis_taps.to_vec(),
            native_pcm_hash.clone(),
            encoded_file_hash.clone(),
        );
        if object.manifest != manifest_bytes(&expected_manifest)? {
            return Err(EngineError::new(
                "CACHE_CORRUPT",
                "cached render manifest does not match the normalized request and object hashes",
            ));
        }
        let diagnostics = check_ceiling(project, &measurements, &options.intent)?;
        Ok(RestoredRender {
            wav: expected_wav,
            native_pcm_hash,
            encoded_file_hash,
            measurements,
            diagnostics,
        })
    };
    validate().map_err(|error| format!("{}: {}", error.code, error.message))
}

fn readonly_source_duration(
    artifact_root: &Path,
    profile_hash: &str,
    project: &ProjectIr,
    graph: &crate::ir::types::GraphIr,
    sample_rate: u32,
    cache: &mut EstimateCacheKeys,
) -> Result<f64> {
    if project.standalone.source_kind == "playable" {
        let playable = project.standalone.playable.as_ref().ok_or_else(|| {
            EngineError::new("INVALID_IR", "playable standalone source lacks metadata")
        })?;
        let beat = parse_beat(
            &playable.duration_beats.numerator,
            &playable.duration_beats.denominator,
        )?;
        let frame = compile_tempo_map(project)?
            .frame_at(beat, sample_rate)
            .map_err(schedule_error)?;
        return Ok(frame as f64 / f64::from(sample_rate) + playable.tail_seconds);
    }
    if project.standalone.source_kind == "arrangement" {
        let metadata = project.standalone.arrangement.as_ref().ok_or_else(|| {
            EngineError::new("INVALID_IR", "arrangement source lacks duration metadata")
        })?;
        let beat = parse_beat(
            &metadata.duration_beats.numerator,
            &metadata.duration_beats.denominator,
        )?;
        let frame = compile_tempo_map(project)?
            .frame_at(beat, sample_rate)
            .map_err(schedule_error)?;
        return Ok(frame as f64 / f64::from(sample_rate) + metadata.tail_seconds);
    }
    if let Some(duration) = project.standalone.duration_seconds {
        if !duration.is_finite() || duration <= 0.0 {
            return Err(EngineError::new(
                "INVALID_UNIT_VALUE",
                "standalone duration must be positive",
            ));
        }
        return Ok(duration);
    }
    if project.standalone.source_kind == "buffer" {
        let (duration, hit) = buffer_duration_seconds_read_only(
            artifact_root,
            &project.schema_version,
            profile_hash,
            project,
            graph,
        )?;
        let asset = project
            .assets
            .values()
            .next()
            .ok_or_else(|| EngineError::new("MISSING_SAMPLE", "buffer project has no asset"))?;
        cache.record(
            format!(
                "decoded-asset:{}",
                crate::assets::registry::asset_object_hash(asset)?
            ),
            hit,
        );
        return Ok(duration);
    }
    Err(EngineError::new(
        "INVALID_UNIT_VALUE",
        "unbounded signal requires duration",
    ))
}

fn inspect_asset_dependency(
    artifact_root: &Path,
    profile_hash: &str,
    project: &ProjectIr,
    logical_name: &str,
    cache: &mut EstimateCacheKeys,
) -> Result<()> {
    let asset = project.assets.get(logical_name).ok_or_else(|| {
        EngineError::new("MISSING_SAMPLE", format!("missing asset: {logical_name}"))
    })?;
    let key = format!(
        "decoded-asset:{}",
        crate::assets::registry::asset_object_hash(asset)?
    );
    if cache.hits.contains(&key) || cache.misses.contains(&key) {
        return Ok(());
    }
    let (_, hit) =
        load_asset_read_only(artifact_root, &project.schema_version, profile_hash, asset)?;
    cache.record(key, hit);
    Ok(())
}

fn asset_reference(node: &crate::ir::types::NodeIr) -> Option<&Value> {
    match node.kind.as_str() {
        "sample-player" => Some(&node.parameters),
        "convolve" => node.parameters.get("impulse"),
        _ => None,
    }
}

fn asset_name(reference: &Value) -> Result<&str> {
    reference
        .get("logicalName")
        .and_then(Value::as_str)
        .ok_or_else(|| EngineError::new("INVALID_IR", "asset name is missing"))
}

fn inspect_graph_dependencies(
    artifact_root: &Path,
    profile_hash: &str,
    project: &ProjectIr,
    graph: &crate::ir::types::GraphIr,
    sample_rate: u32,
    seed: i64,
    cache: &mut EstimateCacheKeys,
) -> Result<()> {
    for node in graph.nodes.values() {
        if node.kind == "materialization-player" {
            let spec = materialization_spec(
                project,
                node,
                sample_rate,
                seed,
                &project.schema_version,
                profile_hash,
            )?;
            let hit = matches!(
                read_materialization(
                    artifact_root,
                    &project.schema_version,
                    profile_hash,
                    &spec.materialization_hash,
                )?,
                Lookup::Hit(ref object) if validate_materialization_object(object, &spec).is_ok()
            );
            cache.record(
                format!("materialization:{}", spec.materialization_hash),
                hit,
            );
            if !hit {
                for name in &spec.asset_logical_names {
                    inspect_asset_dependency(artifact_root, profile_hash, project, name, cache)?;
                }
            }
            continue;
        }
        if let Some(reference) = asset_reference(node) {
            inspect_asset_dependency(
                artifact_root,
                profile_hash,
                project,
                asset_name(reference)?,
                cache,
            )?;
        }
    }
    Ok(())
}

fn inspect_estimate_dependencies(
    artifact_root: &Path,
    profile_hash: &str,
    project: &ProjectIr,
    sample_rate: u32,
    seed: i64,
    cache: &mut EstimateCacheKeys,
) -> Result<()> {
    let materialization_graphs = project
        .materializations
        .values()
        .map(|record| record.graph.as_str())
        .collect::<BTreeSet<_>>();
    let graphs = project
        .dsp_graphs
        .iter()
        .filter(|(id, _)| !materialization_graphs.contains(id.as_str()))
        .map(|(_, graph)| graph)
        .collect::<Vec<_>>();
    // At most two source inspections coexist. A stored source and its decoded
    // planar PCM need eight bytes per sample, plus bounded metadata/scratch.
    // Larger assets and materialization graphs retain scalar inspection.
    let largest = project.assets.values().try_fold(0_usize, |largest, asset| {
        asset
            .frames
            .checked_mul(asset.channels)?
            .checked_mul(8)?
            .checked_add(1024 * 1024)
            .map(|bytes| largest.max(bytes))
    });
    let parallel = graphs.len() > 1
        && !project.assets.is_empty()
        && project.materializations.is_empty()
        && largest.is_some_and(|bytes| bytes <= 128 * 1024 * 1024);
    if !parallel {
        for graph in graphs {
            inspect_graph_dependencies(
                artifact_root,
                profile_hash,
                project,
                graph,
                sample_rate,
                seed,
                cache,
            )?;
        }
        return Ok(());
    }
    // No materializations on this path. Partition the distinct dependencies
    // rather than the graphs: a chopped sample can occur in hundreds of them.
    // Retain first-use order, including malformed references.
    let mut seen = BTreeSet::new();
    let references = graphs
        .iter()
        .flat_map(|graph| graph.nodes.values().filter_map(asset_reference))
        .filter(|reference| asset_name(reference).map_or(true, |name| seen.insert(name)))
        .collect::<Vec<_>>();
    std::thread::scope(|scope| -> Result<()> {
        let references = &references;
        let workers = [0, 1].map(|worker| {
            scope.spawn(move || {
                references
                    .iter()
                    .enumerate()
                    .filter(|(index, _)| index % 2 == worker)
                    .map(|(index, reference)| {
                        let mut local = EstimateCacheKeys::default();
                        let result = asset_name(reference).and_then(|name| {
                            inspect_asset_dependency(
                                artifact_root,
                                profile_hash,
                                project,
                                name,
                                &mut local,
                            )
                        });
                        (index, result.map(|()| local))
                    })
                    .collect::<Vec<_>>()
            })
        });
        let mut outcomes = Vec::new();
        for worker in workers.map(|worker| worker.join()) {
            outcomes.extend(worker.map_err(|_| {
                EngineError::new(
                    "ESTIMATE_INSPECTION_FAILED",
                    "native estimate inspection worker failed",
                )
            })?);
        }
        // Preserve graph-order error precedence and miss-over-hit aggregation.
        outcomes.sort_by_key(|(index, _)| *index);
        for (_, result) in outcomes {
            let local = result?;
            for key in local.hits {
                cache.record(key, true);
            }
            for key in local.misses {
                cache.record(key, false);
            }
        }
        Ok(())
    })
}

/// Produces a read-only preview of the normalized render plan. Authored-effect
/// checkpoint identities depend on rendered upstream PCM, so this phase keeps
/// their existing exact origin-replay fallback rather than running DSP or
/// broadening checkpoint discovery.
pub(crate) fn estimate(
    project: &ProjectIr,
    project_hash: &str,
    options: &RenderOptions,
    target: &str,
    artifact_root: &Path,
) -> Result<RenderEstimateOutput> {
    estimate_plan(project, project_hash, options, target, artifact_root, false)
}

pub(crate) fn estimate_plan(
    project: &ProjectIr,
    project_hash: &str,
    options: &RenderOptions,
    target: &str,
    artifact_root: &Path,
    for_playback: bool,
) -> Result<RenderEstimateOutput> {
    let master = project
        .masters
        .get(&project.roots.master)
        .ok_or_else(|| EngineError::new("INVALID_IR", "master root is missing"))?;
    let bus = project
        .buses
        .get(&master.input)
        .ok_or_else(|| EngineError::new("INVALID_IR", "master input bus is missing"))?;
    let graph = match bus.inputs.first() {
        Some(BusInputIr::Graph { graph, .. }) => project.dsp_graphs.get(graph),
        _ => project.dsp_graphs.values().next(),
    }
    .ok_or_else(|| EngineError::new("INVALID_IR", "render source graph is missing"))?;
    let root_id = resolve_target(project, graph, target)?;
    let plan = compile_plan(graph, &root_id)?;
    let timeline_source = matches!(
        project.standalone.source_kind.as_str(),
        "playable" | "arrangement"
    );
    let consumes_root_seed = if timeline_source {
        project
            .dsp_graphs
            .values()
            .flat_map(|graph| graph.nodes.values())
            .any(|node| node.purity == "seeded")
    } else {
        plan.nodes.iter().any(|node| node.ir.purity == "seeded")
    };
    let route_consumes_seed =
        project.buses.values().any(|bus| bus.gain_db.consumes_root_seed() || bus.pan.consumes_root_seed()
            || bus.width.as_ref().is_some_and(|width| width.amount.consumes_root_seed())
            || bus.inputs.iter().any(|input| matches!(input, BusInputIr::Send {level_db,..} if level_db.consumes_root_seed())))
            || crate::dsp::stochastic_control::consumes_root_seed(&serde_json::to_value(
                &project.effects,
            )?);
    let canonical_seed = if consumes_root_seed || route_consumes_seed {
        options.seed
    } else {
        0
    };
    let profile = engine_profile()?;
    let profile_hash = engine_profile_hash(&profile)?;
    let mut cache = EstimateCacheKeys::default();
    let source_duration = readonly_source_duration(
        artifact_root,
        &profile_hash,
        project,
        graph,
        options.sample_rate,
        &mut cache,
    )?;
    let range = resolve_range(
        project,
        &options.range,
        source_duration,
        options.sample_rate,
    )?;
    let start_frame = range.start_frame;
    let end_frame = range.end_frame;
    if end_frame <= start_frame {
        return Err(EngineError::new(
            "INVALID_TIME_RANGE",
            "render range is empty",
        ));
    }
    if end_frame > options.sample_rate as u64 * 60 * 60 {
        return Err(EngineError::new(
            "RESOURCE_LIMIT",
            "v0.1 render duration is limited to one hour",
        ));
    }
    let arrangement_routing = project.standalone.source_kind == "arrangement";
    let routed_taps_selected = arrangement_routing && tap::selected(&options.intent);
    let target_latency = target_latency_frames(project, target, options.sample_rate)?;
    if target_latency > options.sample_rate as usize * 60 {
        return Err(EngineError::new(
            "RESOURCE_LIMIT",
            "cumulative target latency is limited to one minute",
        ));
    }
    let duration_frames =
        round_ties_even(source_duration * f64::from(options.sample_rate))? as usize;
    let tail_frames = requested_tail_frames_read_only(
        artifact_root,
        &project.schema_version,
        &profile_hash,
        project,
        target,
        options,
        &mut cache,
    )?;
    let emitted_end_frame = (end_frame as usize)
        .checked_add(tail_frames)
        .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "render tail is too large"))?;
    if emitted_end_frame > options.sample_rate as usize * 60 * 60 {
        return Err(EngineError::new(
            "RESOURCE_LIMIT",
            "render output including tail is limited to one hour",
        ));
    }
    crate::dsp::stochastic_admission::project(
        project,
        options.sample_rate,
        duration_frames.max(emitted_end_frame),
    )?;
    let target_structural_hash = &graph.nodes[&root_id].structural_hash;
    let checkpoint_enabled = !routed_taps_selected
        && !timeline_source
        && checkpoint::eligible(&plan)
        && bus.chain.is_empty()
        && (target != project.roots.master || master.chain.is_empty())
        && bus.width.as_ref().is_none()
        && duration_frames <= options.sample_rate as usize * 10;
    let checkpoint_frame = checkpoint_enabled
        .then(|| checkpoint::frame_before(start_frame as usize, options.sample_rate))
        .flatten();
    let pcm_dependent_checkpoint_possible = !routed_taps_selected
        && checkpoint::frame_before(start_frame as usize, options.sample_rate).is_some()
        && effect_checkpoint_route(project, target, duration_frames, options.sample_rate)?
            .is_some();
    let mut restored_checkpoint_hash = None;
    let mut processed_from_frame = 0_usize;
    if let Some(frame) = checkpoint_frame {
        let identity = checkpoint::identity(
            target_structural_hash,
            frame,
            options.sample_rate,
            canonical_seed,
            &project.schema_version,
            &profile_hash,
        );
        let hash = checkpoint::hash(&identity)?;
        let key = format!("checkpoint:{hash}");
        let hit =
            match read_checkpoint(artifact_root, &project.schema_version, &profile_hash, &hash)? {
                Lookup::Hit(object)
                    if checkpoint::validate_object(&object, &identity, &hash).is_ok() =>
                {
                    let mut planning_cache =
                        CacheContext::new(artifact_root, &project.schema_version, &profile_hash);
                    prepare_processors(
                        &plan,
                        project,
                        options.sample_rate,
                        canonical_seed,
                        &mut planning_cache,
                        duration_frames,
                    )
                    .and_then(|mut processors| {
                        checkpoint::restore(&plan, &mut processors, &object.state, frame)
                    })
                    .is_ok()
                }
                Lookup::Hit(_) | Lookup::Miss | Lookup::Corrupt(_) => false,
            };
        cache.record(key, hit);
        if hit {
            restored_checkpoint_hash = Some(hash);
            processed_from_frame = frame;
        }
    }
    let analysis_tap_plan = if !tap::selected(&options.intent) {
        Vec::new()
    } else if arrangement_routing {
        tap::routing_plan(project, target)?
    } else {
        tap::target_plan(project, target, &root_id)
    };
    let request = render_request(
        project_hash,
        target_structural_hash,
        &range,
        emitted_end_frame,
        tail_frames,
        target_latency,
        canonical_seed,
        options,
        &profile_hash,
        (arrangement_routing && target != project.roots.master).then_some(target),
        restored_checkpoint_hash.as_deref(),
        &analysis_tap_plan,
    );
    let render_hash = sha256_prefixed(canonical_json(&request)?.as_bytes());
    let render_key = format!("render:{render_hash}");
    let mut verified_references = None;
    let mut render_hit = if pcm_dependent_checkpoint_possible {
        false
    } else {
        match read_render(
            artifact_root,
            &project.schema_version,
            &profile_hash,
            &render_hash,
        )? {
            Lookup::Hit(object) => match manifest_analysis_tap_references(&object.manifest) {
                Ok(references)
                    if references.len() == analysis_tap_plan.len()
                        && validate_cached_render(
                            &object,
                            project,
                            project_hash,
                            graph,
                            &render_hash,
                            restored_checkpoint_hash.as_deref(),
                            target,
                            target_latency,
                            processed_from_frame,
                            start_frame,
                            emitted_end_frame,
                            &range,
                            canonical_seed,
                            options,
                            profile.clone(),
                            &references,
                        )
                        .is_ok() =>
                {
                    verified_references = Some(references);
                    true
                }
                _ => false,
            },
            Lookup::Miss | Lookup::Corrupt(_) => false,
        }
    };
    cache.record(render_key.clone(), render_hit);

    for (index, planned) in analysis_tap_plan.iter().enumerate() {
        let reference = verified_references
            .as_ref()
            .and_then(|references| references.get(index));
        let (key, hit) = tap::inspect_read_only(
            reference,
            &planned.address,
            &render_hash,
            target_structural_hash,
            start_frame,
            emitted_end_frame,
            options.sample_rate,
            &project.schema_version,
            &profile_hash,
            artifact_root,
        )?;
        cache.record(key, hit);
        if render_hit && !hit && planned.capture != Capture::EmittedTarget {
            render_hit = false;
            cache.record(render_key.clone(), false);
        }
    }

    // Playback reads source clips even when an offline master is cached.
    // Always verify their locked PCM and geometry before accepting the plan.
    if !render_hit || (for_playback && !project.clips.is_empty()) {
        inspect_estimate_dependencies(
            artifact_root,
            &profile_hash,
            project,
            options.sample_rate,
            canonical_seed,
            &mut cache,
        )?;
    }

    let processing_source_end = if project
        .effects
        .values()
        .any(|effect| matches!(effect, crate::ir::types::EffectIr::Limiter(_)))
    {
        duration_frames.max(emitted_end_frame)
    } else {
        emitted_end_frame
    };
    let processing_end = processing_source_end
        .checked_add(target_latency)
        .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "render extent is too large"))?;
    let audio_seconds = if render_hit {
        0.0
    } else {
        processing_end.saturating_sub(processed_from_frame) as f64 / f64::from(options.sample_rate)
    };
    let preroll_ms = if render_hit {
        0.0
    } else {
        start_frame.saturating_sub(processed_from_frame as u64) as f64 * 1000.0
            / f64::from(options.sample_rate)
    };
    let work_units = plan.nodes.len() + project.effects.len() + project.buses.len();
    let cache_checks = cache.hits.len() + cache.misses.len();
    let estimated_wall_clock_ms = estimated_wall_clock_v1(
        render_hit,
        cache_checks,
        audio_seconds,
        work_units,
        options.quality == "final",
        tap::selected(&options.intent),
    );
    Ok(RenderEstimateOutput {
        cache_hits: cache.hits.len(),
        cache_misses: cache.misses.len(),
        audio_seconds_to_process: audio_seconds,
        estimated_wall_clock_ms,
        source_duration_frames: duration_frames,
        source_duration_seconds: source_duration,
        target_latency_frames: target_latency,
        preroll: (start_frame > 0).then_some(EstimateMs {
            unit: "ms",
            value: preroll_ms,
        }),
        inspection_files: tap::selected(&options.intent).then_some(analysis_tap_plan.len()),
    })
}

pub(crate) fn render(
    project: &ProjectIr,
    project_hash: &str,
    options: &RenderOptions,
    target: &str,
    artifact_root: &Path,
    started: std::time::Instant,
) -> Result<RenderOutput> {
    let audit_enabled = audit::begin_from_environment();
    let command_setup_ms = started.elapsed().as_secs_f64() * 1000.0;
    let planning_started = std::time::Instant::now();
    let master = project
        .masters
        .get(&project.roots.master)
        .ok_or_else(|| EngineError::new("INVALID_IR", "master root is missing"))?;
    let bus = project
        .buses
        .get(&master.input)
        .ok_or_else(|| EngineError::new("INVALID_IR", "master input bus is missing"))?;
    let graph = match bus.inputs.first() {
        Some(BusInputIr::Graph { graph, .. }) => project.dsp_graphs.get(graph),
        _ => project.dsp_graphs.values().next(),
    }
    .ok_or_else(|| EngineError::new("INVALID_IR", "render source graph is missing"))?;
    let root_id = resolve_target(project, graph, target)?;
    let plan = compile_plan(graph, &root_id)?;
    let timeline_source = matches!(
        project.standalone.source_kind.as_str(),
        "playable" | "arrangement"
    );
    let consumes_root_seed = if timeline_source {
        project
            .dsp_graphs
            .values()
            .flat_map(|graph| graph.nodes.values())
            .any(|node| node.purity == "seeded")
    } else {
        plan.nodes.iter().any(|node| node.ir.purity == "seeded")
    };
    let route_consumes_seed =
        project.buses.values().any(|bus| bus.gain_db.consumes_root_seed() || bus.pan.consumes_root_seed()
            || bus.width.as_ref().is_some_and(|width| width.amount.consumes_root_seed())
            || bus.inputs.iter().any(|input| matches!(input, BusInputIr::Send {level_db,..} if level_db.consumes_root_seed())))
            || crate::dsp::stochastic_control::consumes_root_seed(&serde_json::to_value(
                &project.effects,
            )?);
    let canonical_seed = if consumes_root_seed || route_consumes_seed {
        options.seed
    } else {
        0
    };
    let profile = engine_profile()?;
    let profile_hash = engine_profile_hash(&profile)?;
    let mut object_cache = CacheContext::new(artifact_root, &project.schema_version, &profile_hash);
    let source_duration = resolve_duration(project, graph, &mut object_cache, options.sample_rate)?;
    let range = resolve_range(
        project,
        &options.range,
        source_duration,
        options.sample_rate,
    )?;
    let start_frame = range.start_frame;
    let end_frame = range.end_frame;
    if end_frame <= start_frame {
        return Err(EngineError::new(
            "INVALID_TIME_RANGE",
            "render range is empty",
        ));
    }
    if end_frame > options.sample_rate as u64 * 60 * 60 {
        return Err(EngineError::new(
            "RESOURCE_LIMIT",
            "v0.1 render duration is limited to one hour",
        ));
    }
    let arrangement_routing = project.standalone.source_kind == "arrangement";
    let routed_taps_selected = arrangement_routing && tap::selected(&options.intent);
    let master_target = target == project.roots.master;
    let target_latency = target_latency_frames(project, target, options.sample_rate)?;
    if target_latency > options.sample_rate as usize * 60 {
        return Err(EngineError::new(
            "RESOURCE_LIMIT",
            "cumulative target latency is limited to one minute",
        ));
    }
    let duration_frames =
        round_ties_even(source_duration * f64::from(options.sample_rate))? as usize;
    let tail_frames = requested_tail_frames(project, target, options, &mut object_cache)?;
    let emitted_end_frame = (end_frame as usize)
        .checked_add(tail_frames)
        .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "render tail is too large"))?;
    if emitted_end_frame > options.sample_rate as usize * 60 * 60 {
        return Err(EngineError::new(
            "RESOURCE_LIMIT",
            "render output including tail is limited to one hour",
        ));
    }
    let has_limiter = project
        .effects
        .values()
        .any(|effect| matches!(effect, crate::ir::types::EffectIr::Limiter(_)));
    let processing_source_end = if has_limiter {
        duration_frames.max(emitted_end_frame)
    } else {
        emitted_end_frame
    };
    let processing_end = processing_source_end
        .checked_add(target_latency)
        .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "render extent is too large"))?;
    crate::dsp::stochastic_admission::project(project, options.sample_rate, processing_end)?;
    let source_frames = duration_frames;
    let finalization_scope = if has_limiter {
        "full-project"
    } else {
        "requested-range"
    };
    let target_structural_hash = &graph.nodes[&root_id].structural_hash;
    let checkpoint_enabled = !routed_taps_selected
        && !timeline_source
        && checkpoint::eligible(&plan)
        && bus.chain.is_empty()
        && (!master_target || master.chain.is_empty())
        && bus.width.as_ref().is_none()
        && duration_frames <= options.sample_rate as usize * 10;
    let source_latency = timeline_source_latency_frames(project)?;
    let mut effect_checkpoint_route = if routed_taps_selected {
        None
    } else {
        effect_checkpoint_route(project, target, duration_frames, options.sample_rate)?
    };
    if let Some(route) = &mut effect_checkpoint_route {
        route.input_active_end = route
            .input_active_end
            .checked_add(source_latency)
            .ok_or_else(|| {
                EngineError::new(
                    "RESOURCE_LIMIT",
                    "effect checkpoint input extent is too large",
                )
            })?;
    }
    let effect_checkpoint_enabled = effect_checkpoint_route.is_some();
    let checkpoint_frame = checkpoint_enabled
        .then(|| checkpoint::frame_before(start_frame as usize, options.sample_rate))
        .flatten();
    let mut restored_checkpoint: Option<RestoredCheckpoint> = None;
    let mut checkpoint_publication: Option<PendingCheckpoint> = None;
    let mut restored_effect_checkpoint: Option<RestoredEffectCheckpoint> = None;
    let mut effect_checkpoint_publication: Option<PendingCheckpoint> = None;
    if let Some(frame) = checkpoint_frame {
        let identity = checkpoint::identity(
            target_structural_hash,
            frame,
            options.sample_rate,
            canonical_seed,
            object_cache.schema(),
            &profile_hash,
        );
        let checkpoint_hash = checkpoint::hash(&identity)?;
        let guard = object_cache.checkpoint_guard(&checkpoint_hash)?;
        let cache_key = guard.cache_key();
        match guard.lookup()? {
            Lookup::Miss => {
                object_cache.report.miss(cache_key);
                checkpoint_publication = Some(PendingCheckpoint {
                    frame,
                    identity,
                    hash: checkpoint_hash,
                    guard,
                });
            }
            Lookup::Corrupt(reason) => {
                let quarantine = guard.quarantine(&reason)?;
                object_cache.report.corrupt(&cache_key, reason, &quarantine);
                checkpoint_publication = Some(PendingCheckpoint {
                    frame,
                    identity,
                    hash: checkpoint_hash,
                    guard,
                });
            }
            Lookup::Hit(object) => {
                let restored = (|| -> Result<Vec<Box<dyn Processor>>> {
                    checkpoint::validate_object(&object, &identity, &checkpoint_hash)
                        .map_err(|reason| EngineError::new("INVALID_CHECKPOINT", reason))?;
                    let mut processors = prepare_processors(
                        &plan,
                        project,
                        options.sample_rate,
                        canonical_seed,
                        &mut object_cache,
                        duration_frames,
                    )?;
                    checkpoint::restore(&plan, &mut processors, &object.state, frame)?;
                    Ok(processors)
                })();
                match restored {
                    Ok(processors) => {
                        object_cache.report.hit(cache_key);
                        restored_checkpoint = Some(RestoredCheckpoint {
                            frame,
                            processors,
                            hash: checkpoint_hash,
                        });
                    }
                    Err(error) => {
                        let reason = format!("{}: {}", error.code, error.message);
                        let quarantine = guard.quarantine(&reason)?;
                        object_cache.report.corrupt(&cache_key, reason, &quarantine);
                        checkpoint_publication = Some(PendingCheckpoint {
                            frame,
                            identity,
                            hash: checkpoint_hash,
                            guard,
                        });
                    }
                }
            }
        }
    }
    if let Some((route, frame)) = effect_checkpoint_route.as_ref().zip(
        effect_checkpoint_enabled
            .then(|| checkpoint::frame_before(start_frame as usize, options.sample_rate))
            .flatten(),
    ) {
        let parallel_inputs = if route.placement == EffectCheckpointPlacement::ParallelBus {
            Some(render_parallel_checkpoint_inputs(
                project,
                route,
                options.sample_rate,
                frame,
                canonical_seed,
                &mut object_cache,
            )?)
        } else {
            None
        };
        let dependency_hash = if let Some(inputs) = parallel_inputs.as_ref() {
            parallel_effect_checkpoint_dependency(inputs, route)?
        } else {
            let input = render_effect_checkpoint_input(
                project,
                route,
                options.sample_rate,
                frame,
                canonical_seed,
                &mut object_cache,
            )?;
            effect_checkpoint_dependency(&input, route)?
        };
        let identity = checkpoint::effect_identity(
            route.processor_kind,
            &dependency_hash,
            &route.effect_structural_hash,
            frame,
            options.sample_rate,
            canonical_seed,
            object_cache.schema(),
            &profile_hash,
        );
        let checkpoint_hash = checkpoint::hash(&identity)?;
        let guard = object_cache.checkpoint_guard(&checkpoint_hash)?;
        let cache_key = guard.cache_key();
        match guard.lookup()? {
            Lookup::Miss => {
                object_cache.report.miss(cache_key);
                effect_checkpoint_publication = Some(PendingCheckpoint {
                    frame,
                    identity,
                    hash: checkpoint_hash,
                    guard,
                });
            }
            Lookup::Corrupt(reason) => {
                let quarantine = guard.quarantine(&reason)?;
                object_cache.report.corrupt(&cache_key, reason, &quarantine);
                effect_checkpoint_publication = Some(PendingCheckpoint {
                    frame,
                    identity,
                    hash: checkpoint_hash,
                    guard,
                });
            }
            Lookup::Hit(object) => {
                let restored = (|| -> Result<Box<dyn EffectProcessor>> {
                    checkpoint::validate_object(&object, &identity, &checkpoint_hash)
                        .map_err(|reason| EngineError::new("INVALID_CHECKPOINT", reason))?;
                    let state = checkpoint::restore_effect(
                        &object.state,
                        &route.effect_structural_hash,
                        frame,
                    )?;
                    let mut processor = new_effect_checkpoint_processor(
                        canonical_seed,
                        project,
                        route,
                        options.sample_rate,
                        parallel_inputs.clone(),
                    )?;
                    if processor.kind() != route.processor_kind {
                        return Err(EngineError::new(
                            "INVALID_CHECKPOINT",
                            "effect checkpoint processor kind is incompatible",
                        ));
                    }
                    processor.restore_checkpoint(&state)?;
                    Ok(processor)
                })();
                match restored {
                    Ok(processor) => {
                        object_cache.report.hit(cache_key);
                        restored_effect_checkpoint = Some(RestoredEffectCheckpoint {
                            frame,
                            processor,
                            hash: checkpoint_hash,
                        });
                    }
                    Err(error) => {
                        let reason = format!("{}: {}", error.code, error.message);
                        let quarantine = guard.quarantine(&reason)?;
                        object_cache.report.corrupt(&cache_key, reason, &quarantine);
                        effect_checkpoint_publication = Some(PendingCheckpoint {
                            frame,
                            identity,
                            hash: checkpoint_hash,
                            guard,
                        });
                    }
                }
            }
        }
    }
    let restored_checkpoint_hash = restored_checkpoint
        .as_ref()
        .map(|checkpoint| checkpoint.hash.clone())
        .or_else(|| {
            restored_effect_checkpoint
                .as_ref()
                .map(|checkpoint| checkpoint.hash.clone())
        });
    let restored_checkpoint_frame = restored_checkpoint
        .as_ref()
        .map(|checkpoint| checkpoint.frame)
        .or_else(|| {
            restored_effect_checkpoint
                .as_ref()
                .map(|checkpoint| checkpoint.frame)
        })
        .unwrap_or(0);
    let analysis_tap_plan = if !tap::selected(&options.intent) {
        Vec::new()
    } else if arrangement_routing {
        tap::routing_plan(project, target)?
    } else {
        tap::target_plan(project, target, &root_id)
    };
    let request = render_request(
        project_hash,
        target_structural_hash,
        &range,
        emitted_end_frame,
        tail_frames,
        target_latency,
        canonical_seed,
        options,
        &profile_hash,
        (arrangement_routing && target != project.roots.master).then_some(target),
        restored_checkpoint_hash.as_deref(),
        &analysis_tap_plan,
    );
    let render_hash = sha256_prefixed(canonical_json(&request)?.as_bytes());
    let cache_key = format!("render:{render_hash}");
    let renders = artifact_root.join("renders");
    let slug = encode_filename(target);
    let output_path = renders.join(format!("{}-{slug}.wav", &render_hash[7..]));
    let manifest_path = renders.join(format!("{}.manifest.json", &render_hash[7..]));
    let cache_guard = object_cache.render_guard(&render_hash)?;
    let cached_object = match cache_guard.lookup()? {
        Lookup::Miss => {
            object_cache.report.miss(cache_key.clone());
            None
        }
        Lookup::Hit(object) => {
            let restored = (|| -> Result<_> {
                let references = manifest_analysis_tap_references(&object.manifest)?;
                if references.len() != analysis_tap_plan.len() {
                    return Err(EngineError::new(
                        "CACHE_CORRUPT",
                        "cached analysis tap count does not match the requested plan",
                    ));
                }
                let restored = validate_cached_render(
                    &object,
                    project,
                    project_hash,
                    graph,
                    &render_hash,
                    restored_checkpoint_hash.as_deref(),
                    target,
                    target_latency,
                    restored_checkpoint_frame,
                    start_frame,
                    emitted_end_frame,
                    &range,
                    canonical_seed,
                    options,
                    profile.clone(),
                    &references,
                )
                .map_err(|reason| EngineError::new("CACHE_CORRUPT", reason))?;
                Ok((restored, references))
            })();
            match restored {
                Ok((restored, references)) => Some((object, restored, references)),
                Err(error) => {
                    let reason = format!("{}: {}", error.code, error.message);
                    let quarantine = cache_guard.quarantine(&reason)?;
                    object_cache.report.corrupt(&cache_key, reason, &quarantine);
                    None
                }
            }
        }
        Lookup::Corrupt(reason) => {
            let quarantine = cache_guard.quarantine(&reason)?;
            object_cache.report.corrupt(&cache_key, reason, &quarantine);
            None
        }
    };
    if let Some((object, restored, references)) = cached_object {
        let mut analysis_taps = Vec::new();
        let mut missing_internal = false;
        for (planned, reference) in analysis_tap_plan.iter().zip(references) {
            match tap::restore(
                reference.clone(),
                &planned.address,
                &render_hash,
                target_structural_hash,
                start_frame,
                emitted_end_frame,
                options.sample_rate,
                &profile_hash,
                &mut object_cache,
            )? {
                Some(restored_tap) => analysis_taps.push(restored_tap),
                None if planned.capture == Capture::EmittedTarget => {
                    let repaired = tap::create(
                        planned.address.clone(),
                        &render_hash,
                        target_structural_hash,
                        start_frame,
                        emitted_end_frame,
                        options.sample_rate,
                        &profile_hash,
                        &restored.measurements,
                        None,
                        &mut object_cache,
                    )?;
                    if repaired.reference != reference {
                        missing_internal = true;
                        break;
                    }
                    analysis_taps.push(repaired);
                }
                None => {
                    missing_internal = true;
                    break;
                }
            }
        }
        if !missing_internal {
            object_cache.report.hit(cache_key);
            let publication_started = std::time::Instant::now();
            atomic_write(&output_path, &restored.wav)?;
            cache_guard.touch();
            atomic_write(&manifest_path, &object.manifest)?;
            let publication_ms = publication_started.elapsed().as_secs_f64() * 1000.0;
            let mut diagnostics = restored.diagnostics;
            diagnostics.extend(object_cache.report.diagnostics());
            let execution_audit = finish_execution_audit(
                audit_enabled,
                duration_frames,
                start_frame,
                end_frame,
                emitted_end_frame,
                None,
                None,
                target_latency,
                tail_frames,
                finalization_scope,
                audit::StageTimings {
                    command_setup_ms,
                    planning_and_cache_ms: planning_started.elapsed().as_secs_f64() * 1000.0
                        - publication_ms,
                    publication_ms,
                    ..audit::StageTimings::default()
                },
            );
            return Ok(RenderOutput {
                render_hash,
                native_pcm_hash: restored.native_pcm_hash,
                encoded_file_hash: restored.encoded_file_hash,
                target: target.to_owned(),
                latency: LatencyManifest::new(target_latency, options.sample_rate),
                path: output_path,
                manifest_path,
                measurements: restored.measurements,
                analysis_taps,
                cached: true,
                cache: Cache {
                    hits: object_cache.report.hits(),
                    misses: object_cache.report.misses(),
                },
                diagnostics,
                reproducibility: "exact",
                temporal_accuracy: super::manifest::temporal_accuracy(
                    range.start_seconds,
                    restored_checkpoint_frame as f64 / f64::from(options.sample_rate),
                ),
                wall_clock_ms: started.elapsed().as_secs_f64() * 1000.0,
                execution_audit,
            });
        }
        let reason = "referenced internal analysis tap is unavailable";
        let quarantine = cache_guard.quarantine(reason)?;
        object_cache
            .report
            .corrupt(&cache_key, reason.to_owned(), &quarantine);
    }

    #[cfg(test)]
    DSP_EXECUTIONS.set(DSP_EXECUTIONS.get() + 1);

    let planning_and_cache_ms = planning_started.elapsed().as_secs_f64() * 1000.0;
    let dsp_started = std::time::Instant::now();
    let mut processing_start = 0_usize;
    let processed_from_frame = restored_checkpoint_frame;
    let mut routed_bus_cache = None;
    let (mut audio, mut actual_latency, mut actual_tail) =
        if project.standalone.source_kind == "playable" {
            let mut session = open_playable_session(
                project,
                options.sample_rate,
                canonical_seed,
                &mut object_cache,
            )?;
            let latency = session.latency_frames();
            let required_frames = source_frames
                .checked_add(latency)
                .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "playable extent is too large"))?
                .min(processing_end);
            let mut audio = session.advance(required_frames)?;
            pad_audio(&mut audio, processing_end);
            (audio, latency, 0)
        } else if arrangement_routing {
            let mut sources = render_arrangement(
                project,
                options.sample_rate,
                source_frames
                    .checked_add(source_latency)
                    .ok_or_else(|| {
                        EngineError::new("RESOURCE_LIMIT", "arrangement source extent is too large")
                    })?
                    .min(processing_end),
                canonical_seed,
                &mut object_cache,
            )?;
            pad_arrangement_audio(&mut sources, processing_end);
            if effect_checkpoint_route
                .as_ref()
                .is_some_and(|route| route.placement == EffectCheckpointPlacement::ParallelBus)
            {
                let route = effect_checkpoint_route.as_ref().expect("route was checked");
                let inputs = parallel_checkpoint_inputs(
                    canonical_seed,
                    project,
                    &sources,
                    route,
                    options.sample_rate,
                    processing_end,
                )?;
                let mut audio = sources.sum;
                let (chain_latency, chain_tail) = apply_checkpointed_parallel_effect(
                    project,
                    &mut audio,
                    inputs,
                    source_frames.checked_add(source_latency).ok_or_else(|| {
                        EngineError::new("RESOURCE_LIMIT", "checkpoint source extent is too large")
                    })?,
                    route,
                    restored_effect_checkpoint.take(),
                    effect_checkpoint_publication.take(),
                    effect_checkpoint_enabled,
                    canonical_seed,
                    &profile_hash,
                    &mut object_cache,
                )?;
                if matches!(
                    route.target_kind,
                    "arrangement-parallel-root-bus-chain" | "arrangement-send-root-bus-chain"
                ) {
                    apply_bus_fader_and_pan(
                        canonical_seed,
                        &mut audio,
                        bus,
                        source_latency + chain_latency,
                    )?;
                }
                (audio, source_latency + chain_latency, chain_tail)
            } else if effect_checkpoint_route.as_ref().is_some_and(|route| {
                matches!(
                    route.placement,
                    EffectCheckpointPlacement::RootBus
                        | EffectCheckpointPlacement::WidthBus
                        | EffectCheckpointPlacement::SerialBus
                )
            }) {
                let route = effect_checkpoint_route.as_ref().expect("route was checked");
                let mut audio = if route.placement == EffectCheckpointPlacement::WidthBus {
                    width_checkpoint_input(
                        canonical_seed,
                        project,
                        &sources,
                        options.sample_rate,
                        processing_end,
                        source_frames,
                    )?
                } else {
                    sources.sum
                };
                let (chain_latency, chain_tail) = apply_checkpointed_effect(
                    project,
                    &mut audio,
                    source_frames.checked_add(source_latency).ok_or_else(|| {
                        EngineError::new("RESOURCE_LIMIT", "checkpoint source extent is too large")
                    })?,
                    route,
                    restored_effect_checkpoint.take(),
                    effect_checkpoint_publication.take(),
                    effect_checkpoint_enabled,
                    canonical_seed,
                    &profile_hash,
                    &mut object_cache,
                )?;
                if matches!(
                    route.placement,
                    EffectCheckpointPlacement::RootBus | EffectCheckpointPlacement::WidthBus
                ) {
                    apply_bus_fader_and_pan(
                        canonical_seed,
                        &mut audio,
                        bus,
                        source_latency + chain_latency,
                    )?;
                }
                (audio, source_latency + chain_latency, chain_tail)
            } else {
                let target_bus = if target == project.roots.master {
                    &master.input
                } else if project.buses.contains_key(target) {
                    target
                } else {
                    return Err(EngineError::new(
                        "INVALID_RENDER_TARGET",
                        format!("unknown arrangement target: {target}"),
                    ));
                };
                let (rendered, bus_cache) = render_authored_route_plan(
                    canonical_seed,
                    project,
                    &sources,
                    target_bus,
                    options.sample_rate,
                    processing_end,
                    source_frames,
                    routed_taps_selected,
                )?;
                if routed_taps_selected {
                    routed_bus_cache = Some(bus_cache);
                }
                (
                    rendered.post_fader,
                    rendered.latency_frames,
                    rendered.tail_frames,
                )
            }
        } else {
            let graph_latency = crate::dsp::graph_timing::latency_frames(&plan)?;
            let audio = if let Some(checkpoint) = restored_checkpoint {
                processing_start = checkpoint.frame;
                runtime::execute_from(
                    &plan,
                    checkpoint.processors,
                    options.sample_rate,
                    checkpoint.frame,
                    processing_end - checkpoint.frame,
                    source_frames,
                )?
                .0
            } else if let Some(checkpoint) = checkpoint_publication {
                let processors = prepare_processors(
                    &plan,
                    project,
                    options.sample_rate,
                    canonical_seed,
                    &mut object_cache,
                    source_frames,
                )?;
                let (mut prefix, processors) = runtime::execute_from(
                    &plan,
                    processors,
                    options.sample_rate,
                    0,
                    checkpoint.frame,
                    source_frames,
                )?;
                let state = checkpoint::capture(&plan, &processors, checkpoint.frame)?;
                checkpoint.guard.publish(&checkpoint::object(
                    &checkpoint.identity,
                    &checkpoint.hash,
                    state,
                )?)?;
                let (suffix, _) = runtime::execute_from(
                    &plan,
                    processors,
                    options.sample_rate,
                    checkpoint.frame,
                    processing_end - checkpoint.frame,
                    source_frames,
                )?;
                prefix.data[0].extend_from_slice(&suffix.data[0]);
                prefix.data[1].extend_from_slice(&suffix.data[1]);
                prefix
            } else if checkpoint_enabled
                && processing_end > options.sample_rate as usize * checkpoint::INTERVAL_SECONDS
            {
                let processors = prepare_processors(
                    &plan,
                    project,
                    options.sample_rate,
                    canonical_seed,
                    &mut object_cache,
                    source_frames,
                )?;
                execute_with_checkpoint_publication(
                    &plan,
                    processors,
                    options.sample_rate,
                    processing_end,
                    source_frames,
                    target_structural_hash,
                    canonical_seed,
                    &profile_hash,
                    &mut object_cache,
                )?
            } else {
                let mut execution = prepare_graph_execution(
                    plan,
                    project,
                    options.sample_rate,
                    canonical_seed,
                    source_frames,
                    &mut object_cache,
                )?;
                execution.advance(processing_end)?
            };
            let graph_tail = graph_tail_frames(
                project,
                graph,
                &root_id,
                options.sample_rate,
                &mut object_cache,
            )?;
            (audio, graph_latency, graph_tail)
        };
    if !arrangement_routing {
        let (chain_latency, chain_tail) = apply_effect_chain(
            canonical_seed,
            project,
            &mut audio,
            &bus.chain,
            actual_latency,
            source_frames
                .checked_add(actual_latency)
                .and_then(|end| end.checked_add(actual_tail))
                .ok_or_else(|| {
                    EngineError::new("RESOURCE_LIMIT", "bus input extent is too large")
                })?,
        )?;
        actual_latency = actual_latency
            .checked_add(chain_latency)
            .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "bus latency is too large"))?;
        actual_tail = actual_tail
            .checked_add(chain_tail)
            .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "bus tail is too large"))?;
        if let Some(width_config) = bus.width.as_ref() {
            audit::record_effect("width", audio.frames());
            width::process_at(canonical_seed, &mut audio, width_config, 0, actual_latency)?;
        }
        apply_bus_fader_and_pan(canonical_seed, &mut audio, bus, actual_latency)?;
    }
    if master_target {
        let master_input_end = source_frames
            .checked_add(actual_latency)
            .and_then(|end| end.checked_add(actual_tail))
            .ok_or_else(|| {
                EngineError::new("RESOURCE_LIMIT", "master input extent is too large")
            })?;
        let (chain_latency, chain_tail) = if let Some(route) = effect_checkpoint_route
            .as_ref()
            .filter(|route| route.placement == EffectCheckpointPlacement::Master)
        {
            apply_checkpointed_effect(
                project,
                &mut audio,
                master_input_end,
                route,
                restored_effect_checkpoint.take(),
                effect_checkpoint_publication.take(),
                effect_checkpoint_enabled,
                canonical_seed,
                &profile_hash,
                &mut object_cache,
            )?
        } else {
            apply_effect_chain(
                canonical_seed,
                project,
                &mut audio,
                &master.chain,
                actual_latency,
                master_input_end,
            )?
        };
        actual_latency = actual_latency
            .checked_add(chain_latency)
            .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "master latency is too large"))?;
        actual_tail = actual_tail
            .checked_add(chain_tail)
            .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "master tail is too large"))?;
    }
    if actual_latency != target_latency {
        return Err(EngineError::new(
            "INVALID_IR",
            "derived target latency differs from executed latency",
        ));
    }
    let target_tail = target_tail_frames(project, target, options.sample_rate, &mut object_cache)?;
    if actual_tail != target_tail {
        return Err(EngineError::new(
            "INVALID_IR",
            "derived target tail differs from executed tail",
        ));
    }
    let dsp_ms = dsp_started.elapsed().as_secs_f64() * 1000.0;
    let measurement_started = std::time::Instant::now();
    let emitted_start = start_frame as usize - processing_start + target_latency;
    let emitted_end = emitted_end_frame - processing_start + target_latency;
    let emitted = DecodedAudio {
        channels: 2,
        sample_rate: options.sample_rate,
        data: vec![
            audio.data[0][emitted_start..emitted_end].to_vec(),
            audio.data[1][emitted_start..emitted_end].to_vec(),
        ],
    };
    let measurements = measure(&emitted, options.intent != "preview");
    let mut analysis_taps = Vec::new();
    for planned in &analysis_tap_plan {
        let (captured_measurements, contributor_payload) = match &planned.capture {
            Capture::EmittedTarget => (measurements.clone(), None),
            Capture::Bus { bus } => {
                let routed = routed_bus_cache
                    .as_ref()
                    .and_then(|cache| cache.get(bus))
                    .ok_or_else(|| {
                        EngineError::new(
                            "INVALID_IR",
                            format!("planned analysis bus tap was not rendered: {bus}"),
                        )
                    })?;
                (
                    measure(
                        &slice_routed_tap(
                            &routed.post_fader,
                            start_frame,
                            emitted_end_frame,
                            routed.latency_frames,
                        )?,
                        true,
                    ),
                    None,
                )
            }
            Capture::BusInput { bus, input_index } => {
                let routed = routed_bus_cache
                    .as_ref()
                    .and_then(|cache| cache.get(bus))
                    .ok_or_else(|| {
                        EngineError::new(
                            "INVALID_IR",
                            format!("planned analysis summing point was not rendered: {bus}"),
                        )
                    })?;
                let input = routed.direct_inputs.get(*input_index).ok_or_else(|| {
                    EngineError::new(
                        "INVALID_IR",
                        format!("planned analysis input was not rendered: {bus}[{input_index}]"),
                    )
                })?;
                let sliced = slice_routed_tap(
                    input,
                    start_frame,
                    emitted_end_frame,
                    routed.input_latency_frames,
                )?;
                let spectra = crate::analysis::spectrum::spectral_payloads(&sliced);
                (measure(&sliced, true), Some(spectra))
            }
            Capture::MasterInput { bus } => {
                let routed = routed_bus_cache
                    .as_ref()
                    .and_then(|cache| cache.get(bus))
                    .ok_or_else(|| {
                        EngineError::new(
                            "INVALID_IR",
                            format!("planned master input tap was not rendered: {bus}"),
                        )
                    })?;
                let sliced = slice_routed_tap(
                    &routed.post_fader,
                    start_frame,
                    emitted_end_frame,
                    routed.latency_frames,
                )?;
                let spectra = crate::analysis::spectrum::spectral_payloads(&sliced);
                (measure(&sliced, true), Some(spectra))
            }
        };
        analysis_taps.push(tap::create(
            planned.address.clone(),
            &render_hash,
            target_structural_hash,
            start_frame,
            emitted_end_frame,
            options.sample_rate,
            &profile_hash,
            &captured_measurements,
            contributor_payload.as_ref(),
            &mut object_cache,
        )?);
    }
    let mut diagnostics = check_ceiling(project, &measurements, &options.intent)?;
    diagnostics.extend(object_cache.report.diagnostics());
    let pcm_hash = hash_pcm(&emitted);
    let wav = encode_wav(&emitted, &options.encoding)?;
    let encoded_hash = sha256_prefixed(&wav);
    let manifest = make_manifest(
        project,
        project_hash,
        graph,
        &render_hash,
        restored_checkpoint_hash.as_deref(),
        target,
        target_latency,
        processed_from_frame,
        start_frame,
        emitted_end_frame,
        &range,
        canonical_seed,
        options,
        profile,
        measurements.clone(),
        analysis_taps
            .iter()
            .map(|tap| tap.reference.clone())
            .collect(),
        pcm_hash.clone(),
        encoded_hash.clone(),
    );
    let manifest = manifest_bytes(&manifest)?;
    let measurement_and_encoding_ms = measurement_started.elapsed().as_secs_f64() * 1000.0;
    let publication_started = std::time::Instant::now();
    cache_guard.publish(&RenderObject {
        pcm: encode_planar_pcm(&emitted),
        manifest: manifest.clone(),
    })?;
    atomic_write(&output_path, &wav)?;
    atomic_write(&manifest_path, &manifest)?;
    let publication_ms = publication_started.elapsed().as_secs_f64() * 1000.0;
    let execution_audit = finish_execution_audit(
        audit_enabled,
        duration_frames,
        start_frame,
        end_frame,
        emitted_end_frame,
        Some(processing_start),
        Some(processing_end),
        target_latency,
        tail_frames,
        finalization_scope,
        audit::StageTimings {
            command_setup_ms,
            planning_and_cache_ms,
            dsp_ms,
            measurement_and_encoding_ms,
            publication_ms,
        },
    );
    Ok(RenderOutput {
        render_hash: render_hash.clone(),
        native_pcm_hash: pcm_hash,
        encoded_file_hash: encoded_hash,
        target: target.to_owned(),
        latency: LatencyManifest::new(target_latency, options.sample_rate),
        path: output_path,
        manifest_path,
        measurements,
        analysis_taps,
        cached: false,
        cache: Cache {
            hits: object_cache.report.hits(),
            misses: object_cache.report.misses(),
        },
        diagnostics,
        reproducibility: "exact",
        temporal_accuracy: super::manifest::temporal_accuracy(
            range.start_seconds,
            processed_from_frame as f64 / f64::from(options.sample_rate),
        ),
        wall_clock_ms: started.elapsed().as_secs_f64() * 1000.0,
        execution_audit,
    })
}

#[cfg(target_arch = "wasm32")]
#[path = "browser.rs"]
mod browser;
