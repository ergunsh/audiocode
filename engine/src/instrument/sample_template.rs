//! The source/rate contract of a sample instrument. Parsing is independent of
//! SDK lowering; project validation separately verifies every asset and frozen
//! source reference and their acyclic dependency closure before preparation.

use crate::audio::sample_region::SampleRegion;
use crate::error::{EngineError, Result};
use crate::ir::types::ControlIr;
use serde::Deserialize;
use serde_json::Value;

const MAX_BANK_SOURCES: usize = 4096;

fn invalid(message: &str) -> EngineError {
    EngineError::new("INVALID_VOICE_TEMPLATE", message)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum SampleSource {
    Buffer(Value),
    Materialization(String),
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RootNote {
    unit: String,
    value: f64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Parameters {
    sources: Vec<SampleSource>,
    addressing: String,
    entry_names: Vec<String>,
    root_note: Option<RootNote>,
    mode: String,
    interpolation: String,
    region: Option<Value>,
    r#loop: Option<Value>,
}

#[derive(Debug, Clone)]
pub(crate) struct SampleTemplate {
    pub(crate) sources: Vec<SampleSource>,
    pub(crate) root_note_hz: Option<f32>,
    pub(crate) gated: bool,
    pub(crate) sinc: bool,
    pub(crate) region: Option<[f64; 2]>,
    pub(crate) loop_range: Option<[f64; 2]>,
    pub(crate) crossfade_ms: f64,
    pub(crate) amp_envelope: Option<Box<ControlIr>>,
}

impl SampleTemplate {
    pub(crate) fn parse(value: &Value) -> Result<Self> {
        let required = [
            "sources",
            "addressing",
            "entryNames",
            "rootNote",
            "mode",
            "interpolation",
        ];
        if value.as_object().is_none_or(|object| {
            required.iter().any(|key| !object.contains_key(*key))
                || object.get("region").is_some_and(Value::is_null)
                || object.get("loop").is_some_and(Value::is_null)
        }) {
            return Err(invalid(
                "sample template requires source/addressing/root/mode/interpolation fields and non-null optional region/loop",
            ));
        }
        let parameters: Parameters = serde_json::from_value(value.clone())
            .map_err(|_| invalid("sample template parameter shape is invalid"))?;
        if parameters.sources.is_empty() || parameters.sources.len() > MAX_BANK_SOURCES {
            return Err(invalid(
                "sample bank must contain between 1 and 4096 sources",
            ));
        }
        match parameters.addressing.as_str() {
            "scalar" if parameters.sources.len() == 1 && parameters.entry_names.is_empty() => {}
            "positional" if parameters.entry_names.is_empty() => {}
            "named"
                if parameters.entry_names.len() == parameters.sources.len()
                    && parameters
                        .entry_names
                        .iter()
                        .all(|name| valid_source_name(name))
                    && parameters
                        .entry_names
                        .windows(2)
                        .all(|names| names[0] < names[1]) => {}
            _ => {
                return Err(invalid(
                    "sample bank addressing and canonical entry names disagree",
                ));
            }
        }
        for source in &parameters.sources {
            match source {
                SampleSource::Buffer(reference) => {
                    let Some(reference) = reference.as_object() else {
                        return Err(invalid("sample buffer reference must be an object"));
                    };
                    if reference.len() != 2
                        || !reference.get("logicalName").is_some_and(Value::is_string)
                        || !reference.get("transforms").is_some_and(Value::is_array)
                    {
                        return Err(invalid("sample buffer requires logicalName and transforms"));
                    }
                }
                SampleSource::Materialization(id) => {
                    let Some(hash) = id.strip_prefix("materialization-") else {
                        return Err(invalid("sample materialization ID is malformed"));
                    };
                    if hash.len() != 24
                        || !hash
                            .bytes()
                            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
                    {
                        return Err(invalid("sample materialization ID is malformed"));
                    }
                }
            }
        }
        let root_note_hz = parameters
            .root_note
            .map(|root| {
                let frequency = root.value as f32;
                if root.unit != "hz"
                    || !root.value.is_finite()
                    || !frequency.is_finite()
                    || frequency <= 0.0
                {
                    return Err(invalid(
                        "sample root note must be positive finite engine-representable Hz",
                    ));
                }
                Ok(frequency)
            })
            .transpose()?;
        let gated = match parameters.mode.as_str() {
            "one-shot" => false,
            "gated" => true,
            _ => return Err(invalid("sample mode must be one-shot or gated")),
        };
        let sinc = match parameters.interpolation.as_str() {
            "sinc" => true,
            "linear" => false,
            _ => return Err(invalid("sample interpolation must be sinc or linear")),
        };
        let region = parameters.region.as_ref().map(parse_range).transpose()?;
        let (loop_range, crossfade_ms) = if let Some(value) = parameters.r#loop {
            if !gated {
                return Err(invalid("sample looping requires gated mode"));
            }
            let object = value
                .as_object()
                .ok_or_else(|| invalid("sample loop must be an object"))?;
            if !object.contains_key("range")
                || object
                    .keys()
                    .any(|key| key != "range" && key != "crossfade")
            {
                return Err(invalid("sample loop requires range and optional crossfade"));
            }
            let range = parse_range(&object["range"])?;
            let fade = object
                .get("crossfade")
                .map(|value| parse_unit(value, "ms"))
                .transpose()?
                .unwrap_or(0.0);
            (Some(range), fade)
        } else {
            (None, 0.0)
        };
        Ok(Self {
            region,
            loop_range,
            crossfade_ms,
            amp_envelope: None,
            sources: parameters.sources,
            root_note_hz,
            gated,
            sinc,
        })
    }

    pub(crate) fn release_seconds(&self) -> f64 {
        if !self.gated {
            return 0.0;
        }
        self.amp_envelope.as_ref().map_or(0.0, |control| {
            crate::value::unit_or_number(&control.parameters["release"])
                .expect("validated ADSR release")
                / 1000.0
        })
    }

    pub(crate) fn resolve_region(
        &self,
        source_frames: usize,
        sample_rate: u32,
    ) -> Result<SampleRegion> {
        let frame = |seconds: f64| -> Result<usize> {
            let value = (seconds * f64::from(sample_rate)).round_ties_even();
            if !value.is_finite() || value >= usize::MAX as f64 {
                return Err(EngineError::new(
                    "RESOURCE_LIMIT",
                    "sample region coordinate exceeds addressable frames",
                ));
            }
            Ok(value as usize)
        };
        let range =
            |range: [f64; 2]| -> Result<[usize; 2]> { Ok([frame(range[0])?, frame(range[1])?]) };
        SampleRegion::new(
            source_frames,
            self.region.map(range).transpose()?,
            self.loop_range.map(range).transpose()?,
            frame(self.crossfade_ms / 1000.0)?,
        )
    }

    pub(crate) fn require_pitch(&self) -> Result<f32> {
        self.root_note_hz.ok_or_else(|| {
            EngineError::new(
                "INVALID_PITCH",
                "pitched sample events require player rootNote",
            )
        })
    }
}

fn parse_unit(value: &Value, unit: &str) -> Result<f64> {
    let object = value
        .as_object()
        .ok_or_else(|| invalid("sample source coordinates require typed units"))?;
    let number = object
        .get("value")
        .and_then(Value::as_f64)
        .filter(|number| number.is_finite() && *number >= 0.0)
        .ok_or_else(|| invalid("sample source coordinates must be finite and nonnegative"))?;
    if object.len() != 2 || object.get("unit").and_then(Value::as_str) != Some(unit) {
        return Err(invalid("sample source coordinate unit is invalid"));
    }
    Ok(number)
}
fn parse_range(value: &Value) -> Result<[f64; 2]> {
    let object = value
        .as_object()
        .ok_or_else(|| invalid("sample source range must be a time range"))?;
    if object.len() != 3 || object.get("kind").and_then(Value::as_str) != Some("time-range") {
        return Err(invalid("sample source range requires kind/start/end"));
    }
    let start = parse_unit(&value["start"], "seconds")?;
    let end = parse_unit(&value["end"], "seconds")?;
    if end <= start {
        return Err(invalid("sample source range must be nonempty"));
    }
    Ok([start, end])
}

fn valid_source_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && name.as_bytes()[0].is_ascii_alphabetic()
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn parameters() -> Value {
        json!({"sources":[{"buffer":{"logicalName":"kit/kick","transforms":[]}}],
            "addressing":"scalar","entryNames":[],"rootNote":null,"mode":"one-shot","interpolation":"sinc"})
    }

    #[test]
    fn source_modes_and_root_note_are_checked_independently() {
        let mut input = parameters();
        assert_eq!(
            SampleTemplate::parse(&input)
                .unwrap()
                .require_pitch()
                .unwrap_err()
                .code,
            "INVALID_PITCH"
        );
        input["rootNote"] = json!({"unit":"hz","value":440});
        assert_eq!(
            SampleTemplate::parse(&input)
                .unwrap()
                .require_pitch()
                .unwrap(),
            440.0
        );
        for bad in [
            json!({"unit":"norm","value":440}),
            json!({"unit":"hz","value":0}),
            json!({"unit":"hz","value":-1}),
            json!({"unit":"hz","value":1e100}),
            json!({"unit":"hz","value":1e-100}),
            json!({"unit":"hz","value":440,"extra":true}),
            json!(440),
        ] {
            input["rootNote"] = bad;
            assert_eq!(
                SampleTemplate::parse(&input).unwrap_err().code,
                "INVALID_VOICE_TEMPLATE"
            );
        }
        for (key, value) in [
            ("mode", json!("loop")),
            ("interpolation", json!("cubic")),
            ("sources", json!([])),
            (
                "sources",
                json!([{"buffer":{},"materialization":"materialization-000000000000000000000000"}]),
            ),
            ("sources", json!([{"materialization":"bad"}])),
            (
                "sources",
                json!([{"buffer":{"logicalName":"kick","transforms":[],"extra":0}}]),
            ),
        ] {
            let mut input = parameters();
            input[key] = value;
            assert_eq!(
                SampleTemplate::parse(&input).unwrap_err().code,
                "INVALID_VOICE_TEMPLATE"
            );
        }
        let mut missing = parameters();
        missing.as_object_mut().unwrap().remove("rootNote");
        assert!(SampleTemplate::parse(&missing).is_err());
    }

    #[test]
    fn region_loop_admission_uses_source_frames_and_rejects_malformed_native_shapes() {
        let range = |start: f64, end: f64| json!({"kind":"time-range", "start":{"unit":"seconds","value":start}, "end":{"unit":"seconds","value":end}});
        let mut input = parameters();
        input["mode"] = json!("gated");
        input["region"] = range(0.05, 0.35);
        input["loop"] = json!({"range": range(0.05, 0.15), "crossfade":{"unit":"ms","value":50}});
        for rate in [44100, 48000, 96000] {
            let template = SampleTemplate::parse(&input).unwrap();
            assert!(template.resolve_region(rate as usize * 2 / 5, rate).is_ok());
            assert!(template.resolve_region(rate as usize / 10, rate).is_err());
        }
        for (key, value) in [
            ("region", Value::Null),
            ("region", range(0.1, 0.1)),
            ("region", range(-0.1, 0.1)),
            ("loop", Value::Null),
            ("loop", json!({"range": range(0., 0.1), "unknown":1})),
            ("loop", json!({"range": range(0., 0.1), "crossfade":null})),
            (
                "loop",
                json!({"range": range(0., 0.1), "crossfade":{"unit":"seconds","value":0.01}}),
            ),
            ("mode", json!("one-shot")),
        ] {
            let mut bad = input.clone();
            bad[key] = value;
            assert!(
                SampleTemplate::parse(&bad).is_err(),
                "accepted malformed {bad}"
            );
        }
        for looping in [
            json!({"range": range(0., 0.4)}),
            json!({"range": range(0., 0.1), "crossfade":{"unit":"ms","value":51}}),
            json!({"range": range(0., 1e-12)}),
        ] {
            let mut bad = input.clone();
            bad["loop"] = looping;
            assert!(
                SampleTemplate::parse(&bad)
                    .unwrap()
                    .resolve_region(19200, 48000)
                    .is_err()
            );
        }
        input["region"] = range(0., 1e100);
        assert_eq!(
            SampleTemplate::parse(&input)
                .unwrap()
                .resolve_region(19200, 48000)
                .unwrap_err()
                .code,
            "RESOURCE_LIMIT"
        );
    }

    #[test]
    fn bank_names_are_canonical_and_exactly_match_sources() {
        let mut input = parameters();
        input["sources"]
            .as_array_mut()
            .unwrap()
            .push(json!({"materialization":"materialization-0123456789abcdef01234567"}));
        assert!(SampleTemplate::parse(&input).is_err());
        input["addressing"] = json!("positional");
        assert!(SampleTemplate::parse(&input).is_ok());
        input["addressing"] = json!("named");
        for names in [
            json!([]),
            json!(["kick"]),
            json!(["snare", "kick"]),
            json!(["kick", "kick"]),
            json!(["kick", " space"]),
        ] {
            input["entryNames"] = names;
            assert!(SampleTemplate::parse(&input).is_err());
        }
        input["entryNames"] = json!(["kick", "snare"]);
        let parsed = SampleTemplate::parse(&input).unwrap();
        assert_eq!(parsed.sources.len(), 2);
        assert!(!parsed.gated && parsed.sinc);
    }
}
