//! Immutable `pre-sum-tap-energy` queries over persisted routed tap spectra.

use super::spectrum::{
    CONTRIBUTOR_VERSION, ContributorSpectrumReference, FFT_SIZE, HOP_SIZE, PHASE_VERSION,
    PhaseSpectrumReference, contributor_bin_extent,
};
use super::tap::{self, AnalysisTapAddress, AnalysisTapReference};
use crate::artifact::atomic::atomic_write;
use crate::artifact::cache::{AnalysisTapObject, CacheContext, Lookup};
use crate::audio::buffer::{decode_planar_pcm, hash_pcm};
use crate::error::{EngineError, Result};
use crate::ir::canonical::{canonical_json, sha256_prefixed};
use crate::ir::types::ProjectIr;
use crate::render::manifest::engine_profile;
use crate::value::round_ties_even;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

pub(crate) const VERSION: &str = "pre-sum-tap-energy-v1";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ContributorsOptions {
    pub(crate) summing_point: String,
    pub(crate) band: QueryBand,
    pub(crate) range: Option<Value>,
    pub(crate) method: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct QueryBand {
    pub(crate) kind: String,
    pub(crate) low: QueryHz,
    pub(crate) high: QueryHz,
}

#[derive(Debug, Deserialize, Serialize, Clone)]
#[serde(deny_unknown_fields)]
pub(crate) struct QueryHz {
    pub(crate) unit: String,
    pub(crate) value: f64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Contributor {
    node: String,
    energy_share: UnitValue,
    peak_frequency: UnitValue,
    method: &'static str,
}

#[derive(Debug, Serialize)]
struct UnitValue {
    unit: &'static str,
    value: f64,
}

#[derive(Debug, Serialize)]
#[serde(tag = "status", rename_all = "kebab-case")]
pub(crate) enum ContributorsOutput {
    Ok {
        value: Vec<Contributor>,
        #[serde(rename = "analysisManifestPath")]
        analysis_manifest_path: PathBuf,
    },
    Unavailable {
        value: (),
        reason: &'static str,
        diagnostics: Vec<Value>,
    },
}

pub(crate) struct LoadedRender {
    pub(crate) references: Vec<AnalysisTapReference>,
    pub(crate) sample_rate: u32,
    pub(crate) start_frame: u64,
    pub(crate) end_frame: u64,
    pub(crate) profile_hash: String,
}

pub(crate) struct LoadedGrid {
    pub(crate) address: AnalysisTapAddress,
    pub(crate) reference: ContributorSpectrumReference,
    pub(crate) bytes: Vec<u8>,
}

pub(crate) struct LoadedReport {
    pub(crate) measurements: Value,
    pub(crate) contributor: ContributorSpectrumReference,
    pub(crate) phase: PhaseSpectrumReference,
}

pub(crate) struct LoadedPhaseGrid {
    pub(crate) address: AnalysisTapAddress,
    pub(crate) reference: PhaseSpectrumReference,
    pub(crate) bytes: Vec<u8>,
}

pub(crate) struct QueryUnavailable {
    pub(crate) reason: &'static str,
    pub(crate) diagnostics: Vec<Value>,
}

pub(crate) fn admitted_windows(
    grid: &LoadedGrid,
    local_start: usize,
    local_end: usize,
) -> Vec<usize> {
    (0..grid.reference.windows)
        .filter(|window| {
            let start = window * grid.reference.hop_frames;
            start >= local_start && start + grid.reference.fft_size <= local_end
        })
        .collect()
}

pub(crate) fn grid_power(grid: &LoadedGrid, window: usize, offset: usize) -> f64 {
    let index = (window * grid.reference.bin_count + offset) * 8;
    f64::from_le_bytes(grid.bytes[index..index + 8].try_into().unwrap())
}

pub(crate) fn write_query_manifest(
    artifact_root: &Path,
    method: &str,
    identity: Value,
) -> Result<PathBuf> {
    let query_hash = sha256_prefixed(canonical_json(&identity)?.as_bytes());
    let manifest = json!({
        "schemaVersion": "1",
        "queryHash": query_hash,
        "method": method,
        "identity": identity,
    });
    let path = artifact_root.join("analysis").join(format!(
        "{}.manifest.json",
        query_hash.trim_start_matches("sha256:")
    ));
    atomic_write(
        &path,
        format!("{}\n", canonical_json(&manifest)?).as_bytes(),
    )?;
    Ok(path)
}

fn unavailable(reason: &'static str, diagnostics: Vec<Value>) -> ContributorsOutput {
    ContributorsOutput::Unavailable {
        value: (),
        reason,
        diagnostics,
    }
}

fn query_unavailable(reason: &'static str, diagnostics: Vec<Value>) -> QueryUnavailable {
    QueryUnavailable {
        reason,
        diagnostics,
    }
}

pub(crate) fn unique_direct_input<'a>(
    render: &'a LoadedRender,
    node: &str,
) -> std::result::Result<&'a AnalysisTapReference, QueryUnavailable> {
    let matches = render
        .references
        .iter()
        .filter(|reference| {
            reference.address.summing_point.is_some() && reference.address.id == node
        })
        .collect::<Vec<_>>();
    match matches.as_slice() {
        [reference] => Ok(reference),
        [] => Err(query_unavailable("node-not-reachable", vec![])),
        _ => Err(query_unavailable(
            "unsupported-analysis",
            vec![json!({
                "severity": "warning",
                "code": "AMBIGUOUS_ANALYSIS_NODE",
                "message": "the node has multiple recorded routed appearances; select an unambiguous tap in a later query surface",
                "node": node,
                "details": {
                    "tapHashes": matches.iter().map(|reference| &reference.tap_hash).collect::<Vec<_>>(),
                },
            })],
        )),
    }
}

