//! Bandwise zero-lag correlation over immutable stereo complex tap spectra.

use super::contributors::{self, LoadedPhaseGrid};
use super::spectrum::{BANDS, PHASE_VERSION};
use crate::artifact::cache::CacheContext;
use crate::error::{EngineError, Result};
use crate::ir::types::ProjectIr;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

pub(crate) const VERSION: &str = "bandwise-real-cross-power-v1";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PhaseCorrelationOptions {
    pub(crate) pairs: Vec<[String; 2]>,
    pub(crate) range: Option<Value>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PhaseCorrelationBand {
    pair: [String; 2],
    band: FrequencyBand,
    correlation: Metric,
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
    value: Option<f64>,
    status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<&'static str>,
}

#[derive(Debug, Serialize)]
#[serde(tag = "status", rename_all = "kebab-case")]
pub(crate) enum PhaseCorrelationOutput {
    Ok {
        value: Vec<PhaseCorrelationBand>,
        #[serde(rename = "analysisManifestPath")]
        analysis_manifest_path: PathBuf,
    },
    Unavailable {
        value: (),
        reason: &'static str,
        diagnostics: Vec<Value>,
    },
}

fn unavailable(reason: &'static str, diagnostics: Vec<Value>) -> PhaseCorrelationOutput {
    PhaseCorrelationOutput::Unavailable {
        value: (),
        reason,
        diagnostics,
    }
}

fn component(
    grid: &LoadedPhaseGrid,
    window: usize,
    offset: usize,
    channel: usize,
    part: usize,
) -> f64 {
    let index = ((((window * grid.reference.bin_count + offset) * 2 + channel) * 2) + part) * 8;
    f64::from_le_bytes(grid.bytes[index..index + 8].try_into().unwrap())
}

fn measure_pair(
    pair: &[String; 2],
    a: &LoadedPhaseGrid,
    b: &LoadedPhaseGrid,
    sample_rate: u32,
    windows: &[usize],
) -> Vec<PhaseCorrelationBand> {
    let bin_hz = f64::from(sample_rate) / a.reference.fft_size as f64;
    BANDS
        .iter()
        .enumerate()
        .map(|(band_index, &(low, high))| {
            let mut numerator = 0.0_f64;
            let mut a_energy = 0.0_f64;
            let mut b_energy = 0.0_f64;
            for &window in windows {
                for offset in 0..a.reference.bin_count {
                    let frequency = (a.reference.first_bin + offset) as f64 * bin_hz;
                    let in_band = frequency >= low
                        && if band_index + 1 == BANDS.len() {
                            frequency <= high
                        } else {
                            frequency < high
                        };
                    if !in_band {
                        continue;
                    }
                    for channel in 0..2 {
                        let a_re = component(a, window, offset, channel, 0);
                        let a_im = component(a, window, offset, channel, 1);
                        let b_re = component(b, window, offset, channel, 0);
                        let b_im = component(b, window, offset, channel, 1);
                        numerator += a_re * b_re + a_im * b_im;
                        a_energy += a_re * a_re + a_im * a_im;
                        b_energy += b_re * b_re + b_im * b_im;
                    }
                }
            }
            let correlation = if a_energy > 0.0 && b_energy > 0.0 {
                Metric {
                    value: Some((numerator / (a_energy * b_energy).sqrt()).clamp(-1.0, 1.0)),
                    status: "ok",
                    reason: None,
                }
            } else {
                Metric {
                    value: None,
                    status: "unavailable",
                    reason: Some("silence"),
                }
            };
            PhaseCorrelationBand {
                pair: pair.clone(),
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
                correlation,
            }
        })
        .collect()
}

pub(crate) fn run(
    project: &ProjectIr,
    project_hash: &str,
    render_hash: &str,
    options: PhaseCorrelationOptions,
    artifact_root: &Path,
) -> Result<PhaseCorrelationOutput> {
    if options.pairs.is_empty()
        || options
            .pairs
            .iter()
            .any(|pair| pair[0].is_empty() || pair[1].is_empty())
    {
        return Err(EngineError::new(
            "INVALID_ANALYSIS_OPTIONS",
            "phaseCorrelation requires one or more pairs of named nodes",
        ));
    }
    let mut unique_pairs = BTreeSet::new();
    if options
        .pairs
        .iter()
        .any(|pair| !unique_pairs.insert(pair.clone()))
    {
        return Err(EngineError::new(
            "INVALID_ANALYSIS_OPTIONS",
            "phaseCorrelation pair requests must be unique",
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
    let mut references = BTreeMap::new();
    for node in options.pairs.iter().flat_map(|pair| pair.iter()) {
        if references.contains_key(node) {
            continue;
        }
        let reference = match contributors::unique_direct_input(&render, node) {
            Ok(reference) => reference.clone(),
            Err(missing) => return Ok(unavailable(missing.reason, missing.diagnostics)),
        };
        references.insert(node.clone(), reference);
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
    let mut grids = BTreeMap::new();
    for (node, reference) in &references {
        let grid = match contributors::load_phase_grid(reference, render_hash, &render, &mut cache)?
        {
            Ok(grid) => grid,
            Err(diagnostic) => return Ok(unavailable("tap-not-recorded", vec![diagnostic])),
        };
        if grid.reference.status != "ok" {
            return Ok(unavailable(
                "unsupported-analysis",
                vec![json!({
                    "severity": "info",
                    "code": "ANALYSIS_PAYLOAD_UNAVAILABLE",
                    "message": "a phase-correlation complex spectrum was not recorded",
                    "node": grid.address.id,
                    "details": { "tapHash": reference.tap_hash, "reason": grid.reference.reason },
                })],
            ));
        }
        grids.insert(node.clone(), grid);
    }
    let first = grids.values().next().expect("validated non-empty pairs");
    let windows = (0..first.reference.windows)
        .filter(|window| {
            let start = window * first.reference.hop_frames;
            start >= local_start && start + first.reference.fft_size <= local_end
        })
        .collect::<Vec<_>>();
    if windows.is_empty() {
        return Ok(unavailable("insufficient-data", vec![]));
    }
    let mut value = Vec::with_capacity(options.pairs.len() * BANDS.len());
    for pair in &options.pairs {
        value.extend(measure_pair(
            pair,
            grids.get(&pair[0]).expect("resolved phase node"),
            grids.get(&pair[1]).expect("resolved phase node"),
            render.sample_rate,
            &windows,
        ));
    }
    let tap_references = references.values().collect::<Vec<_>>();
    let identity = json!({
        "analysisIdentityVersion": "1",
        "algorithmVersion": VERSION,
        "phaseAlgorithmVersion": PHASE_VERSION,
        "engineProfileHash": render.profile_hash,
        "sampleRate": render.sample_rate,
        "projectHash": project_hash,
        "renderHash": render_hash,
        "pairs": options.pairs,
        "range": { "startFrame": query_start, "endFrame": query_end },
        "tapReferences": tap_references,
        "bands": BANDS,
        "value": value,
    });
    let path =
        contributors::write_query_manifest(artifact_root, "bandwise-real-cross-power", identity)?;
    Ok(PhaseCorrelationOutput::Ok {
        value,
        analysis_manifest_path: path,
    })
}
