//! Factual pairwise overlap queries over immutable routed tap power grids.

use super::contributors::{self, LoadedGrid};
use super::spectrum::{BANDS, CONTRIBUTOR_VERSION};
use crate::artifact::cache::CacheContext;
use crate::error::{EngineError, Result};
use crate::ir::types::ProjectIr;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

pub(crate) const VERSION: &str = "spectral-overlap-minmax-power-v1";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SpectralOverlapOptions {
    pub(crate) a: String,
    pub(crate) b: String,
    pub(crate) range: Option<Value>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SpectralOverlapBand {
    band: FrequencyBand,
    overlap: UnitValue,
    #[serde(skip_serializing_if = "Option::is_none")]
    dominant: Option<String>,
}

#[derive(Debug, Serialize)]
struct FrequencyBand {
    kind: &'static str,
    low: UnitValue,
    high: UnitValue,
}

#[derive(Debug, Serialize)]
struct UnitValue {
    unit: &'static str,
    value: f64,
}

#[derive(Debug, Serialize)]
#[serde(tag = "status", rename_all = "kebab-case")]
pub(crate) enum SpectralOverlapOutput {
    Ok {
        value: Vec<SpectralOverlapBand>,
        #[serde(rename = "analysisManifestPath")]
        analysis_manifest_path: PathBuf,
    },
    Unavailable {
        value: (),
        reason: &'static str,
        diagnostics: Vec<Value>,
    },
}

fn unavailable(reason: &'static str, diagnostics: Vec<Value>) -> SpectralOverlapOutput {
    SpectralOverlapOutput::Unavailable {
        value: (),
        reason,
        diagnostics,
    }
}

fn measure_overlap(
    a: &LoadedGrid,
    b: &LoadedGrid,
    a_name: &str,
    b_name: &str,
    sample_rate: u32,
    local_start: usize,
    local_end: usize,
) -> Option<Vec<SpectralOverlapBand>> {
    if a.reference.status != "ok" || b.reference.status != "ok" {
        return None;
    }
    let fft_size = a.reference.fft_size;
    let bin_hz = f64::from(sample_rate) / fft_size as f64;
    let windows = contributors::admitted_windows(a, local_start, local_end);
    if windows.is_empty() {
        return Some(Vec::new());
    }
    let mut result = Vec::new();
    for (low, high) in BANDS {
        let mut a_energy = 0.0_f64;
        let mut b_energy = 0.0_f64;
        let mut intersection = 0.0_f64;
        let mut union = 0.0_f64;
        for &window in &windows {
            for offset in 0..a.reference.bin_count {
                let frequency = (a.reference.first_bin + offset) as f64 * bin_hz;
                if frequency < low || frequency >= high {
                    continue;
                }
                let a_power = contributors::grid_power(a, window, offset);
                let b_power = contributors::grid_power(b, window, offset);
                a_energy += a_power;
                b_energy += b_power;
                intersection += a_power.min(b_power);
                union += a_power.max(b_power);
            }
        }
        if union <= 0.0 {
            continue;
        }
        result.push(SpectralOverlapBand {
            band: FrequencyBand {
                kind: "frequency-band",
                low: UnitValue {
                    unit: "hz",
                    value: low,
                },
                high: UnitValue {
                    unit: "hz",
                    value: high,
                },
            },
            overlap: UnitValue {
                unit: "norm",
                value: (intersection / union).clamp(0.0, 1.0),
            },
            dominant: if a_energy > b_energy {
                Some(a_name.to_owned())
            } else if b_energy > a_energy {
                Some(b_name.to_owned())
            } else {
                None
            },
        });
    }
    Some(result)
}

pub(crate) fn run(
    project: &ProjectIr,
    project_hash: &str,
    render_hash: &str,
    options: SpectralOverlapOptions,
    artifact_root: &Path,
) -> Result<SpectralOverlapOutput> {
    if options.a.is_empty() || options.b.is_empty() {
        return Err(EngineError::new(
            "INVALID_ANALYSIS_OPTIONS",
            "spectralOverlap requires two named nodes",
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
    let a_reference = match contributors::unique_direct_input(&render, &options.a) {
        Ok(reference) => reference,
        Err(missing) => return Ok(unavailable(missing.reason, missing.diagnostics)),
    };
    let b_reference = match contributors::unique_direct_input(&render, &options.b) {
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
    let local_start = usize::try_from(query_start - render.start_frame)
        .map_err(|_| EngineError::new("RESOURCE_LIMIT", "analysis start is too large"))?;
    let local_end = usize::try_from(query_end - render.start_frame)
        .map_err(|_| EngineError::new("RESOURCE_LIMIT", "analysis end is too large"))?;
    let mut cache = CacheContext::new(artifact_root, &project.schema_version, &render.profile_hash);
    let a_grid = match contributors::load_grid(a_reference, render_hash, &render, &mut cache)? {
        Ok(grid) => grid,
        Err(diagnostic) => return Ok(unavailable("tap-not-recorded", vec![diagnostic])),
    };
    let b_grid = if a_reference.tap_hash == b_reference.tap_hash {
        None
    } else {
        Some(
            match contributors::load_grid(b_reference, render_hash, &render, &mut cache)? {
                Ok(grid) => grid,
                Err(diagnostic) => return Ok(unavailable("tap-not-recorded", vec![diagnostic])),
            },
        )
    };
    let b_grid = b_grid.as_ref().unwrap_or(&a_grid);
    if a_grid.reference.status != "ok" || b_grid.reference.status != "ok" {
        return Ok(unavailable(
            "unsupported-analysis",
            vec![json!({
                "severity": "info",
                "code": "ANALYSIS_PAYLOAD_UNAVAILABLE",
                "message": "a spectral-overlap power grid was not recorded",
                "details": {
                    "aReason": a_grid.reference.reason,
                    "bReason": b_grid.reference.reason,
                },
            })],
        ));
    }
    let value = match measure_overlap(
        &a_grid,
        b_grid,
        &options.a,
        &options.b,
        render.sample_rate,
        local_start,
        local_end,
    ) {
        Some(value) if !value.is_empty() => value,
        _ => return Ok(unavailable("insufficient-data", vec![])),
    };
    let identity = json!({
        "analysisIdentityVersion": "1",
        "algorithmVersion": VERSION,
        "contributorAlgorithmVersion": CONTRIBUTOR_VERSION,
        "engineProfileHash": render.profile_hash,
        "sampleRate": render.sample_rate,
        "projectHash": project_hash,
        "renderHash": render_hash,
        "nodes": [options.a, options.b],
        "range": { "startFrame": query_start, "endFrame": query_end },
        "tapReferences": [a_reference, b_reference],
        "bands": BANDS,
        "value": value,
    });
    let path = contributors::write_query_manifest(
        artifact_root,
        "spectral-overlap-minmax-power",
        identity,
    )?;
    Ok(SpectralOverlapOutput::Ok {
        value,
        analysis_manifest_path: path,
    })
}