fn corrupt_diagnostic(cache_key: &str, reason: &str, quarantine: &Path) -> Value {
    json!({
        "severity": "warning",
        "code": "CACHE_CORRUPT",
        "message": "a corrupt cache object was quarantined before analysis",
        "details": {
            "cacheKey": cache_key,
            "reason": reason,
            "quarantinePath": quarantine,
        },
    })
}

fn exact_object(value: &Value, fields: &[&str]) -> bool {
    value.as_object().is_some_and(|object| {
        object.len() == fields.len() && fields.iter().all(|field| object.contains_key(*field))
    })
}

fn is_sha256(value: &Value) -> bool {
    value.as_str().is_some_and(|value| {
        value.len() == 71
            && value.starts_with("sha256:")
            && value[7..]
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    })
}

pub(crate) fn load_render(
    project: &ProjectIr,
    project_hash: &str,
    render_hash: &str,
    artifact_root: &Path,
) -> Result<std::result::Result<LoadedRender, QueryUnavailable>> {
    let profile = engine_profile()?;
    let profile_value = serde_json::to_value(&profile)?;
    let profile_hash = sha256_prefixed(canonical_json(&profile_value)?.as_bytes());
    let cache = CacheContext::new(artifact_root, &project.schema_version, &profile_hash);
    let guard = cache.render_guard(render_hash)?;
    let object = match guard.lookup()? {
        Lookup::Miss => return Ok(Err(query_unavailable("tap-not-recorded", vec![]))),
        Lookup::Corrupt(reason) => {
            let quarantine = guard.quarantine(&reason)?;
            return Ok(Err(query_unavailable(
                "tap-not-recorded",
                vec![corrupt_diagnostic(
                    &format!("render:{render_hash}"),
                    &reason,
                    &quarantine,
                )],
            )));
        }
        Lookup::Hit(object) => object,
    };
    let invalid = |reason: &str| -> Result<std::result::Result<LoadedRender, QueryUnavailable>> {
        let quarantine = guard.quarantine(reason)?;
        Ok(Err(query_unavailable(
            "tap-not-recorded",
            vec![corrupt_diagnostic(
                &format!("render:{render_hash}"),
                reason,
                &quarantine,
            )],
        )))
    };
    let manifest: Value = match serde_json::from_slice(&object.manifest) {
        Ok(value) => value,
        Err(_) => return invalid("target render manifest is invalid JSON"),
    };
    let fields = [
        "analysisTaps",
        "assets",
        "checkpoint",
        "engineProfile",
        "intent",
        "latency",
        "measurementDetail",
        "measurements",
        "nodes",
        "output",
        "preroll",
        "projectHash",
        "quality",
        "range",
        "renderHash",
        "renderIdentityVersion",
        "sampleRate",
        "schemaVersion",
        "seed",
        "stateAccuracy",
        "stems",
        "tail",
        "target",
        "temporalAccuracy",
    ];
    if exact_object(&manifest, &fields)
        && is_sha256(&manifest["projectHash"])
        && manifest["projectHash"] != project_hash
    {
        return Err(EngineError::new(
            "ANALYSIS_PROJECT_MISMATCH",
            "the immutable render does not belong to the supplied project context",
        ));
    }
    if !exact_object(&manifest, &fields)
        || manifest["schemaVersion"] != "1.9"
        || manifest["renderIdentityVersion"] != "3"
        || !is_sha256(&manifest["projectHash"])
        || manifest["projectHash"] != project_hash
        || manifest["renderHash"] != render_hash
        || manifest["engineProfile"] != profile_value
    {
        return invalid("target render manifest does not match the analysis context");
    }
    if !matches!(manifest["intent"].as_str(), Some("analysis" | "inspection")) {
        return Ok(Err(query_unavailable("tap-not-recorded", vec![])));
    }
    if manifest["measurementDetail"] != "full" {
        return invalid("analysis render does not contain full measurements");
    }
    let sample_rate = match manifest["sampleRate"]
        .as_u64()
        .and_then(|v| u32::try_from(v).ok())
    {
        Some(value @ (44_100 | 48_000 | 96_000)) => value,
        _ => return invalid("target render sample rate is invalid"),
    };
    let start_frame = match manifest
        .pointer("/range/startFrame")
        .and_then(Value::as_u64)
    {
        Some(value) => value,
        None => return invalid("target render start frame is invalid"),
    };
    let end_frame = match manifest.pointer("/range/endFrame").and_then(Value::as_u64) {
        Some(value) if value > start_frame => value,
        _ => return invalid("target render end frame is invalid"),
    };
    let frames = match usize::try_from(end_frame - start_frame) {
        Ok(value) => value,
        Err(_) => return invalid("target render extent is too large"),
    };
    let pcm = match decode_planar_pcm(&object.pcm, 2, sample_rate, frames) {
        Ok(value) => value,
        Err(_) => return invalid("target render PCM is invalid"),
    };
    let encoding = match manifest.pointer("/output/encoding").and_then(Value::as_str) {
        Some(value @ ("wav-pcm24" | "wav-f32")) => value,
        _ => return invalid("target render encoding is invalid"),
    };
    let wav = crate::audio::wav::encode_wav(&pcm, encoding)?;
    if manifest
        .pointer("/output/nativePcmHash")
        .and_then(Value::as_str)
        != Some(&hash_pcm(&pcm))
        || manifest
            .pointer("/output/encodedFileHash")
            .and_then(Value::as_str)
            != Some(&sha256_prefixed(&wav))
    {
        return invalid("target render content hashes do not match its objects");
    }
    let references: Vec<AnalysisTapReference> =
        match serde_json::from_value(manifest["analysisTaps"].clone()) {
            Ok(value) => value,
            Err(_) => return invalid("target render tap references are invalid"),
        };
    let target = match manifest["target"].as_str() {
        Some(value) => value,
        None => return invalid("target render target is invalid"),
    };
    let expected = tap::routing_plan(project, target)?;
    if references.len() != expected.len()
        || references
            .iter()
            .zip(expected)
            .any(|(reference, planned)| reference.address != planned.address)
    {
        return invalid("target render tap plan does not match the project");
    }
    guard.touch();
    Ok(Ok(LoadedRender {
        references,
        sample_rate,
        start_frame,
        end_frame,
        profile_hash,
    }))
}

