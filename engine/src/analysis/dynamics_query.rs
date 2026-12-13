//! Immutable node dynamics queries over persisted routed RMS envelopes.

use super::contributors;
use super::measurements::ANALYSIS_VERSIONS;
use crate::artifact::cache::CacheContext;
use crate::error::{EngineError, Result};
use crate::ir::types::ProjectIr;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

pub(crate) const VERSION: &str = "persisted-rms-adjacent-db-v1";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DynamicsQueryOptions {
    pub(crate) node: String,
    pub(crate) range: Option<Value>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct MsValue {
    unit: String,
    value: f64,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct StoredSeries {
    values: Vec<f64>,
    start: MsValue,
    window: MsValue,
    hop: MsValue,
}

#[derive(Debug, Serialize)]
struct RmsSeries {
    values: Vec<f64>,
    start: MsValue,
    window: MsValue,
    hop: MsValue,
}

#[derive(Debug, Serialize)]
struct UnitValue {
    unit: &'static str,
    value: f64,
}

#[derive(Debug, Serialize)]
struct Movement {
    at: MsValue,
    delta: UnitValue,
}

#[derive(Debug, Serialize)]
pub(crate) struct DynamicsQueryValue {
    rms: RmsSeries,
    movements: Vec<Movement>,
}

#[derive(Debug, Serialize)]
#[serde(tag = "status", rename_all = "kebab-case")]
pub(crate) enum DynamicsQueryOutput {
    Ok {
        value: DynamicsQueryValue,
        #[serde(rename = "analysisManifestPath")]
        analysis_manifest_path: PathBuf,
    },
    Unavailable {
        value: (),
        reason: &'static str,
        diagnostics: Vec<Value>,
    },
}

fn unavailable(reason: &'static str, diagnostics: Vec<Value>) -> DynamicsQueryOutput {
    DynamicsQueryOutput::Unavailable {
        value: (),
        reason,
        diagnostics,
    }
}

pub(crate) fn run(
    project: &ProjectIr,
    project_hash: &str,
    render_hash: &str,
    options: DynamicsQueryOptions,
    artifact_root: &Path,
) -> Result<DynamicsQueryOutput> {
    if options.node.is_empty() {
        return Err(EngineError::new(
            "INVALID_ANALYSIS_OPTIONS",
            "dynamics requires a named node",
        ));
    }
    if project.standalone.source_kind != "arrangement" {
        return Ok(unavailable("unsupported-analysis", vec![]));
    }
    let render = match contributors::load_render(project, project_hash, render_hash, artifact_root)?
    {
        Ok(render) => render,
        Err(missing) => return Ok(unavailable(missing.reason, missing.diagnostics)),
    };
    if render.references.is_empty() {
        return Ok(unavailable("tap-not-recorded", vec![]));
    }
    let reference = match contributors::unique_direct_input(&render, &options.node) {
        Ok(reference) => reference,
        Err(missing) => return Ok(unavailable(missing.reason, missing.diagnostics)),
    };
    let (query_start, query_end) = contributors::query_frames(
        project,
        options.range.as_ref(),
        render.sample_rate,
        render.start_frame,
        render.end_frame,
    )?;
    let mut cache = CacheContext::new(artifact_root, &project.schema_version, &render.profile_hash);
    let report = match contributors::load_report(reference, render_hash, &render, &mut cache)? {
        Ok(report) => report,
        Err(diagnostic) => return Ok(unavailable("tap-not-recorded", vec![diagnostic])),
    };
    let stored: StoredSeries =
        serde_json::from_value(report.measurements["envelope"]["rms"].clone())
            .map_err(|_| EngineError::new("CACHE_CORRUPT", "analysis tap RMS series is invalid"))?;
    let local_start = query_start - render.start_frame;
    let local_end = query_end - render.start_frame;
    let window_frames = u64::from(render.sample_rate) * 50 / 1_000;
    let hop_frames = u64::from(render.sample_rate) * 10 / 1_000;
    let series_start_ms = stored.start.value;
    let series_hop_ms = stored.hop.value;
    let mut admitted = Vec::new();
    for (index, value) in stored.values.iter().copied().enumerate() {
        let start = u64::try_from(index)
            .ok()
            .and_then(|index| index.checked_mul(hop_frames))
            .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "RMS series index is too large"))?;
        if start >= local_start && start + window_frames <= local_end {
            admitted.push((index, value));
        }
    }
    let first_index = admitted.first().map_or_else(
        || local_start.div_ceil(hop_frames) as usize,
        |(index, _)| *index,
    );
    let mut movements = Vec::new();
    for pair in admitted.windows(2) {
        let [(previous_index, previous), (index, current)] = pair else {
            unreachable!()
        };
        debug_assert_eq!(*index, previous_index + 1);
        if *previous > 0.0 && *current > 0.0 {
            movements.push(Movement {
                at: MsValue {
                    unit: "ms".to_owned(),
                    value: series_start_ms + *index as f64 * series_hop_ms,
                },
                delta: UnitValue {
                    unit: "db-gain",
                    value: 20.0 * (*current / *previous).log10(),
                },
            });
        }
    }
    let value = DynamicsQueryValue {
        rms: RmsSeries {
            values: admitted.into_iter().map(|(_, value)| value).collect(),
            start: MsValue {
                unit: stored.start.unit,
                value: series_start_ms + first_index as f64 * series_hop_ms,
            },
            window: stored.window,
            hop: stored.hop,
        },
        movements,
    };
    let identity = json!({
        "analysisIdentityVersion": "1",
        "algorithmVersion": VERSION,
        "envelopeAlgorithmVersion": ANALYSIS_VERSIONS.envelope,
        "tapAlgorithmVersion": crate::analysis::tap::VERSION,
        "engineProfileHash": render.profile_hash,
        "sampleRate": render.sample_rate,
        "projectHash": project_hash,
        "renderHash": render_hash,
        "node": options.node,
        "range": { "startFrame": query_start, "endFrame": query_end },
        "tapReference": reference,
        "value": value,
    });
    let path =
        contributors::write_query_manifest(artifact_root, "persisted-rms-adjacent-db", identity)?;
    Ok(DynamicsQueryOutput::Ok {
        value,
        analysis_manifest_path: path,
    })
}
