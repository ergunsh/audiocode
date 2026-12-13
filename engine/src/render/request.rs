//! Parsing and normalizing a render request: the options file schema,
//! render-option validation, target resolution, and time-range resolution.
//! No I/O beyond the caller-supplied `Value`/IR references — reading the
//! options file itself is the caller's job.

use crate::error::{EngineError, Result};
use crate::ir::clock::{beat, compile_meter_map, compile_tempo_map};
use crate::ir::types::{GraphIr, ProjectIr};
use crate::value::round_ties_even;
use serde::Deserialize;
use serde_json::Value;

/// The range discriminant and unit records are validated by resolve_range.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RenderOptions {
    pub(crate) range: Value,
    pub(crate) quality: String,
    pub(crate) intent: String,
    pub(crate) seed: i64,
    pub(crate) sample_rate: u32,
    pub(crate) encoding: String,
    pub(crate) tail: Value,
}

pub(crate) fn validate_render_options(options: &RenderOptions) -> Result<()> {
    if !matches!(options.sample_rate, 44_100 | 48_000 | 96_000) {
        return Err(EngineError::new(
            "INVALID_RENDER_OPTIONS",
            "unsupported sample rate",
        ));
    }
    if !matches!(options.quality.as_str(), "preview" | "final")
        || !matches!(
            options.intent.as_str(),
            "preview" | "analysis" | "inspection" | "export"
        )
    {
        return Err(EngineError::new(
            "INVALID_RENDER_OPTIONS",
            "unknown quality or intent",
        ));
    }
    if options.intent == "export" && options.quality != "final" {
        return Err(EngineError::new(
            "INVALID_RENDER_OPTIONS",
            "export requires final quality",
        ));
    }
    if !matches!(options.encoding.as_str(), "wav-f32" | "wav-pcm24") {
        return Err(EngineError::new(
            "INVALID_RENDER_OPTIONS",
            "unsupported encoding",
        ));
    }
    let valid_tail = matches!(options.tail.as_str(), Some("truncate" | "auto"))
        || options.tail.as_object().is_some_and(|tail| {
            tail.len() == 2
                && tail.get("unit").and_then(Value::as_str) == Some("ms")
                && tail
                    .get("value")
                    .and_then(Value::as_f64)
                    .is_some_and(|value| value.is_finite() && (0.0..=3_600_000.0).contains(&value))
        });
    if !valid_tail {
        return Err(EngineError::new(
            "INVALID_RENDER_OPTIONS",
            "tail must be truncate, auto, or finite Ms no greater than one hour",
        ));
    }
    Ok(())
}

pub(crate) fn resolve_target(project: &ProjectIr, graph: &GraphIr, target: &str) -> Result<String> {
    if target == project.roots.master || project.buses.contains_key(target) {
        return Ok(graph.root.clone());
    }
    if graph.nodes.contains_key(target) {
        return Ok(target.to_owned());
    }
    if let Some(node) = project
        .aliases
        .get(target)
        .or_else(|| graph.aliases.get(target))
    {
        return Ok(node.clone());
    }
    Err(EngineError::new(
        "INVALID_RENDER_TARGET",
        format!("unknown target: {target}"),
    ))
}

pub(crate) struct SecondsRange {
    pub(crate) start_seconds: f64,
    pub(crate) end_seconds: f64,
    pub(crate) start_frame: u64,
    pub(crate) end_frame: u64,
}