pub(crate) fn load_grid(
    reference: &AnalysisTapReference,
    render_hash: &str,
    render: &LoadedRender,
    cache: &mut CacheContext<'_>,
) -> Result<std::result::Result<LoadedGrid, Value>> {
    let guard = cache.analysis_tap_guard(&reference.tap_hash)?;
    let key = guard.cache_key();
    let object = match guard.lookup()? {
        Lookup::Miss => {
            return Ok(Err(json!({
                "severity": "warning",
                "code": "TAP_NOT_RECORDED",
                "message": "a required direct-input tap was not recorded",
                "details": { "tap": key },
            })));
        }
        Lookup::Corrupt(reason) => {
            let quarantine = guard.quarantine(&reason)?;
            return Ok(Err(corrupt_diagnostic(&key, &reason, &quarantine)));
        }
        Lookup::Hit(object) => object,
    };
    validate_grid_object(reference, render_hash, render, object).or_else(|error| {
        let reason = error.message;
        let quarantine = guard.quarantine(&reason)?;
        Ok(Err(corrupt_diagnostic(&key, &reason, &quarantine)))
    })
}

pub(crate) fn load_phase_grid(
    reference: &AnalysisTapReference,
    render_hash: &str,
    render: &LoadedRender,
    cache: &mut CacheContext<'_>,
) -> Result<std::result::Result<LoadedPhaseGrid, Value>> {
    let guard = cache.analysis_tap_guard(&reference.tap_hash)?;
    let key = guard.cache_key();
    let object = match guard.lookup()? {
        Lookup::Miss => {
            return Ok(Err(json!({
                "severity": "warning",
                "code": "TAP_NOT_RECORDED",
                "message": "a required direct-input tap was not recorded",
                "details": { "tap": key },
            })));
        }
        Lookup::Corrupt(reason) => {
            let quarantine = guard.quarantine(&reason)?;
            return Ok(Err(corrupt_diagnostic(&key, &reason, &quarantine)));
        }
        Lookup::Hit(object) => object,
    };
    validate_phase_object(reference, render_hash, render, object).or_else(|error| {
        let reason = error.message;
        let quarantine = guard.quarantine(&reason)?;
        Ok(Err(corrupt_diagnostic(&key, &reason, &quarantine)))
    })
}

