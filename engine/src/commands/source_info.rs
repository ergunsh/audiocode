//! Project-bound source metadata from verified prepared PCM, without a WAV.

use crate::artifact::cache::{CacheContext, CacheReport};
use crate::artifact::paths::require_absolute_root;
use crate::audio::buffer::{DecodedAudio, hash_pcm};
use crate::error::{EngineError, Result};
use crate::instrument::SampleSource;
use crate::ir::canonical::{canonical_json, sha256_prefixed};
use crate::ir::load::load_project;
use crate::render::engine::prepare_sample_source;
use crate::render::manifest::engine_profile;
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::Arc;

pub(crate) struct SourceInfoCommand {
    pub(crate) read_only: bool,
    pub(crate) ir_path: PathBuf,
    pub(crate) source_ir_path: PathBuf,
    pub(crate) project_root: PathBuf,
    pub(crate) artifact_root: PathBuf,
}

pub(crate) struct PreparedSource {
    pub(crate) audio: Arc<DecodedAudio>,
    pub(crate) content_hash: String,
    pub(crate) project_hash: String,
    pub(crate) source_project_hash: String,
    pub(crate) schema: String,
    pub(crate) profile_hash: String,
    pub(crate) profile: Value,
    pub(crate) report: CacheReport,
}

pub(crate) fn prepare(command: &SourceInfoCommand, buffer_only: bool) -> Result<PreparedSource> {
    require_absolute_root(&command.project_root, "project root")?;
    require_absolute_root(&command.artifact_root, "artifact root")?;
    let (_, _, project_hash) = load_project(&command.ir_path)?;
    let (source_project, _, source_project_hash) = load_project(&command.source_ir_path)?;
    let source = match source_project.standalone.source_kind.as_str() {
        "buffer" if source_project.standalone.duration_seconds.is_none() => {
            let graph = source_project.dsp_graphs.get("main").ok_or_else(|| {
                EngineError::new("INVALID_IR", "source metadata requires its source graph")
            })?;
            let node = graph.nodes.get(&graph.root).ok_or_else(|| {
                EngineError::new("INVALID_IR", "source metadata requires its source root")
            })?;
            if node.kind != "sample-player" {
                return Err(EngineError::new(
                    "INVALID_IR",
                    "buffer source root is not a sample",
                ));
            }
            SampleSource::Buffer(node.parameters.clone())
        }
        "materialization" if !buffer_only => SampleSource::Materialization(
            source_project
                .standalone
                .materialization
                .clone()
                .ok_or_else(|| {
                    EngineError::new("INVALID_IR", "source metadata materialization is missing")
                })?,
        ),
        _ => {
            return Err(EngineError::new(
                "UNSUPPORTED_SOURCE",
                "source metadata requires a complete Buffer or Materialization",
            ));
        }
    };
    let profile = serde_json::to_value(engine_profile()?)?;
    let profile_hash = sha256_prefixed(canonical_json(&profile)?.as_bytes());
    let mut cache = CacheContext::new(
        &command.artifact_root,
        &source_project.schema_version,
        &profile_hash,
    );
    // Buffers retain their imported rate; unrendered materializations use the
    // engine's default 48 kHz and inherited seed 0, without adopting a mix fader.
    let audio = if command.read_only {
        let SampleSource::Buffer(reference) = &source else {
            return Err(EngineError::new(
                "UNSUPPORTED_SOURCE",
                "read-only geometry requires a Buffer; materializations use authored finite geometry",
            ));
        };
        let name = crate::value::string_param(reference, "logicalName")?;
        let rate = source_project
            .assets
            .get(name)
            .ok_or_else(|| EngineError::new("MISSING_SAMPLE", "source asset is missing"))?
            .sample_rate;
        let (audio, hit) = crate::assets::registry::prepare_buffer_reference_read_only(
            &command.artifact_root,
            &source_project.schema_version,
            &profile_hash,
            &source_project,
            reference,
            rate,
        )?;
        let key = format!(
            "decoded-asset:{}",
            crate::assets::registry::asset_object_hash(&source_project.assets[name])?
        );
        if hit {
            cache.report.hit(key)
        } else {
            cache.report.miss(key)
        }
        Arc::new(audio)
    } else {
        prepare_sample_source(&source_project, &source, 48_000, 0, &mut cache)?.0
    };
    let content_hash = hash_pcm(&audio);
    Ok(PreparedSource {
        audio,
        content_hash,
        project_hash,
        source_project_hash,
        schema: source_project.schema_version.clone(),
        profile_hash: profile_hash.clone(),
        profile,
        report: cache.report,
    })
}

pub(crate) fn run(command: SourceInfoCommand) -> Result<Value> {
    let prepared = prepare(&command, false)?;
    let audio = &prepared.audio;
    Ok(json!({
        "version":"source-info-v1", "projectHash":prepared.project_hash,
        "sourceProjectHash":prepared.source_project_hash, "frames":audio.frames(),
        "value":{
            "duration":{"unit":"ms","value":audio.frames() as f64 / f64::from(audio.sample_rate) * 1000.0},
            "channels":audio.channels, "contentHash":prepared.content_hash,
            "sampleRate":{"unit":"hz","value":audio.sample_rate},
        },
        "cache":{"hits":prepared.report.hits(),"misses":prepared.report.misses()},
        "diagnostics":prepared.report.diagnostics(), "engineProfile":prepared.profile,
    }))
}
