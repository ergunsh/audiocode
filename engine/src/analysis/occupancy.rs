//! Multi-node band occupancy over immutable routed tap power grids.

use super::contributors::{self, LoadedGrid};
use super::spectrum::{BANDS, CONTRIBUTOR_VERSION};
use crate::artifact::cache::CacheContext;
use crate::error::{EngineError, Result};
use crate::ir::types::ProjectIr;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

pub(crate) const VERSION: &str = "occupancy-mean-band-power-v1";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct OccupancyOptions {
    pub(crate) range: Option<Value>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OccupancyValue {
    bands: Vec<FrequencyBand>,
    node_order: Vec<String>,
    nodes: Map<String, Value>,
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
struct Metric {
    value: Option<UnitValue>,
    status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<&'static str>,
}

#[derive(Debug, Serialize)]
#[serde(tag = "status", rename_all = "kebab-case")]
pub(crate) enum OccupancyOutput {
    Ok {
        value: OccupancyValue,
        #[serde(rename = "analysisManifestPath")]
        analysis_manifest_path: PathBuf,
    },
    Unavailable {
        value: (),
        reason: &'static str,
        diagnostics: Vec<Value>,
    },
}

fn unavailable(reason: &'static str, diagnostics: Vec<Value>) -> OccupancyOutput {
    OccupancyOutput::Unavailable {
        value: (),
        reason,
        diagnostics,
    }
}

fn bands() -> Vec<FrequencyBand> {
    BANDS
        .iter()
        .map(|&(low, high)| FrequencyBand {
            kind: "frequency-band",
            low: UnitValue {
                unit: "hz",
                value: low,
            },
            high: UnitValue {
                unit: "hz",
                value: high,
            },
        })
        .collect()
}

fn measure_node(grid: &LoadedGrid, sample_rate: u32, windows: &[usize]) -> Vec<Metric> {
    let bin_hz = f64::from(sample_rate) / grid.reference.fft_size as f64;
    BANDS
        .iter()
        .map(|&(low, high)| {
            let mut power = 0.0_f64;
            for &window in windows {
                for offset in 0..grid.reference.bin_count {
                    let frequency = (grid.reference.first_bin + offset) as f64 * bin_hz;
                    if frequency >= low && frequency < high {
                        power += contributors::grid_power(grid, window, offset);
                    }
                }
            }
            let mean_power = power / windows.len() as f64;
            if mean_power > 0.0 {
                Metric {
                    value: Some(UnitValue {
                        unit: "dbfs",
                        value: 10.0 * mean_power.log10(),
                    }),
                    status: "ok",
                    reason: None,
                }
            } else {
                Metric {
                    value: None,
                    status: "unavailable",
                    reason: Some("silence"),
                }
            }
        })
        .collect()
}

pub(crate) fn run(
    project: &ProjectIr,
    project_hash: &str,
    render_hash: &str,
    options: OccupancyOptions,
    artifact_root: &Path,
) -> Result<OccupancyOutput> {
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
    let references = render
        .references
        .iter()
        .filter(|reference| reference.address.summing_point.is_some())
        .collect::<Vec<_>>();
    if references.is_empty() {
        return Ok(unavailable("tap-not-recorded", vec![]));
    }
    let mut appearances = BTreeMap::<&str, Vec<&str>>::new();
    for reference in &references {
        appearances
            .entry(reference.address.id.as_str())
            .or_default()
            .push(reference.tap_hash.as_str());
    }
    let ambiguous = appearances
        .iter()
        .filter(|(_, taps)| taps.len() > 1)
        .map(|(node, taps)| json!({ "node": node, "tapHashes": taps }))
        .collect::<Vec<_>>();
    if !ambiguous.is_empty() {
        return Ok(unavailable(
            "unsupported-analysis",
            vec![json!({
                "severity": "warning",
                "code": "AMBIGUOUS_ANALYSIS_NODE",
                "message": "occupancy requires every routed direct-input node ID to identify one recorded appearance",
                "details": { "appearances": ambiguous },
            })],
        ));
    }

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
    let mut loaded = Vec::with_capacity(references.len());
    for reference in &references {
        let grid = match contributors::load_grid(reference, render_hash, &render, &mut cache)? {
            Ok(grid) => grid,
            Err(diagnostic) => return Ok(unavailable("tap-not-recorded", vec![diagnostic])),
        };
        if grid.reference.status != "ok" {
            return Ok(unavailable(
                "unsupported-analysis",
                vec![json!({
                    "severity": "info",
                    "code": "ANALYSIS_PAYLOAD_UNAVAILABLE",
                    "message": "an occupancy power grid was not recorded",
                    "node": reference.address.id,
                    "details": {
                        "tapHash": reference.tap_hash,
                        "reason": grid.reference.reason,
                    },
                })],
            ));
        }
        loaded.push(grid);
    }
    let windows = contributors::admitted_windows(&loaded[0], local_start, local_end);
    if windows.is_empty() {
        return Ok(unavailable("insufficient-data", vec![]));
    }

    let node_order = references
        .iter()
        .map(|reference| reference.address.id.clone())
        .collect::<Vec<_>>();
    let mut nodes = Map::new();
    for (node, grid) in node_order.iter().zip(&loaded) {
        nodes.insert(
            node.clone(),
            serde_json::to_value(measure_node(grid, render.sample_rate, &windows))?,
        );
    }
    let value = OccupancyValue {
        bands: bands(),
        node_order,
        nodes,
    };
    let identity = json!({
        "analysisIdentityVersion": "1",
        "algorithmVersion": VERSION,
        "contributorAlgorithmVersion": CONTRIBUTOR_VERSION,
        "engineProfileHash": render.profile_hash,
        "sampleRate": render.sample_rate,
        "projectHash": project_hash,
        "renderHash": render_hash,
        "range": { "startFrame": query_start, "endFrame": query_end },
        "tapReferences": references,
        "bands": BANDS,
        "value": value,
    });
    let path =
        contributors::write_query_manifest(artifact_root, "occupancy-mean-band-power", identity)?;
    Ok(OccupancyOutput::Ok {
        value,
        analysis_manifest_path: path,
    })
}