pub(crate) fn load_report(
    reference: &AnalysisTapReference,
    render_hash: &str,
    render: &LoadedRender,
    cache: &mut CacheContext<'_>,
) -> Result<std::result::Result<LoadedReport, Value>> {
    let guard = cache.analysis_tap_guard(&reference.tap_hash)?;
    let key = guard.cache_key();
    let report = match guard.lookup_report()? {
        Lookup::Miss => {
            return Ok(Err(json!({
                "severity": "warning",
                "code": "TAP_NOT_RECORDED",
                "message": "a required direct-input tap was not recorded",
                "details": { "tap": key },
            })));
        }
        Lookup::Corrupt(reason) => {
            let quarantine = guard.quarantine(&reason)?;
            return Ok(Err(corrupt_diagnostic(&key, &reason, &quarantine)));
        }
        Lookup::Hit(report) => report,
    };
    validate_report(reference, render_hash, render, &report).or_else(|error| {
        let reason = error.message;
        let quarantine = guard.quarantine(&reason)?;
        Ok(Err(corrupt_diagnostic(&key, &reason, &quarantine)))
    })
}

fn validate_transient_measurements(measurements: &Value, render: &LoadedRender) -> Result<()> {
    let transients = measurements["transients"].as_object().ok_or_else(|| {
        EngineError::new(
            "CACHE_CORRUPT",
            "analysis tap transient measurements are invalid",
        )
    })?;
    let fields = ["count", "densityPerSecond", "positions"];
    let positions = transients["positions"].as_array().ok_or_else(|| {
        EngineError::new(
            "CACHE_CORRUPT",
            "analysis tap transient positions are invalid",
        )
    })?;
    let count = transients["count"].as_u64();
    let density = transients["densityPerSecond"].as_f64();
    let render_frames = render.end_frame - render.start_frame;
    let mut previous = None;
    let positions_valid = positions.iter().all(|position| {
        let Some(object) = position.as_object() else {
            return false;
        };
        if object.len() != 2 || object.get("unit").and_then(Value::as_str) != Some("ms") {
            return false;
        }
        let Some(value) = object.get("value").and_then(Value::as_f64) else {
            return false;
        };
        if !value.is_finite() || value < 0.0 || previous.is_some_and(|last| value < last) {
            return false;
        }
        previous = Some(value);
        round_ties_even(value * f64::from(render.sample_rate) / 1_000.0)
            .is_ok_and(|frame| frame < render_frames)
    });
    if transients.len() != fields.len()
        || fields.iter().any(|field| !transients.contains_key(*field))
        || count != Some(positions.len() as u64)
        || density.is_none_or(|value| !value.is_finite() || value < 0.0)
        || !positions_valid
    {
        return Err(EngineError::new(
            "CACHE_CORRUPT",
            "analysis tap transient measurements are invalid",
        ));
    }
    Ok(())
}

fn valid_ms(value: &Value, expected: Option<f64>) -> bool {
    value.as_object().is_some_and(|object| {
        object.len() == 2
            && object.get("unit").and_then(Value::as_str) == Some("ms")
            && object
                .get("value")
                .and_then(Value::as_f64)
                .is_some_and(|value| {
                    value.is_finite()
                        && value >= 0.0
                        && expected.is_none_or(|expected| value == expected)
                })
    })
}