/// Shared by render, estimate and immutable analysis queries. Musical bounds
/// reach the native rational integrator directly, never via SDK seconds.
pub(crate) fn resolve_range_bounds(
    project: &ProjectIr,
    range: &Value,
    sample_rate: u32,
) -> Result<SecondsRange> {
    let invalid = || {
        EngineError::new(
            "INVALID_TIME_RANGE",
            "range requires ordered nonnegative bounds with matching units",
        )
    };
    let object = range
        .as_object()
        .filter(|r| r.len() == 3 && ["kind", "start", "end"].iter().all(|k| r.contains_key(*k)))
        .ok_or_else(invalid)?;
    let unit = match object["kind"].as_str() {
        Some("time-range") => "seconds",
        Some("beat-range") => "beats",
        Some("bar-range") => "bars",
        _ => return Err(invalid()),
    };
    let bound = |name: &str| -> Result<&Value> {
        let value = object[name]
            .as_object()
            .filter(|v| v.len() == 2 && v.get("unit").and_then(Value::as_str) == Some(unit))
            .ok_or_else(invalid)?;
        value
            .get("value")
            .filter(|v| v.as_f64().is_some_and(|n| n.is_finite() && n >= 0.0))
            .ok_or_else(invalid)
    };
    let (start, end) = (bound("start")?, bound("end")?);
    let resolved = if unit == "seconds" {
        let (start_seconds, end_seconds) = (start.as_f64().unwrap(), end.as_f64().unwrap());
        SecondsRange {
            start_seconds,
            end_seconds,
            start_frame: round_ties_even(start_seconds * f64::from(sample_rate))?,
            end_frame: round_ties_even(end_seconds * f64::from(sample_rate))?,
        }
    } else {
        let tempo = compile_tempo_map(project)?;
        let (mut start, mut end) = (
            beat(start, "INVALID_TIME_RANGE")?,
            beat(end, "INVALID_TIME_RANGE")?,
        );
        let schedule = |e: crate::scheduler::ScheduleError| EngineError::new(e.code, e.message);
        if unit == "bars" {
            let meter = compile_meter_map(project)?;
            start = meter.beat_at_bar(start).map_err(schedule)?;
            end = meter.beat_at_bar(end).map_err(schedule)?;
        }
        SecondsRange {
            start_seconds: tempo.seconds_at(start).map_err(schedule)?,
            end_seconds: tempo.seconds_at(end).map_err(schedule)?,
            start_frame: u64::try_from(tempo.frame_at(start, sample_rate).map_err(schedule)?)
                .map_err(|_| invalid())?,
            end_frame: u64::try_from(tempo.frame_at(end, sample_rate).map_err(schedule)?)
                .map_err(|_| invalid())?,
        }
    };
    if resolved.end_seconds <= resolved.start_seconds || resolved.end_frame <= resolved.start_frame
    {
        return Err(invalid());
    }
    Ok(resolved)
}

