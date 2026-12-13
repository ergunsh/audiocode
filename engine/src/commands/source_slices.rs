//! Cached source-domain transient boundaries. No render target or WAV is needed.
use super::source_info::{SourceInfoCommand, prepare};
use crate::analysis::transients::source_positions;
use crate::artifact::cache::{CacheContext, Lookup};
use crate::error::{EngineError, Result};
use crate::ir::canonical::{canonical_json, sha256_prefixed};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{fs, path::PathBuf};

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Options {
    sensitivity: f64,
    min_gap_ms: f64,
}

pub(crate) struct SourceSlicesCommand {
    pub(crate) source: SourceInfoCommand,
    pub(crate) options_path: PathBuf,
}

fn valid_positions(value: &Value, frames: usize, rate: u32, min_gap: usize) -> bool {
    let Some(positions) = value.as_array() else {
        return false;
    };
    if positions.len() > 4096 {
        return false;
    }
    let mut last = None;
    for position in positions {
        let Some(frame) = position
            .as_u64()
            .and_then(|frame| usize::try_from(frame).ok())
        else {
            return false;
        };
        if frame >= frames || last.is_some_and(|last| frame <= last || frame - last < min_gap) {
            return false;
        }
        // Every position must be the beginning of a complete detector window.
        if rate >= 100 {
            let index = (frame as u128 * 100).div_ceil(u128::from(rate));
            if index * u128::from(rate) / 100 != frame as u128
                || (index + 1) * u128::from(rate) / 100 > frames as u128
            {
                return false;
            }
        }
        last = Some(frame);
    }
    true
}

pub(crate) fn run(command: SourceSlicesCommand) -> Result<Value> {
    if fs::metadata(&command.options_path)?.len() > 4096 {
        return Err(EngineError::new(
            "INVALID_ANALYSIS_OPTIONS",
            "source slicing options exceed 4096 bytes",
        ));
    }
    let options: Options = serde_json::from_slice(&fs::read(&command.options_path)?)
        .map_err(|error| EngineError::new("INVALID_ANALYSIS_OPTIONS", error.to_string()))?;
    if !options.sensitivity.is_finite()
        || !(0.0..=1.0).contains(&options.sensitivity)
        || !options.min_gap_ms.is_finite()
        || options.min_gap_ms < 0.0
    {
        return Err(EngineError::new(
            "INVALID_ANALYSIS_OPTIONS",
            "source slicing requires sensitivity in 0..1 and a finite nonnegative gap",
        ));
    }
    let mut prepared = prepare(&command.source, true)?;
    let audio = &prepared.audio;
    let gap = (options.min_gap_ms / 1000.0 * f64::from(audio.sample_rate)).ceil();
    if !gap.is_finite() || gap >= usize::MAX as f64 {
        return Err(EngineError::new(
            "RESOURCE_LIMIT",
            "source transient gap exceeds addressable frames",
        ));
    }
    let identity = json!({"version":"source-slices-v1", "contentHash":prepared.content_hash,
        "sampleRate":audio.sample_rate,"channels":audio.channels,"frames":audio.frames(),
        "sensitivity":options.sensitivity,"minGapFrames":gap as usize});
    let query_hash = sha256_prefixed(canonical_json(&identity)?.as_bytes());
    let cache = CacheContext::new(
        &command.source.artifact_root,
        &prepared.schema,
        &prepared.profile_hash,
    );
    let guard = cache.source_query_guard(&query_hash)?;
    let cache_key = guard.cache_key();
    let mut cached = None;
    let reason = match guard.lookup()? {
        Lookup::Miss => None,
        Lookup::Corrupt(reason) => Some(reason),
        Lookup::Hit(bytes) => {
            let report = serde_json::from_slice::<Value>(&bytes).ok();
            match report {
                Some(report)
                    if report.get("identity") == Some(&identity)
                        && valid_positions(
                            &report["positions"],
                            audio.frames(),
                            audio.sample_rate,
                            gap as usize,
                        )
                        && report.get("resultHash").and_then(Value::as_str)
                            == Some(
                                sha256_prefixed(canonical_json(&report["positions"])?.as_bytes())
                                    .as_str(),
                            ) =>
                {
                    cached = Some(report["positions"].clone());
                    None
                }
                _ => Some("source query identity, boundaries or checksum are invalid".to_owned()),
            }
        }
    };
    if let Some(reason) = reason {
        let quarantine = guard.quarantine(&reason)?;
        prepared.report.corrupt(&cache_key, reason, &quarantine);
    }
    let was_cached = cached.is_some();
    let positions = if let Some(positions) = cached {
        prepared.report.hit(cache_key);
        positions
    } else {
        prepared.report.miss(cache_key);
        let positions = json!(source_positions(
            audio,
            options.sensitivity,
            options.min_gap_ms
        )?);
        let report = json!({"identity":identity,"positions":positions,
            "resultHash":sha256_prefixed(canonical_json(&positions)?.as_bytes())});
        guard.publish(canonical_json(&report)?.as_bytes())?;
        positions
    };
    Ok(
        json!({"version":"source-slices-v1", "projectHash":prepared.project_hash,
        "sourceProjectHash":prepared.source_project_hash, "contentHash":prepared.content_hash,
        "frames":audio.frames(),"sampleRate":audio.sample_rate,"positions":positions,
        "queryHash":query_hash,"cached":was_cached,
        "cache":{"hits":prepared.report.hits(),"misses":prepared.report.misses()},
        "diagnostics":prepared.report.diagnostics(),"engineProfile":prepared.profile}),
    )
}