fn validate_envelope_measurements(measurements: &Value, render: &LoadedRender) -> Result<()> {
    let envelope = measurements["envelope"].as_object().ok_or_else(|| {
        EngineError::new(
            "CACHE_CORRUPT",
            "analysis tap envelope measurements are invalid",
        )
    })?;
    if envelope.len() > 3
        || !envelope.contains_key("rms")
        || envelope
            .keys()
            .any(|key| !matches!(key.as_str(), "rms" | "attack" | "decay"))
        || envelope
            .get("attack")
            .is_some_and(|value| !valid_ms(value, None))
        || envelope
            .get("decay")
            .is_some_and(|value| !valid_ms(value, None))
    {
        return Err(EngineError::new(
            "CACHE_CORRUPT",
            "analysis tap envelope measurements are invalid",
        ));
    }
    let rms = envelope["rms"]
        .as_object()
        .ok_or_else(|| EngineError::new("CACHE_CORRUPT", "analysis tap RMS series is invalid"))?;
    let fields = ["values", "start", "window", "hop"];
    let values = rms["values"]
        .as_array()
        .ok_or_else(|| EngineError::new("CACHE_CORRUPT", "analysis tap RMS values are invalid"))?;
    let frames = usize::try_from(render.end_frame - render.start_frame)
        .map_err(|_| EngineError::new("CACHE_CORRUPT", "analysis tap range is too large"))?;
    let window_frames = render.sample_rate as usize * 50 / 1_000;
    let hop_frames = render.sample_rate as usize * 10 / 1_000;
    let expected_values = frames
        .checked_sub(window_frames)
        .map(|remaining| remaining / hop_frames + 1)
        .unwrap_or(0);
    if rms.len() != fields.len()
        || fields.iter().any(|field| !rms.contains_key(*field))
        || !valid_ms(&rms["start"], Some(0.0))
        || !valid_ms(&rms["window"], Some(50.0))
        || !valid_ms(&rms["hop"], Some(10.0))
        || values.len() != expected_values
        || values.iter().any(|value| {
            value
                .as_f64()
                .is_none_or(|value| !value.is_finite() || value < 0.0)
        })
    {
        return Err(EngineError::new(
            "CACHE_CORRUPT",
            "analysis tap RMS series is invalid",
        ));
    }
    Ok(())
}