pub(crate) fn resolve_range(
    project: &ProjectIr,
    range: &Value,
    duration: f64,
    sample_rate: u32,
) -> Result<SecondsRange> {
    let duration_frames = round_ties_even(duration * f64::from(sample_rate))?;
    if range.as_str() == Some("all") {
        return Ok(SecondsRange {
            start_seconds: 0.0,
            end_seconds: duration,
            start_frame: 0,
            end_frame: duration_frames,
        });
    }
    let resolved = resolve_range_bounds(project, range, sample_rate)?;
    // A musical endpoint can be later than a frame-quantized duration by less
    // than half a sample while naming that very same final frame.
    if resolved.end_frame > duration_frames
        || (range["kind"] == "time-range" && resolved.end_seconds > duration)
    {
        return Err(EngineError::new(
            "INVALID_TIME_RANGE",
            format!(
                "range ends at {} seconds past the project duration {duration} seconds",
                resolved.end_seconds
            ),
        ));
    }
    Ok(resolved)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn musical_ranges_integrate_maps_once_and_walk_bar_segments() {
        let mut project: ProjectIr =
            serde_json::from_str(include_str!("../../tests/fixtures/playable-chord.ir.json"))
                .unwrap();
        project._tempo_map = json!({"points":[
            {"atBeats":0,"bpm":{"unit":"bpm","value":120},"curve":"step"},
            {"atBeats":4,"bpm":{"unit":"bpm","value":60},"curve":"step"},
            {"atBeats":7,"bpm":{"unit":"bpm","value":90},"curve":"step"}
        ]});
        project._meter_map = json!({"points":[
            {"atBeats":0,"numerator":4,"denominator":4},
            {"atBeats":8,"numerator":3,"denominator":4}
        ]});
        for rate in [44_100, 48_000, 96_000] {
            let beats = json!({"kind":"beat-range","start":{"unit":"beats","value":4},"end":{"unit":"beats","value":10}});
            let range = resolve_range_bounds(&project, &beats, rate).unwrap();
            assert_eq!(
                (range.start_frame, range.end_frame),
                (2 * u64::from(rate), 7 * u64::from(rate))
            );
            let bars = json!({"kind":"bar-range","start":{"unit":"bars","value":1},"end":{"unit":"bars","value":3}});
            let range = resolve_range_bounds(&project, &bars, rate).unwrap();
            // Bar 3 begins at beat 11: 2s + 3s + 4*(2/3)s.
            assert_eq!(range.start_frame, 2 * u64::from(rate));
            assert_eq!(range.end_frame, u64::from(rate) * 23 / 3);
        }
        // Each segment contributes half a frame. Rounding them separately
        // would lose both; the single integrated conversion must keep one.
        project._tempo_map = json!({"points":[
            {"atBeats":0,"bpm":{"unit":"bpm","value":120},"curve":"step"},
            {"atBeats":0.5,"bpm":{"unit":"bpm","value":240},"curve":"step"}
        ]});
        let range = resolve_range_bounds(&project, &json!({"kind":"beat-range","start":{"unit":"beats","value":0},"end":{"unit":"beats","value":1.5}}), 2).unwrap();
        assert_eq!(range.end_frame, 1);
    }

    #[test]
    fn native_ranges_refuse_mismatched_units_and_hidden_fields() {
        let project: ProjectIr =
            serde_json::from_str(include_str!("../../tests/fixtures/playable-chord.ir.json"))
                .unwrap();
        for range in [
            json!({"kind":"beat-range","start":{"unit":"seconds","value":0},"end":{"unit":"beats","value":1}}),
            json!({"kind":"time-range","start":{"unit":"seconds","value":0,"hidden":true},"end":{"unit":"seconds","value":1}}),
            json!({"kind":"bar-range","start":{"unit":"bars","value":-1},"end":{"unit":"bars","value":1}}),
            json!({"kind":"beat-range","start":{"unit":"beats","value":1},"end":{"unit":"beats","value":1}}),
        ] {
            assert_eq!(
                resolve_range_bounds(&project, &range, 48_000)
                    .err()
                    .unwrap()
                    .code,
                "INVALID_TIME_RANGE"
            );
        }
    }

    fn options(tail: Value) -> RenderOptions {
        RenderOptions {
            range: json!("all"),
            quality: "preview".into(),
            intent: "preview".into(),
            seed: 0,
            sample_rate: 48_000,
            encoding: "wav-f32".into(),
            tail,
        }
    }

    #[test]
    fn tail_policy_accepts_exact_supported_shapes_and_refuses_lookalikes() {
        for tail in [
            json!("truncate"),
            json!("auto"),
            json!({ "unit": "ms", "value": 0 }),
            json!({ "unit": "ms", "value": 3_600_000 }),
        ] {
            validate_render_options(&options(tail)).unwrap();
        }
        for tail in [
            json!("forever"),
            json!({ "unit": "seconds", "value": 1 }),
            json!({ "unit": "ms", "value": -1 }),
            json!({ "unit": "ms", "value": 1, "hidden": true }),
        ] {
            assert_eq!(
                validate_render_options(&options(tail)).unwrap_err().code,
                "INVALID_RENDER_OPTIONS"
            );
        }
    }

    #[test]
    fn export_intent_requires_final_quality_at_the_native_boundary() {
        let mut request = options(json!("auto"));
        request.intent = "export".into();
        assert_eq!(
            validate_render_options(&request).unwrap_err().code,
            "INVALID_RENDER_OPTIONS"
        );
        request.quality = "final".into();
        validate_render_options(&request).unwrap();
    }
}
