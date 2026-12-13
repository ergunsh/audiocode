//! Immutable analysis-tap planning, identity, reports, and cache lifecycle.

use super::measurements::{ANALYSIS_VERSIONS, Measurements};
use super::spectrum::{
    CONTRIBUTOR_VERSION, ContributorSpectrumPayload, ContributorSpectrumReference, FFT_SIZE,
    HOP_SIZE, PHASE_VERSION, PhaseSpectrumPayload, PhaseSpectrumReference, SpectralPayloads,
    contributor_bin_extent,
};
use crate::artifact::cache::{AnalysisTapObject, CacheContext, Lookup, read_analysis_tap};
use crate::error::{EngineError, Result};
use crate::ir::canonical::{canonical_json, sha256_prefixed};
use crate::ir::types::{BusInputIr, DuckSourceIr, ProjectIr};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::path::Path;

pub(crate) const VERSION: &str = "routed-boundary-report-v4";

pub(crate) fn exact_json(value: &Value) -> Result<String> {
    fn write(value: &Value, output: &mut String) -> Result<()> {
        match value {
            Value::Null => output.push_str("null"),
            Value::Bool(value) => output.push_str(if *value { "true" } else { "false" }),
            Value::Number(value) => {
                if let Some(value) = value.as_i64() {
                    output.push_str(&value.to_string());
                } else if let Some(value) = value.as_u64() {
                    output.push_str(&value.to_string());
                } else if let Some(value) = value.as_f64() {
                    output.push_str(&format!("{value:.17e}"));
                } else {
                    return Err(EngineError::new(
                        "CACHE_CORRUPT",
                        "analysis tap contains an unsupported JSON number",
                    ));
                }
            }
            Value::String(value) => output.push_str(&serde_json::to_string(value)?),
            Value::Array(values) => {
                output.push('[');
                for (index, value) in values.iter().enumerate() {
                    if index != 0 {
                        output.push(',');
                    }
                    write(value, output)?;
                }
                output.push(']');
            }
            Value::Object(values) => {
                output.push('{');
                let mut entries = values.iter().collect::<Vec<_>>();
                entries.sort_by(|(left, _), (right, _)| left.cmp(right));
                for (index, (key, value)) in entries.into_iter().enumerate() {
                    if index != 0 {
                        output.push(',');
                    }
                    output.push_str(&serde_json::to_string(key)?);
                    output.push(':');
                    write(value, output)?;
                }
                output.push('}');
            }
        }
        Ok(())
    }

    let mut output = String::new();
    write(value, &mut output)?;
    Ok(output)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AnalysisTapAddress {
    pub kind: String,
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summing_point: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_index: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tap: Option<String>,
}

impl AnalysisTapAddress {
    fn boundary(kind: &str, id: &str) -> Self {
        Self {
            kind: kind.to_owned(),
            id: id.to_owned(),
            summing_point: None,
            input_index: None,
            tap: None,
        }
    }

    fn input(kind: &str, id: &str, summing_point: &str, input_index: usize) -> Self {
        Self {
            kind: kind.to_owned(),
            id: id.to_owned(),
            summing_point: Some(summing_point.to_owned()),
            input_index: Some(input_index),
            tap: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AnalysisTapReference {
    pub key: String,
    pub tap_hash: String,
    pub report_hash: String,
    pub measurements_hash: String,
    pub address: AnalysisTapAddress,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AnalysisTap {
    #[serde(flatten)]
    pub reference: AnalysisTapReference,
    pub measurements_json: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Capture {
    EmittedTarget,
    Bus { bus: String },
    BusInput { bus: String, input_index: usize },
    MasterInput { bus: String },
}

#[derive(Debug, Clone)]
pub(crate) struct PlannedTap {
    pub address: AnalysisTapAddress,
    pub capture: Capture,
}

pub(crate) fn selected(intent: &str) -> bool {
    matches!(intent, "analysis" | "inspection")
}

pub(crate) fn target_plan(
    project: &ProjectIr,
    requested_target: &str,
    resolved_node: &str,
) -> Vec<PlannedTap> {
    let address = if requested_target == project.roots.master {
        AnalysisTapAddress::boundary("master", requested_target)
    } else if project.buses.contains_key(requested_target) {
        AnalysisTapAddress::boundary("bus", requested_target)
    } else {
        AnalysisTapAddress::boundary("signal", resolved_node)
    };
    vec![PlannedTap {
        address,
        capture: Capture::EmittedTarget,
    }]
}

fn visit_bus(
    project: &ProjectIr,
    bus_id: &str,
    target_bus: &str,
    visited: &mut BTreeSet<String>,
    plan: &mut Vec<PlannedTap>,
) -> Result<()> {
    if !visited.insert(bus_id.to_owned()) {
        return Ok(());
    }
    let bus = project
        .buses
        .get(bus_id)
        .ok_or_else(|| EngineError::new("INVALID_IR", format!("missing bus: {bus_id}")))?;
    for input in &bus.inputs {
        match input {
            BusInputIr::Bus { bus } | BusInputIr::Send { source: bus, .. } => {
                visit_bus(project, bus, target_bus, visited, plan)?;
            }
            _ => {}
        }
    }
    if let Some(duck) = bus.duck.as_ref()
        && let DuckSourceIr::Bus { bus } = &duck.source
    {
        visit_bus(project, bus, target_bus, visited, plan)?;
    }

    let mut input_index = 0;
    for input in &bus.inputs {
        match input {
            BusInputIr::Arrangement { arrangement } => {
                plan.push(PlannedTap {
                    address: AnalysisTapAddress::input(
                        "arrangement-input",
                        arrangement,
                        bus_id,
                        input_index,
                    ),
                    capture: Capture::BusInput {
                        bus: bus_id.to_owned(),
                        input_index,
                    },
                });
                input_index += 1;
            }
            BusInputIr::Playable { patterns } => {
                for pattern in patterns {
                    plan.push(PlannedTap {
                        address: AnalysisTapAddress::input(
                            "playable-input",
                            pattern,
                            bus_id,
                            input_index,
                        ),
                        capture: Capture::BusInput {
                            bus: bus_id.to_owned(),
                            input_index,
                        },
                    });
                    input_index += 1;
                }
            }
            BusInputIr::Clip { clip } => {
                plan.push(PlannedTap {
                    address: AnalysisTapAddress::input("clip-input", clip, bus_id, input_index),
                    capture: Capture::BusInput {
                        bus: bus_id.to_owned(),
                        input_index,
                    },
                });
                input_index += 1;
            }
            BusInputIr::Bus { bus } => {
                plan.push(PlannedTap {
                    address: AnalysisTapAddress::input("bus-input", bus, bus_id, input_index),
                    capture: Capture::BusInput {
                        bus: bus_id.to_owned(),
                        input_index,
                    },
                });
                input_index += 1;
            }
            BusInputIr::Send {
                source, pre_fader, ..
            } => {
                let mut address =
                    AnalysisTapAddress::input("send-input", source, bus_id, input_index);
                address.tap = Some(
                    if *pre_fader {
                        "pre-fader"
                    } else {
                        "post-fader"
                    }
                    .to_owned(),
                );
                plan.push(PlannedTap {
                    address,
                    capture: Capture::BusInput {
                        bus: bus_id.to_owned(),
                        input_index,
                    },
                });
                input_index += 1;
            }
            BusInputIr::Graph { .. } => {
                return Err(EngineError::new(
                    "INVALID_IR",
                    "arrangement bus cannot plan an unplaced graph tap",
                ));
            }
        }
    }
    plan.push(PlannedTap {
        address: AnalysisTapAddress::boundary("bus", bus_id),
        capture: if bus_id == target_bus {
            Capture::EmittedTarget
        } else {
            Capture::Bus {
                bus: bus_id.to_owned(),
            }
        },
    });
    Ok(())
}

pub(crate) fn routing_plan(project: &ProjectIr, target: &str) -> Result<Vec<PlannedTap>> {
    let master_target = target == project.roots.master;
    let master = project
        .masters
        .get(&project.roots.master)
        .ok_or_else(|| EngineError::new("INVALID_IR", "master root is missing"))?;
    let target_bus = if master_target {
        master.input.as_str()
    } else {
        target
    };
    let mut plan = Vec::new();
    visit_bus(
        project,
        target_bus,
        target_bus,
        &mut BTreeSet::new(),
        &mut plan,
    )?;
    if master_target {
        if let Some(root) = plan.last_mut()
            && root.capture == Capture::EmittedTarget
        {
            root.capture = Capture::Bus {
                bus: target_bus.to_owned(),
            };
        }
        plan.push(PlannedTap {
            address: AnalysisTapAddress::input("bus-input", target_bus, &project.roots.master, 0),
            capture: Capture::MasterInput {
                bus: target_bus.to_owned(),
            },
        });
        plan.push(PlannedTap {
            address: AnalysisTapAddress::boundary("master", &project.roots.master),
            capture: Capture::EmittedTarget,
        });
    }
    Ok(plan)
}

fn reference_base(
    render_hash: &str,
    address: AnalysisTapAddress,
    target_structural_hash: &str,
    start_frame: u64,
    end_frame: usize,
    sample_rate: u32,
    profile_hash: &str,
) -> Result<(String, String)> {
    let identity = json!({
        "analysisTapIdentityVersion": "2",
        "kind": "routed-boundary",
        "renderHash": render_hash,
        "address": address,
        "renderTargetStructuralHash": target_structural_hash,
        "range": { "startFrame": start_frame, "endFrame": end_frame },
        "sampleRate": sample_rate,
        "engineProfileHash": profile_hash,
        "tapAlgorithmVersion": VERSION,
    });
    let tap_hash = sha256_prefixed(canonical_json(&identity)?.as_bytes());
    Ok((format!("analysis-tap:{tap_hash}"), tap_hash))
}

#[allow(clippy::too_many_arguments)]
fn reference(
    render_hash: &str,
    address: AnalysisTapAddress,
    target_structural_hash: &str,
    start_frame: u64,
    end_frame: usize,
    sample_rate: u32,
    profile_hash: &str,
    measurements_json: &str,
) -> Result<AnalysisTapReference> {
    let (key, tap_hash) = reference_base(
        render_hash,
        address.clone(),
        target_structural_hash,
        start_frame,
        end_frame,
        sample_rate,
        profile_hash,
    )?;
    let measurements_hash = sha256_prefixed(measurements_json.as_bytes());
    Ok(AnalysisTapReference {
        key,
        tap_hash,
        report_hash: String::new(),
        measurements_hash,
        address,
    })
}

#[allow(clippy::too_many_arguments)]
fn report_bytes(
    reference: &AnalysisTapReference,
    render_hash: &str,
    target_structural_hash: &str,
    start_frame: u64,
    end_frame: usize,
    sample_rate: u32,
    profile_hash: &str,
    measurements_json: &str,
    contributor_spectrum: &ContributorSpectrumReference,
    phase_spectrum: &PhaseSpectrumReference,
) -> Result<Vec<u8>> {
    let report = json!({
        "schemaVersion": "4",
        "tapHash": reference.tap_hash,
        "measurementsHash": reference.measurements_hash,
        "renderHash": render_hash,
        "address": reference.address,
        "renderTargetStructuralHash": target_structural_hash,
        "range": { "startFrame": start_frame, "endFrame": end_frame },
        "sampleRate": sample_rate,
        "engineProfileHash": profile_hash,
        "tapAlgorithmVersion": VERSION,
        "measurementsJson": measurements_json,
        "contributorSpectrum": contributor_spectrum,
        "phaseSpectrum": phase_spectrum,
    });
    Ok(format!("{}\n", exact_json(&report)?).into_bytes())
}

pub(crate) fn validate_full_measurements(value: &Value) -> Result<()> {
    let object = value.as_object().ok_or_else(|| {
        EngineError::new(
            "CACHE_CORRUPT",
            "analysis tap measurements are not an object",
        )
    })?;
    let required = [
        "clipping",
        "crestFactor",
        "detail",
        "envelope",
        "loudness",
        "peak",
        "profile",
        "spectrum",
        "stereo",
        "transients",
    ];
    if object.len() != required.len() || required.iter().any(|key| !object.contains_key(*key)) {
        return Err(EngineError::new(
            "CACHE_CORRUPT",
            "analysis tap measurements do not have the exact full shape",
        ));
    }
    if value["detail"] != "full"
        || value["profile"]["loudnessStandard"] != "ITU-R-BS.1770-4"
        || value["profile"]["loudnessRangeStandard"] != "EBU-Tech-3342"
        || value["profile"]["truePeakOversample"] != 4
        || value["profile"]["algorithmVersions"]["peak"] != ANALYSIS_VERSIONS.peak
        || value["profile"]["algorithmVersions"]["true_peak"] != ANALYSIS_VERSIONS.true_peak
        || value["profile"]["algorithmVersions"]["crest"] != ANALYSIS_VERSIONS.crest
        || value["profile"]["algorithmVersions"]["loudness"] != ANALYSIS_VERSIONS.loudness
        || value["profile"]["algorithmVersions"]["spectrum"] != ANALYSIS_VERSIONS.spectrum
        || value["profile"]["algorithmVersions"]["stereo"] != ANALYSIS_VERSIONS.stereo
        || value["profile"]["algorithmVersions"]["envelope"] != ANALYSIS_VERSIONS.envelope
        || value["profile"]["algorithmVersions"]["transients"] != ANALYSIS_VERSIONS.transients
        || !required
            .iter()
            .filter(|key| **key != "detail" && **key != "profile")
            .all(|key| value[*key].is_object())
    {
        return Err(EngineError::new(
            "CACHE_CORRUPT",
            "analysis tap measurement profile or group shape is incompatible",
        ));
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn create(
    address: AnalysisTapAddress,
    render_hash: &str,
    target_structural_hash: &str,
    start_frame: u64,
    end_frame: usize,
    sample_rate: u32,
    profile_hash: &str,
    measurements: &Measurements,
    spectral_payloads: Option<&SpectralPayloads>,
    cache: &mut CacheContext<'_>,
) -> Result<AnalysisTap> {
    let measurements_json = serde_json::to_string(measurements)?;
    validate_full_measurements(&serde_json::from_str(&measurements_json)?)?;
    let empty_payload = ContributorSpectrumPayload {
        reference: ContributorSpectrumReference {
            status: "unavailable".to_owned(),
            reason: Some("not-requested".to_owned()),
            algorithm_version: CONTRIBUTOR_VERSION.to_owned(),
            fft_size: FFT_SIZE,
            hop_frames: HOP_SIZE,
            first_bin: 0,
            bin_count: 0,
            windows: 0,
            payload_hash: sha256_prefixed(&[]),
            payload_bytes: 0,
        },
        bytes: Vec::new(),
    };
    let empty_phase_payload = PhaseSpectrumPayload {
        reference: PhaseSpectrumReference {
            status: "unavailable".to_owned(),
            reason: Some("not-requested".to_owned()),
            algorithm_version: PHASE_VERSION.to_owned(),
            fft_size: FFT_SIZE,
            hop_frames: HOP_SIZE,
            first_bin: 0,
            bin_count: 0,
            windows: 0,
            channels: 2,
            components: 2,
            payload_hash: sha256_prefixed(&[]),
            payload_bytes: 0,
        },
        bytes: Vec::new(),
    };
    let contributor_payload = spectral_payloads
        .map(|payloads| &payloads.contributor)
        .unwrap_or(&empty_payload);
    let phase_payload = spectral_payloads
        .map(|payloads| &payloads.phase)
        .unwrap_or(&empty_phase_payload);
    let mut reference = reference(
        render_hash,
        address,
        target_structural_hash,
        start_frame,
        end_frame,
        sample_rate,
        profile_hash,
        &measurements_json,
    )?;
    let expected = report_bytes(
        &reference,
        render_hash,
        target_structural_hash,
        start_frame,
        end_frame,
        sample_rate,
        profile_hash,
        &measurements_json,
        &contributor_payload.reference,
        &phase_payload.reference,
    )?;
    reference.report_hash = sha256_prefixed(&expected);
    let guard = cache.analysis_tap_guard(&reference.tap_hash)?;
    let key = guard.cache_key();
    let publish = match guard.lookup()? {
        Lookup::Miss => {
            cache.report.miss(key.clone());
            true
        }
        Lookup::Hit(object)
            if object.report == expected
                && object.contributor_spectrum == contributor_payload.bytes
                && object.phase_spectrum == phase_payload.bytes =>
        {
            cache.report.hit(key);
            false
        }
        Lookup::Hit(_) => {
            let reason = "analysis tap report does not match its identity and measurements";
            let quarantine = guard.quarantine(reason)?;
            cache.report.corrupt(&key, reason.to_owned(), &quarantine);
            true
        }
        Lookup::Corrupt(reason) => {
            let quarantine = guard.quarantine(&reason)?;
            cache.report.corrupt(&key, reason, &quarantine);
            true
        }
    };
    if publish {
        guard.publish(&AnalysisTapObject {
            report: expected,
            contributor_spectrum: contributor_payload.bytes.clone(),
            phase_spectrum: phase_payload.bytes.clone(),
        })?;
    }
    Ok(AnalysisTap {
        reference,
        measurements_json,
    })
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn restore(
    reference: AnalysisTapReference,
    expected_address: &AnalysisTapAddress,
    render_hash: &str,
    target_structural_hash: &str,
    start_frame: u64,
    end_frame: usize,
    sample_rate: u32,
    profile_hash: &str,
    cache: &mut CacheContext<'_>,
) -> Result<Option<AnalysisTap>> {
    let (key, tap_hash) = reference_base(
        render_hash,
        expected_address.clone(),
        target_structural_hash,
        start_frame,
        end_frame,
        sample_rate,
        profile_hash,
    )?;
    if reference.key != key
        || reference.tap_hash != tap_hash
        || reference.address != *expected_address
    {
        return Ok(None);
    }
    let guard = cache.analysis_tap_guard(&reference.tap_hash)?;
    let cache_key = guard.cache_key();
    let object = match guard.lookup()? {
        Lookup::Miss => {
            cache.report.miss(cache_key);
            return Ok(None);
        }
        Lookup::Corrupt(reason) => {
            let quarantine = guard.quarantine(&reason)?;
            cache.report.corrupt(&cache_key, reason, &quarantine);
            return Ok(None);
        }
        Lookup::Hit(object) => object,
    };
    if sha256_prefixed(&object.report) != reference.report_hash {
        let reason = "analysis tap report hash does not match the manifest reference";
        let quarantine = guard.quarantine(reason)?;
        cache
            .report
            .corrupt(&cache_key, reason.to_owned(), &quarantine);
        return Ok(None);
    }
    let parsed: Value = match serde_json::from_slice(&object.report) {
        Ok(value) => value,
        Err(error) => {
            let reason = format!("analysis tap report is invalid JSON: {error}");
            let quarantine = guard.quarantine(&reason)?;
            cache.report.corrupt(&cache_key, reason, &quarantine);
            return Ok(None);
        }
    };
    let valid = (|| -> Result<String> {
        let measurements_json = parsed
            .get("measurementsJson")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                EngineError::new(
                    "CACHE_CORRUPT",
                    "analysis tap report lacks measurements JSON",
                )
            })?
            .to_owned();
        let measurements: Value = serde_json::from_str(&measurements_json).map_err(|error| {
            EngineError::new(
                "CACHE_CORRUPT",
                format!("analysis tap measurements are invalid JSON: {error}"),
            )
        })?;
        validate_full_measurements(&measurements)?;
        let measurements_hash = sha256_prefixed(measurements_json.as_bytes());
        if measurements_hash != reference.measurements_hash {
            return Err(EngineError::new(
                "CACHE_CORRUPT",
                "analysis tap measurement hash does not match the manifest reference",
            ));
        }
        let fields = parsed.as_object().ok_or_else(|| {
            EngineError::new("CACHE_CORRUPT", "analysis tap report is not an object")
        })?;
        let expected_fields = [
            "address",
            "contributorSpectrum",
            "engineProfileHash",
            "measurementsJson",
            "measurementsHash",
            "phaseSpectrum",
            "range",
            "renderHash",
            "renderTargetStructuralHash",
            "sampleRate",
            "schemaVersion",
            "tapAlgorithmVersion",
            "tapHash",
        ];
        if fields.len() != expected_fields.len()
            || expected_fields
                .iter()
                .any(|field| !fields.contains_key(*field))
            || parsed["schemaVersion"] != "4"
            || parsed["tapHash"] != reference.tap_hash
            || parsed["measurementsHash"] != reference.measurements_hash
            || parsed["renderHash"] != render_hash
            || parsed["address"] != serde_json::to_value(&reference.address)?
            || parsed["renderTargetStructuralHash"] != target_structural_hash
            || parsed["range"] != json!({ "startFrame": start_frame, "endFrame": end_frame })
            || parsed["sampleRate"] != sample_rate
            || parsed["engineProfileHash"] != profile_hash
            || parsed["tapAlgorithmVersion"] != VERSION
        {
            return Err(EngineError::new(
                "CACHE_CORRUPT",
                "analysis tap report fields do not match the requested object",
            ));
        }
        let contributor: ContributorSpectrumReference =
            serde_json::from_value(parsed["contributorSpectrum"].clone()).map_err(|error| {
                EngineError::new(
                    "CACHE_CORRUPT",
                    format!("analysis tap contributor spectrum is invalid: {error}"),
                )
            })?;
        let phase: PhaseSpectrumReference = serde_json::from_value(parsed["phaseSpectrum"].clone())
            .map_err(|error| {
                EngineError::new(
                    "CACHE_CORRUPT",
                    format!("analysis tap phase spectrum is invalid: {error}"),
                )
            })?;
        let expected_payload_bytes = contributor
            .windows
            .checked_mul(contributor.bin_count)
            .and_then(|values| values.checked_mul(std::mem::size_of::<f64>()))
            .ok_or_else(|| {
                EngineError::new(
                    "CACHE_CORRUPT",
                    "analysis tap contributor spectrum extent overflows",
                )
            })?;
        let expected_phase_bytes = phase
            .windows
            .checked_mul(phase.bin_count)
            .and_then(|values| values.checked_mul(phase.channels))
            .and_then(|values| values.checked_mul(phase.components))
            .and_then(|values| values.checked_mul(std::mem::size_of::<f64>()))
            .ok_or_else(|| {
                EngineError::new(
                    "CACHE_CORRUPT",
                    "analysis tap phase spectrum extent overflows",
                )
            })?;
        let input_payload = reference.address.summing_point.is_some();
        let frames = end_frame
            .checked_sub(usize::try_from(start_frame).map_err(|_| {
                EngineError::new("CACHE_CORRUPT", "analysis tap range is too large")
            })?)
            .ok_or_else(|| EngineError::new("CACHE_CORRUPT", "analysis tap range is invalid"))?;
        let expected_windows = frames
            .checked_sub(FFT_SIZE)
            .map(|remaining| remaining / HOP_SIZE + 1)
            .unwrap_or(0);
        let (expected_first_bin, expected_bin_count) = contributor_bin_extent(sample_rate);
        if contributor.algorithm_version != CONTRIBUTOR_VERSION
            || contributor.fft_size != FFT_SIZE
            || contributor.hop_frames != HOP_SIZE
            || contributor.payload_bytes != object.contributor_spectrum.len()
            || contributor.payload_hash != sha256_prefixed(&object.contributor_spectrum)
            || (contributor.status == "ok" && expected_payload_bytes != contributor.payload_bytes)
            || (input_payload
                && (contributor.first_bin != expected_first_bin
                    || contributor.bin_count != expected_bin_count
                    || contributor.windows != expected_windows
                    || !matches!(
                        (contributor.status.as_str(), contributor.reason.as_deref()),
                        ("ok", None) | ("unavailable", Some("resource-limit"))
                    )))
            || (!input_payload
                && (contributor.status != "unavailable"
                    || contributor.reason.as_deref() != Some("not-requested")
                    || contributor.first_bin != 0
                    || contributor.bin_count != 0
                    || contributor.windows != 0))
            || (contributor.status == "unavailable" && contributor.payload_bytes != 0)
        {
            return Err(EngineError::new(
                "CACHE_CORRUPT",
                "analysis tap contributor spectrum does not match its payload",
            ));
        }
        if phase.algorithm_version != PHASE_VERSION
            || phase.fft_size != FFT_SIZE
            || phase.hop_frames != HOP_SIZE
            || phase.channels != 2
            || phase.components != 2
            || phase.payload_bytes != object.phase_spectrum.len()
            || phase.payload_hash != sha256_prefixed(&object.phase_spectrum)
            || (phase.status == "ok" && expected_phase_bytes != phase.payload_bytes)
            || (input_payload
                && (phase.first_bin != expected_first_bin
                    || phase.bin_count != expected_bin_count
                    || phase.windows != expected_windows
                    || !matches!(
                        (phase.status.as_str(), phase.reason.as_deref()),
                        ("ok", None) | ("unavailable", Some("resource-limit"))
                    )))
            || (!input_payload
                && (phase.status != "unavailable"
                    || phase.reason.as_deref() != Some("not-requested")
                    || phase.first_bin != 0
                    || phase.bin_count != 0
                    || phase.windows != 0))
            || (phase.status == "unavailable" && phase.payload_bytes != 0)
        {
            return Err(EngineError::new(
                "CACHE_CORRUPT",
                "analysis tap phase spectrum does not match its payload",
            ));
        }
        Ok(measurements_json)
    })();
    let measurements_json = match valid {
        Ok(measurements_json) => measurements_json,
        Err(error) => {
            let reason = format!("{}: {}", error.code, error.message);
            let quarantine = guard.quarantine(&reason)?;
            cache.report.corrupt(&cache_key, reason, &quarantine);
            return Ok(None);
        }
    };
    cache.report.hit(cache_key);
    Ok(Some(AnalysisTap {
        reference,
        measurements_json,
    }))
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn inspect_read_only(
    reference: Option<&AnalysisTapReference>,
    expected_address: &AnalysisTapAddress,
    render_hash: &str,
    target_structural_hash: &str,
    start_frame: u64,
    end_frame: usize,
    sample_rate: u32,
    schema: &str,
    profile_hash: &str,
    artifact_root: &Path,
) -> Result<(String, bool)> {
    let (key, tap_hash) = reference_base(
        render_hash,
        expected_address.clone(),
        target_structural_hash,
        start_frame,
        end_frame,
        sample_rate,
        profile_hash,
    )?;
    let Some(reference) = reference else {
        return Ok((key, false));
    };
    if reference.key != key
        || reference.tap_hash != tap_hash
        || reference.address != *expected_address
    {
        return Ok((key, false));
    }
    let object = match read_analysis_tap(artifact_root, schema, profile_hash, &reference.tap_hash)?
    {
        Lookup::Hit(object) => object,
        Lookup::Miss | Lookup::Corrupt(_) => return Ok((key, false)),
    };
    if sha256_prefixed(&object.report) != reference.report_hash {
        return Ok((key, false));
    }
    let parsed: Value = match serde_json::from_slice(&object.report) {
        Ok(value) => value,
        Err(_) => return Ok((key, false)),
    };
    let measurements_json = match parsed.get("measurementsJson").and_then(Value::as_str) {
        Some(value) => value,
        None => return Ok((key, false)),
    };
    let measurements: Value = match serde_json::from_str(measurements_json) {
        Ok(value) => value,
        Err(_) => return Ok((key, false)),
    };
    let fields = match parsed.as_object() {
        Some(fields) => fields,
        None => return Ok((key, false)),
    };
    let expected_fields = [
        "address",
        "contributorSpectrum",
        "engineProfileHash",
        "measurementsJson",
        "measurementsHash",
        "phaseSpectrum",
        "range",
        "renderHash",
        "renderTargetStructuralHash",
        "sampleRate",
        "schemaVersion",
        "tapAlgorithmVersion",
        "tapHash",
    ];
    if fields.len() != expected_fields.len()
        || expected_fields
            .iter()
            .any(|field| !fields.contains_key(*field))
        || validate_full_measurements(&measurements).is_err()
        || sha256_prefixed(measurements_json.as_bytes()) != reference.measurements_hash
        || parsed["schemaVersion"] != "4"
        || parsed["tapHash"] != reference.tap_hash
        || parsed["measurementsHash"] != reference.measurements_hash
        || parsed["renderHash"] != render_hash
        || parsed["address"] != serde_json::to_value(&reference.address)?
        || parsed["renderTargetStructuralHash"] != target_structural_hash
        || parsed["range"] != json!({ "startFrame": start_frame, "endFrame": end_frame })
        || parsed["sampleRate"] != sample_rate
        || parsed["engineProfileHash"] != profile_hash
        || parsed["tapAlgorithmVersion"] != VERSION
    {
        return Ok((key, false));
    }
    let contributor: ContributorSpectrumReference =
        match serde_json::from_value(parsed["contributorSpectrum"].clone()) {
            Ok(value) => value,
            Err(_) => return Ok((key, false)),
        };
    let phase: PhaseSpectrumReference =
        match serde_json::from_value(parsed["phaseSpectrum"].clone()) {
            Ok(value) => value,
            Err(_) => return Ok((key, false)),
        };
    let expected_payload_bytes = contributor
        .windows
        .checked_mul(contributor.bin_count)
        .and_then(|values| values.checked_mul(std::mem::size_of::<f64>()));
    let expected_phase_bytes = phase
        .windows
        .checked_mul(phase.bin_count)
        .and_then(|values| values.checked_mul(phase.channels))
        .and_then(|values| values.checked_mul(phase.components))
        .and_then(|values| values.checked_mul(std::mem::size_of::<f64>()));
    let input_payload = reference.address.summing_point.is_some();
    let frames = end_frame.saturating_sub(start_frame as usize);
    let expected_windows = frames
        .checked_sub(FFT_SIZE)
        .map(|remaining| remaining / HOP_SIZE + 1)
        .unwrap_or(0);
    let (expected_first_bin, expected_bin_count) = contributor_bin_extent(sample_rate);
    let contributor_valid = contributor.algorithm_version == CONTRIBUTOR_VERSION
        && contributor.fft_size == FFT_SIZE
        && contributor.hop_frames == HOP_SIZE
        && contributor.payload_bytes == object.contributor_spectrum.len()
        && contributor.payload_hash == sha256_prefixed(&object.contributor_spectrum)
        && (contributor.status != "ok"
            || expected_payload_bytes == Some(contributor.payload_bytes))
        && if input_payload {
            contributor.first_bin == expected_first_bin
                && contributor.bin_count == expected_bin_count
                && contributor.windows == expected_windows
                && matches!(
                    (contributor.status.as_str(), contributor.reason.as_deref()),
                    ("ok", None) | ("unavailable", Some("resource-limit"))
                )
        } else {
            contributor.status == "unavailable"
                && contributor.reason.as_deref() == Some("not-requested")
                && contributor.first_bin == 0
                && contributor.bin_count == 0
                && contributor.windows == 0
        }
        && (contributor.status != "unavailable" || contributor.payload_bytes == 0);
    let phase_valid = phase.algorithm_version == PHASE_VERSION
        && phase.fft_size == FFT_SIZE
        && phase.hop_frames == HOP_SIZE
        && phase.channels == 2
        && phase.components == 2
        && phase.payload_bytes == object.phase_spectrum.len()
        && phase.payload_hash == sha256_prefixed(&object.phase_spectrum)
        && (phase.status != "ok" || expected_phase_bytes == Some(phase.payload_bytes))
        && if input_payload {
            phase.first_bin == expected_first_bin
                && phase.bin_count == expected_bin_count
                && phase.windows == expected_windows
                && matches!(
                    (phase.status.as_str(), phase.reason.as_deref()),
                    ("ok", None) | ("unavailable", Some("resource-limit"))
                )
        } else {
            phase.status == "unavailable"
                && phase.reason.as_deref() == Some("not-requested")
                && phase.first_bin == 0
                && phase.bin_count == 0
                && phase.windows == 0
        }
        && (phase.status != "unavailable" || phase.payload_bytes == 0);
    let payloads_valid = contributor_valid
        && phase_valid
        && contributor.payload_bytes == object.contributor_spectrum.len()
        && contributor.payload_hash == sha256_prefixed(&object.contributor_spectrum)
        && phase.payload_bytes == object.phase_spectrum.len()
        && phase.payload_hash == sha256_prefixed(&object.phase_spectrum);
    Ok((key, payloads_valid))
}