fn validate_report(
    reference: &AnalysisTapReference,
    render_hash: &str,
    render: &LoadedRender,
    bytes: &[u8],
) -> Result<std::result::Result<LoadedReport, Value>> {
    if sha256_prefixed(bytes) != reference.report_hash {
        return Err(EngineError::new(
            "CACHE_CORRUPT",
            "analysis tap report hash does not match its manifest reference",
        ));
    }
    let report: Value = serde_json::from_slice(bytes)
        .map_err(|_| EngineError::new("CACHE_CORRUPT", "analysis tap report is invalid JSON"))?;
    if format!("{}\n", tap::exact_json(&report)?).as_bytes() != bytes {
        return Err(EngineError::new(
            "CACHE_CORRUPT",
            "analysis tap report is not canonically encoded",
        ));
    }
    let fields = [
        "address",
        "contributorSpectrum",
        "engineProfileHash",
        "measurementsHash",
        "measurementsJson",
        "phaseSpectrum",
        "range",
        "renderHash",
        "renderTargetStructuralHash",
        "sampleRate",
        "schemaVersion",
        "tapAlgorithmVersion",
        "tapHash",
    ];
    let measurements_json = report["measurementsJson"].as_str().ok_or_else(|| {
        EngineError::new("CACHE_CORRUPT", "analysis tap measurements JSON is missing")
    })?;
    let measurements: Value = serde_json::from_str(measurements_json).map_err(|_| {
        EngineError::new("CACHE_CORRUPT", "analysis tap measurements JSON is invalid")
    })?;
    tap::validate_full_measurements(&measurements)?;
    validate_transient_measurements(&measurements, render)?;
    validate_envelope_measurements(&measurements, render)?;
    if !exact_object(&report, &fields)
        || report["schemaVersion"] != "4"
        || report["tapHash"] != reference.tap_hash
        || report["renderHash"] != render_hash
        || report["address"] != serde_json::to_value(&reference.address)?
        || report["sampleRate"] != render.sample_rate
        || report["engineProfileHash"] != render.profile_hash
        || report.pointer("/range/startFrame").and_then(Value::as_u64) != Some(render.start_frame)
        || report.pointer("/range/endFrame").and_then(Value::as_u64) != Some(render.end_frame)
        || sha256_prefixed(measurements_json.as_bytes()) != reference.measurements_hash
        || report["measurementsHash"] != reference.measurements_hash
        || report["tapAlgorithmVersion"] != tap::VERSION
    {
        return Err(EngineError::new(
            "CACHE_CORRUPT",
            "analysis tap report does not match its render reference",
        ));
    }
    let contributor: ContributorSpectrumReference =
        serde_json::from_value(report["contributorSpectrum"].clone()).map_err(|_| {
            EngineError::new(
                "CACHE_CORRUPT",
                "analysis tap contributor spectrum metadata is invalid",
            )
        })?;
    let phase: PhaseSpectrumReference = serde_json::from_value(report["phaseSpectrum"].clone())
        .map_err(|_| {
            EngineError::new(
                "CACHE_CORRUPT",
                "analysis tap phase spectrum metadata is invalid",
            )
        })?;
    let expected_bytes = contributor
        .windows
        .checked_mul(contributor.bin_count)
        .and_then(|values| values.checked_mul(8))
        .ok_or_else(|| EngineError::new("CACHE_CORRUPT", "contributor extent overflows"))?;
    let frames = usize::try_from(render.end_frame - render.start_frame)
        .map_err(|_| EngineError::new("CACHE_CORRUPT", "contributor range is too large"))?;
    let expected_windows = frames
        .checked_sub(FFT_SIZE)
        .map(|remaining| remaining / HOP_SIZE + 1)
        .unwrap_or(0);
    let (expected_first_bin, expected_bin_count) = contributor_bin_extent(render.sample_rate);
    if contributor.algorithm_version != CONTRIBUTOR_VERSION
        || contributor.fft_size != FFT_SIZE
        || contributor.hop_frames != HOP_SIZE
        || contributor.first_bin != expected_first_bin
        || contributor.bin_count != expected_bin_count
        || contributor.windows != expected_windows
        || !is_sha256(&report["contributorSpectrum"]["payloadHash"])
        || (contributor.status == "ok" && expected_bytes != contributor.payload_bytes)
        || !matches!(
            (contributor.status.as_str(), contributor.reason.as_deref()),
            ("ok", None) | ("unavailable", Some("resource-limit"))
        )
        || (contributor.status == "unavailable" && contributor.payload_bytes != 0)
    {
        return Err(EngineError::new(
            "CACHE_CORRUPT",
            "analysis tap contributor spectrum metadata is invalid",
        ));
    }
    let expected_phase_bytes = phase
        .windows
        .checked_mul(phase.bin_count)
        .and_then(|values| values.checked_mul(phase.channels))
        .and_then(|values| values.checked_mul(phase.components))
        .and_then(|values| values.checked_mul(8))
        .ok_or_else(|| EngineError::new("CACHE_CORRUPT", "phase extent overflows"))?;
    if phase.algorithm_version != PHASE_VERSION
        || phase.fft_size != FFT_SIZE
        || phase.hop_frames != HOP_SIZE
        || phase.first_bin != expected_first_bin
        || phase.bin_count != expected_bin_count
        || phase.windows != expected_windows
        || phase.channels != 2
        || phase.components != 2
        || !is_sha256(&report["phaseSpectrum"]["payloadHash"])
        || (phase.status == "ok" && expected_phase_bytes != phase.payload_bytes)
        || !matches!(
            (phase.status.as_str(), phase.reason.as_deref()),
            ("ok", None) | ("unavailable", Some("resource-limit"))
        )
        || (phase.status == "unavailable" && phase.payload_bytes != 0)
    {
        return Err(EngineError::new(
            "CACHE_CORRUPT",
            "analysis tap phase spectrum metadata is invalid",
        ));
    }
    Ok(Ok(LoadedReport {
        measurements,
        contributor,
        phase,
    }))
}

fn validate_grid_object(
    reference: &AnalysisTapReference,
    render_hash: &str,
    render: &LoadedRender,
    object: AnalysisTapObject,
) -> Result<std::result::Result<LoadedGrid, Value>> {
    let loaded = validate_report(reference, render_hash, render, &object.report)?;
    let LoadedReport { contributor, .. } = match loaded {
        Ok(loaded) => loaded,
        Err(diagnostic) => return Ok(Err(diagnostic)),
    };
    if contributor.payload_bytes != object.contributor_spectrum.len()
        || contributor.payload_hash != sha256_prefixed(&object.contributor_spectrum)
    {
        return Err(EngineError::new(
            "CACHE_CORRUPT",
            "analysis tap contributor spectrum payload is invalid",
        ));
    }
    if object.contributor_spectrum.chunks_exact(8).any(|chunk| {
        let power = f64::from_le_bytes(chunk.try_into().unwrap());
        !power.is_finite() || power < 0.0
    }) {
        return Err(EngineError::new(
            "CACHE_CORRUPT",
            "analysis tap contributor spectrum contains invalid power",
        ));
    }
    Ok(Ok(LoadedGrid {
        address: reference.address.clone(),
        reference: contributor,
        bytes: object.contributor_spectrum,
    }))
}

