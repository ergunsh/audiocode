//! Immutable node transient queries over persisted routed tap measurements.

use super::contributors;
use super::measurements::ANALYSIS_VERSIONS;
use crate::artifact::cache::CacheContext;
use crate::error::{EngineError, Result};
use crate::ir::types::ProjectIr;
use crate::value::round_ties_even;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

pub(crate) const VERSION: &str = "persisted-energy-flux-transients-v1";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct TransientQueryOptions {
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
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StoredTransients {
    count: u64,
    density_per_second: f64,
    positions: Vec<MsValue>,
}

#[derive(Debug, Serialize)]
pub(crate) struct TransientQueryValue {
    positions: Vec<MsValue>,
}

#[derive(Debug, Serialize)]
#[serde(tag = "status", rename_all = "kebab-case")]
pub(crate) enum TransientQueryOutput {
    Ok {
        value: TransientQueryValue,
        #[serde(rename = "analysisManifestPath")]
        analysis_manifest_path: PathBuf,
    },
    Unavailable {
        value: (),
        reason: &'static str,
        diagnostics: Vec<Value>,
    },
}

fn unavailable(reason: &'static str, diagnostics: Vec<Value>) -> TransientQueryOutput {
    TransientQueryOutput::Unavailable {
        value: (),
        reason,
        diagnostics,
    }
}

pub(crate) fn run(
    project: &ProjectIr,
    project_hash: &str,
    render_hash: &str,
    options: TransientQueryOptions,
    artifact_root: &Path,
) -> Result<TransientQueryOutput> {
    if options.node.is_empty() {
        return Err(EngineError::new(
            "INVALID_ANALYSIS_OPTIONS",
            "transients requires a named node",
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
    let stored: StoredTransients =
        serde_json::from_value(report.measurements["transients"].clone()).map_err(|_| {
            EngineError::new(
                "CACHE_CORRUPT",
                "analysis tap transient measurements are invalid",
            )
        })?;
    if stored.count != stored.positions.len() as u64
        || !stored.density_per_second.is_finite()
        || stored.density_per_second < 0.0
        || stored.positions.iter().any(|position| {
            position.unit != "ms" || !position.value.is_finite() || position.value < 0.0
        })
    {
        return Err(EngineError::new(
            "CACHE_CORRUPT",
            "analysis tap transient measurements are invalid",
        ));
    }
    let mut positions = Vec::new();
    for position in stored.positions {
        let local_frame =
            round_ties_even(position.value * f64::from(render.sample_rate) / 1_000.0)?;
        let absolute_frame = render.start_frame.checked_add(local_frame).ok_or_else(|| {
            EngineError::new("CACHE_CORRUPT", "transient position frame overflows")
        })?;
        if absolute_frame >= query_start && absolute_frame < query_end {
            positions.push(position);
        }
    }
    let value = TransientQueryValue { positions };
    let identity = json!({
        "analysisIdentityVersion": "1",
        "algorithmVersion": VERSION,
        "transientAlgorithmVersion": ANALYSIS_VERSIONS.transients,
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
    let path = contributors::write_query_manifest(
        artifact_root,
        "persisted-energy-flux-transients",
        identity,
    )?;
    Ok(TransientQueryOutput::Ok {
        value,
        analysis_manifest_path: path,
    })
}