fn validate_phase_object(
    reference: &AnalysisTapReference,
    render_hash: &str,
    render: &LoadedRender,
    object: AnalysisTapObject,
) -> Result<std::result::Result<LoadedPhaseGrid, Value>> {
    let loaded = validate_report(reference, render_hash, render, &object.report)?;
    let LoadedReport { phase, .. } = match loaded {
        Ok(loaded) => loaded,
        Err(diagnostic) => return Ok(Err(diagnostic)),
    };
    if phase.payload_bytes != object.phase_spectrum.len()
        || phase.payload_hash != sha256_prefixed(&object.phase_spectrum)
    {
        return Err(EngineError::new(
            "CACHE_CORRUPT",
            "analysis tap phase spectrum payload is invalid",
        ));
    }
    if object.phase_spectrum.chunks_exact(8).any(|chunk| {
        let component = f64::from_le_bytes(chunk.try_into().unwrap());
        !component.is_finite()
    }) {
        return Err(EngineError::new(
            "CACHE_CORRUPT",
            "analysis tap phase spectrum contains invalid coefficients",
        ));
    }
    Ok(Ok(LoadedPhaseGrid {
        address: reference.address.clone(),
        reference: phase,
        bytes: object.phase_spectrum,
    }))
}

pub(crate) fn query_frames(
    project: &ProjectIr,
    range: Option<&Value>,
    sample_rate: u32,
    render_start: u64,
    render_end: u64,
) -> Result<(u64, u64)> {
    let Some(range) = range else {
        return Ok((render_start, render_end));
    };
    let resolved = crate::render::request::resolve_range_bounds(project, range, sample_rate)?;
    let (start, end) = (resolved.start_frame, resolved.end_frame);
    if end <= start {
        return Err(EngineError::new(
            "INVALID_TIME_RANGE",
            "analysis range must be non-empty",
        ));
    }
    if start < render_start || end > render_end {
        return Err(EngineError::new(
            "ANALYSIS_RANGE_OUT_OF_BOUNDS",
            "analysis range is outside the immutable source render",
        ));
    }
    Ok((start, end))
}

fn grid_energy(
    grid: &LoadedGrid,
    sample_rate: u32,
    local_start: usize,
    local_end: usize,
    low_hz: f64,
    high_hz: f64,
) -> Option<(f64, f64)> {
    if grid.reference.status != "ok" {
        return None;
    }
    let fft_size = grid.reference.fft_size;
    let bin_hz = f64::from(sample_rate) / fft_size as f64;
    let mut energy = 0.0_f64;
    let mut bin_energy = vec![0.0_f64; grid.reference.bin_count];
    let mut admitted = false;
    for window in 0..grid.reference.windows {
        let start = window * grid.reference.hop_frames;
        if start < local_start || start + fft_size > local_end {
            continue;
        }
        for (offset, bin_total) in bin_energy.iter_mut().enumerate() {
            let bin = grid.reference.first_bin + offset;
            let frequency = bin as f64 * bin_hz;
            if frequency < low_hz || frequency >= high_hz {
                continue;
            }
            let power = grid_power(grid, window, offset);
            if !power.is_finite() || power < 0.0 {
                return None;
            }
            admitted = true;
            energy += power;
            *bin_total += power;
        }
    }
    admitted.then(|| {
        let peak_offset = bin_energy
            .iter()
            .enumerate()
            .max_by(|left, right| left.1.total_cmp(right.1))
            .map(|(offset, _)| offset)
            .unwrap_or(0);
        let peak_bin = grid.reference.first_bin + peak_offset;
        (energy, peak_bin as f64 * bin_hz)
    })
}

pub(crate) fn run(
    project: &ProjectIr,
    project_hash: &str,
    render_hash: &str,
    options: ContributorsOptions,
    artifact_root: &Path,
) -> Result<ContributorsOutput> {
    if options
        .method
        .as_deref()
        .is_some_and(|method| method != "pre-sum-tap-energy")
    {
        return Ok(unavailable("unsupported-analysis", vec![]));
    }
    if options.summing_point.is_empty() {
        return Err(EngineError::new(
            "INVALID_ANALYSIS_OPTIONS",
            "contributors requires a named summing point",
        ));
    }
    if options.band.kind != "frequency-band"
        || options.band.low.unit != "hz"
        || options.band.high.unit != "hz"
        || !options.band.low.value.is_finite()
        || !options.band.high.value.is_finite()
        || options.band.low.value <= 0.0
        || options.band.high.value <= options.band.low.value
    {
        return Err(EngineError::new(
            "INVALID_UNIT_VALUE",
            "contributors requires a finite positive ordered FrequencyBand",
        ));
    }
    if project.standalone.source_kind != "arrangement" {
        return Ok(unavailable("unsupported-analysis", vec![]));
    }
    let render = match load_render(project, project_hash, render_hash, artifact_root)? {
        Ok(render) => render,
        Err(unavailable) => {
            return Ok(self::unavailable(
                unavailable.reason,
                unavailable.diagnostics,
            ));
        }
    };
    if render.references.is_empty() {
        return Ok(unavailable("tap-not-recorded", vec![]));
    }
    let boundary_exists = render.references.iter().any(|reference| {
        reference.address.id == options.summing_point
            && matches!(reference.address.kind.as_str(), "bus" | "master")
    });
    let inputs = render
        .references
        .iter()
        .filter(|reference| {
            reference.address.summing_point.as_deref() == Some(options.summing_point.as_str())
        })
        .collect::<Vec<_>>();
    if !boundary_exists {
        return Ok(unavailable("node-not-reachable", vec![]));
    }
    if inputs.is_empty() {
        return Ok(unavailable("tap-not-recorded", vec![]));
    }
    let (query_start, query_end) = query_frames(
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
    let mut diagnostics = Vec::new();
    let mut payload_unavailable = false;
    let mut measured = Vec::new();
    for reference in inputs {
        let grid = match load_grid(reference, render_hash, &render, &mut cache)? {
            Ok(grid) => grid,
            Err(diagnostic) => {
                diagnostics.push(diagnostic);
                continue;
            }
        };
        match grid_energy(
            &grid,
            render.sample_rate,
            local_start,
            local_end,
            options.band.low.value,
            options.band.high.value,
        ) {
            Some((energy, peak)) if energy > 0.0 => measured.push((grid.address.id, energy, peak)),
            Some(_) => {}
            None if grid.reference.status == "unavailable" => {
                payload_unavailable = true;
                diagnostics.push(json!({
                    "severity": "info",
                    "code": "ANALYSIS_PAYLOAD_UNAVAILABLE",
                    "message": "a contributor spectrum was not recorded",
                    "details": { "tapHash": reference.tap_hash, "reason": grid.reference.reason },
                }));
            }
            None => return Ok(unavailable("insufficient-data", diagnostics)),
        }
    }
    if !diagnostics.is_empty() {
        return Ok(unavailable(
            if payload_unavailable {
                "unsupported-analysis"
            } else {
                "tap-not-recorded"
            },
            diagnostics,
        ));
    }
    let total = measured.iter().map(|(_, energy, _)| energy).sum::<f64>();
    if total <= 0.0 || measured.is_empty() {
        return Ok(unavailable("insufficient-data", vec![]));
    }
    let value = measured
        .into_iter()
        .map(|(node, energy, peak_frequency)| Contributor {
            node,
            energy_share: UnitValue {
                unit: "norm",
                value: energy / total,
            },
            peak_frequency: UnitValue {
                unit: "hz",
                value: peak_frequency,
            },
            method: "pre-sum-tap-energy",
        })
        .collect::<Vec<_>>();
    let identity = json!({
        "analysisIdentityVersion": "1",
        "algorithmVersion": VERSION,
        "contributorAlgorithmVersion": CONTRIBUTOR_VERSION,
        "engineProfileHash": render.profile_hash,
        "sampleRate": render.sample_rate,
        "projectHash": project_hash,
        "renderHash": render_hash,
        "summingPoint": options.summing_point,
        "band": options.band,
        "range": { "startFrame": query_start, "endFrame": query_end },
        "tapReferences": render.references.iter().filter(|reference|
            reference.address.summing_point.as_deref() == Some(options.summing_point.as_str()))
            .collect::<Vec<_>>(),
        "value": value,
    });
    let path = write_query_manifest(artifact_root, "pre-sum-tap-energy", identity)?;
    Ok(ContributorsOutput::Ok {
        value,
        analysis_manifest_path: path,
    })
}
