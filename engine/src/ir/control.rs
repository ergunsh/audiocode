//! Independent validation for schema-2.0 canonical control trees.

use super::canonical::{canonical_json, sha256_prefixed};
use super::types::ControlIr;
use crate::error::{EngineError, Result};
use crate::value::unit_or_number;
use serde_json::{Map, Value};

const UNITS: &[&str] = &[
    "hz", "norm", "bipolar", "db-gain", "ms", "octaves", "ratio", "q", "dbfs", "scalar", "beats",
    "bars",
];

/// The control types whose value cannot change during one voice: literals,
/// reads of what the note fixes at NoteOn, and arithmetic over those. `adsr`,
/// `exp`, `curve`, `lfo`, and `rel-gate` are absent because each moves while
/// the voice sounds.
const VOICE_CONSTANT: &[&str] = &[
    "constant",
    "rel-parameter",
    "rel-note",
    "rel-velocity",
    "random-unipolar",
    "random-bipolar",
    "transpose",
    "plus",
    "minus",
    "times",
    "clamp",
    "map",
];

/// Refuses a control whose value moves during a voice, for the template slots
/// that resolve exactly once at NoteOn. The offending type is named, because
/// the failure this prevents -- a modulation whose motion is silently
/// discarded -- is invisible in the rendered audio.
pub(crate) fn assert_voice_constant(control: &ControlIr, what: &str) -> Result<()> {
    if !VOICE_CONSTANT.contains(&control.kind.as_str()) {
        return Err(EngineError::new(
            "UNSUPPORTED_ARCHITECTURE_OPTION",
            format!(
                "{what} is resolved once at NoteOn, so it must be voice-constant; {} changes while the voice sounds",
                control.kind
            ),
        ));
    }
    for input in &control.inputs {
        assert_voice_constant(input, what)?;
    }
    Ok(())
}

pub(crate) fn parse_modulated(value: &Value, unit: &str, in_voice: bool) -> Result<ControlIr> {
    let object = value.as_object().ok_or_else(|| {
        EngineError::new("INVALID_CONTROL", "modulated parameter must be an object")
    })?;
    if object.len() != 2 || object.get("kind").and_then(Value::as_str) != Some("control-v1") {
        return Err(EngineError::new(
            "INVALID_CONTROL",
            "modulated parameter must use control-v1",
        ));
    }
    let control: ControlIr = serde_json::from_value(
        object
            .get("control")
            .cloned()
            .ok_or_else(|| EngineError::new("INVALID_CONTROL", "control-v1 payload is missing"))?,
    )
    .map_err(|error| EngineError::new("INVALID_CONTROL", format!("malformed control: {error}")))?;
    validate_control(&control, in_voice)?;
    if control.unit != unit {
        return Err(EngineError::new(
            "UNIT_MISMATCH",
            format!("parameter requires {unit}, control yields {}", control.unit),
        ));
    }
    Ok(control)
}

pub(crate) fn is_modulated(value: &Value) -> bool {
    value.get("kind").and_then(Value::as_str) == Some("control-v1")
}

pub(crate) fn validate_control(control: &ControlIr, in_voice: bool) -> Result<()> {
    if !matches!(control.scope.as_str(), "project" | "voice") {
        return Err(EngineError::new(
            "INVALID_CONTROL_SCOPE",
            "control scope must be project or voice",
        ));
    }
    if control.scope == "voice" && !in_voice {
        let code = if matches!(
            control.kind.as_str(),
            "rel-note" | "rel-velocity" | "rel-gate" | "rel-parameter"
        ) {
            "UNBOUND_RELATIVE_CONTROL"
        } else {
            "UNBOUND_VOICE_CONTROL"
        };
        return Err(EngineError::new(
            code,
            "voice-scoped control used outside an instrument voice graph",
        ));
    }
    if !UNITS.contains(&control.unit.as_str()) {
        return Err(EngineError::new(
            "INVALID_CONTROL",
            format!("unsupported control unit: {}", control.unit),
        ));
    }
    validate_shape(control)?;
    let mut input_hashes = Vec::with_capacity(control.inputs.len());
    for input in &control.inputs {
        if input.scope != control.scope {
            return Err(EngineError::new(
                "INVALID_CONTROL_SCOPE",
                "a control tree must have one resolved scope",
            ));
        }
        validate_control(input, in_voice)?;
        input_hashes.push(input.structural_hash.clone());
    }
    let semantic = semantic_value(
        &control.kind,
        &control.unit,
        &control.scope,
        control.parameters.clone(),
        input_hashes,
    );
    let computed = sha256_prefixed(canonical_json(&semantic)?.as_bytes());
    if computed != control.structural_hash {
        return Err(EngineError::new(
            "INVALID_IR",
            "control structural hash mismatch",
        ));
    }
    Ok(())
}

/// The exact object the SDK hashes in `packages/sdk/src/controls.ts`. Both the
/// validator and the test builder go through here so a structural hash can
/// never drift between what is checked and what is constructed.
fn semantic_value(
    kind: &str,
    unit: &str,
    scope: &str,
    parameters: Value,
    input_hashes: Vec<String>,
) -> Value {
    let mut semantic = Map::new();
    semantic.insert("type".into(), Value::String(kind.to_owned()));
    semantic.insert("unit".into(), Value::String(unit.to_owned()));
    semantic.insert("scope".into(), Value::String(scope.to_owned()));
    semantic.insert("parameters".into(), parameters);
    semantic.insert(
        "inputHashes".into(),
        Value::Array(input_hashes.into_iter().map(Value::String).collect()),
    );
    Value::Object(semantic)
}

/// Builds a canonical control payload with a correct structural hash, so unit
/// tests exercise the same acceptance path a compiled project takes.
#[cfg(test)]
pub(crate) fn control_json(
    kind: &str,
    unit: &str,
    scope: &str,
    parameters: Value,
    inputs: Vec<Value>,
) -> Value {
    let input_hashes = inputs
        .iter()
        .map(|input| {
            input["structuralHash"]
                .as_str()
                .unwrap_or_default()
                .to_owned()
        })
        .collect();
    let semantic = semantic_value(kind, unit, scope, parameters.clone(), input_hashes);
    let hash = sha256_prefixed(canonical_json(&semantic).unwrap().as_bytes());
    serde_json::json!({
        "type": kind,
        "unit": unit,
        "scope": scope,
        "parameters": parameters,
        "inputs": inputs,
        "structuralHash": hash,
    })
}

fn object<'a>(
    control: &'a ControlIr,
    allowed: &[&str],
    inputs: usize,
) -> Result<&'a Map<String, Value>> {
    if control.inputs.len() != inputs {
        return Err(EngineError::new(
            "INVALID_CONTROL",
            format!("{} requires {inputs} input(s)", control.kind),
        ));
    }
    let parameters = control.parameters.as_object().ok_or_else(|| {
        EngineError::new("INVALID_CONTROL", "control parameters must be an object")
    })?;
    if let Some(key) = parameters
        .keys()
        .find(|key| !allowed.contains(&key.as_str()))
    {
        return Err(EngineError::new(
            "UNKNOWN_PARAM",
            format!("unknown control parameter: {key}"),
        ));
    }
    Ok(parameters)
}

fn number(value: Option<&Value>, name: &str) -> Result<f64> {
    value
        .and_then(unit_or_number)
        .filter(|value| value.is_finite())
        .ok_or_else(|| EngineError::new("INVALID_CONTROL", format!("{name} must be finite")))
}

/// Reads a value that must be in `expected`. A `scalar` value is a bare number
/// rather than a `{unit, value}` pair -- that is how the SDK writes one, and a
/// `map` or `clamp` over a scalar control carries its endpoints that way -- so
/// scalar is matched on the shape of the value instead of on a unit tag.
fn unit(value: Option<&Value>, expected: &str, name: &str) -> Result<f64> {
    let value =
        value.ok_or_else(|| EngineError::new("INVALID_CONTROL", format!("{name} is missing")))?;
    let tagged = value.get("unit").and_then(Value::as_str);
    let matches = if expected == "scalar" {
        tagged.is_none() && value.is_number()
    } else {
        tagged == Some(expected)
    };
    if !matches {
        return Err(EngineError::new(
            "UNIT_MISMATCH",
            format!("{name} must use {expected}"),
        ));
    }
    number(Some(value), name)
}

fn validate_shape(control: &ControlIr) -> Result<()> {
    match control.kind.as_str() {
        "constant" => {
            let p = object(control, &["value"], 0)?;
            unit(p.get("value"), &control.unit, "constant value")?;
        }
        "pattern-curve" => {
            let p = object(control, &["points", "interpolation", "rateHz", "clock"], 0)?;
            if control.scope != "project"
                || !matches!(
                    control.unit.as_str(),
                    "scalar" | "db-gain" | "bipolar" | "norm"
                )
            {
                return Err(EngineError::new(
                    "INVALID_CONTROL",
                    "pattern curves require project scope and a supported scalar unit",
                ));
            }
            if !matches!(
                p.get("interpolation").and_then(Value::as_str),
                Some("step" | "linear")
            ) {
                return Err(EngineError::new(
                    "INVALID_CONTROL",
                    "pattern interpolation must be step or linear",
                ));
            }
            match p.get("rateHz") {
                Some(Value::Null) => {}
                Some(value)
                    if value
                        .as_f64()
                        .is_some_and(|v| v.is_finite() && v > 0.0 && v <= 96_000.0) => {}
                _ => {
                    return Err(EngineError::new(
                        "INVALID_CONTROL",
                        "invalid pattern control rate",
                    ));
                }
            }
            let points = p
                .get("points")
                .and_then(Value::as_array)
                .filter(|v| !v.is_empty() && v.len() <= 100_000)
                .ok_or_else(|| {
                    EngineError::new(
                        "INVALID_CONTROL",
                        "pattern points must contain 1 to 100000 onsets",
                    )
                })?;
            let mut previous = -1.0;
            let mut previous_beat = None;
            for point in points {
                if !point.as_object().is_some_and(|v| {
                    v.len() == 2 && v.contains_key("at") && v.contains_key("value")
                }) {
                    return Err(EngineError::new(
                        "INVALID_CONTROL",
                        "invalid pattern point shape",
                    ));
                }
                for field in if control.clock.is_some() && control.unit == "scalar" {
                    &[][..]
                } else if control.clock.is_some() {
                    &["value"][..]
                } else if control.unit == "scalar" {
                    &["at"][..]
                } else {
                    &["at", "value"][..]
                } {
                    if !point
                        .get(*field)
                        .and_then(Value::as_object)
                        .is_some_and(|value| {
                            value.len() == 2
                                && value.contains_key("unit")
                                && value.contains_key("value")
                        })
                    {
                        return Err(EngineError::new(
                            "INVALID_CONTROL",
                            "pattern unit values require exactly unit and value",
                        ));
                    }
                }
                if control.clock.is_some() {
                    let beat = super::clock::musical_point(&point["at"])?;
                    if previous_beat.is_some_and(|previous| beat <= previous) {
                        return Err(EngineError::new(
                            "INVALID_CONTROL",
                            "musical pattern points must increase",
                        ));
                    }
                    previous_beat = Some(beat);
                } else {
                    let at = unit(point.get("at"), "ms", "pattern onset")?;
                    if at < 0.0 || at <= previous {
                        return Err(EngineError::new(
                            "INVALID_CONTROL",
                            "pattern onsets must be nonnegative and strictly increasing",
                        ));
                    }
                    previous = at;
                }
                let value = if control.unit == "scalar" {
                    point
                        .get("value")
                        .and_then(Value::as_f64)
                        .filter(|v| v.is_finite())
                        .ok_or_else(|| {
                            EngineError::new(
                                "INVALID_CONTROL",
                                "scalar pattern value must be a finite number",
                            )
                        })?
                } else {
                    unit(point.get("value"), &control.unit, "pattern value")?
                };
                if (control.unit == "norm" && !(0.0..=1.0).contains(&value))
                    || (control.unit == "bipolar" && !(-1.0..=1.0).contains(&value))
                {
                    return Err(EngineError::new(
                        "INVALID_CONTROL",
                        "pattern value is outside its unit domain",
                    ));
                }
            }
        }
        "curve" => {
            let p = object(control, &["points", "interpolation"], 0)?;
            let interpolation =
                p.get("interpolation")
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        EngineError::new("INVALID_CONTROL", "curve interpolation is missing")
                    })?;
            if !matches!(interpolation, "linear" | "exponential" | "step") {
                return Err(EngineError::new(
                    "INVALID_CONTROL",
                    "unsupported curve interpolation",
                ));
            }
            let points = p
                .get("points")
                .and_then(Value::as_array)
                .filter(|v| !v.is_empty())
                .ok_or_else(|| {
                    EngineError::new("INVALID_CONTROL", "curve points must be non-empty")
                })?;
            let mut previous = -1.0;
            for point in points {
                let at = unit(point.get("at"), "ms", "curve point time")?;
                if at < 0.0 || at < previous {
                    return Err(EngineError::new(
                        "INVALID_CONTROL",
                        "curve point times must be non-negative and ordered",
                    ));
                }
                let value = point.get("value").ok_or_else(|| {
                    EngineError::new("INVALID_CONTROL", "curve point value is missing")
                })?;
                if value.get("unit").and_then(Value::as_str) != Some(control.unit.as_str()) {
                    return Err(EngineError::new(
                        "UNIT_MISMATCH",
                        "curve point unit differs from control unit",
                    ));
                }
                number(Some(value), "curve point value")?;
                previous = at;
            }
        }
        "exp" => {
            let p = object(control, &["from", "to", "time"], 0)?;
            if control.scope != "voice" || control.unit != "norm" {
                return Err(EngineError::new(
                    "INVALID_CONTROL_SCOPE",
                    "exp must be a voice-scoped norm control",
                ));
            }
            for name in ["from", "to"] {
                let value = unit(p.get(name), "norm", name)?;
                if !(0.0..=1.0).contains(&value) {
                    return Err(EngineError::new(
                        "INVALID_CONTROL",
                        "exp endpoints must be within 0..=1",
                    ));
                }
            }
            if unit(p.get("time"), "ms", "time")? < 0.0 {
                return Err(EngineError::new(
                    "INVALID_CONTROL",
                    "exp time must be non-negative",
                ));
            }
        }
        "adsr" => {
            let p = object(
                control,
                &["attack", "decay", "sustain", "release", "curve"],
                0,
            )?;
            if control.scope != "voice" || control.unit != "norm" {
                return Err(EngineError::new(
                    "INVALID_CONTROL_SCOPE",
                    "adsr must be a voice-scoped norm control",
                ));
            }
            for name in ["attack", "decay", "release"] {
                if unit(p.get(name), "ms", name)? < 0.0 {
                    return Err(EngineError::new(
                        "INVALID_CONTROL",
                        "adsr times must be non-negative",
                    ));
                }
            }
            let sustain = unit(p.get("sustain"), "norm", "sustain")?;
            if !(0.0..=1.0).contains(&sustain) {
                return Err(EngineError::new(
                    "INVALID_CONTROL",
                    "adsr sustain must be within 0..=1",
                ));
            }
            if !matches!(
                p.get("curve").and_then(Value::as_str),
                Some("linear" | "exponential")
            ) {
                return Err(EngineError::new(
                    "INVALID_CONTROL",
                    "unsupported adsr curve",
                ));
            }
        }
        "rel-note" => {
            object(control, &[], 0)?;
            if control.scope != "voice" || control.unit != "hz" {
                return Err(EngineError::new(
                    "INVALID_CONTROL_SCOPE",
                    "rel-note must be voice-scoped hz",
                ));
            }
        }
        "rel-parameter" => {
            let p = object(control, &["name", "default"], 0)?;
            if control.scope != "voice" {
                return Err(EngineError::new(
                    "INVALID_CONTROL_SCOPE",
                    "rel-parameter must be voice-scoped",
                ));
            }
            let name = p
                .get("name")
                .and_then(Value::as_str)
                .ok_or_else(|| EngineError::new("INVALID_CONTROL", "parameter name is missing"))?;
            super::validate::validate_id(name)?;
            // The declared default rides along so a voice with no binding for
            // this parameter resolves without a second lookup. It is checked
            // against the instrument's own declaration where the graph is
            // validated, so the two can never drift apart unnoticed.
            unit(p.get("default"), &control.unit, "parameter default")?;
        }
        "rel-velocity" | "rel-gate" => {
            object(control, &[], 0)?;
            if control.scope != "voice" || control.unit != "norm" {
                return Err(EngineError::new(
                    "INVALID_CONTROL_SCOPE",
                    "relative control must be voice-scoped norm",
                ));
            }
        }
        "transpose" => {
            // A fixed interval rides in `offset`; a modulated one is a second
            // input in octaves, so an instrument can expose its octave as a
            // parameter without a second way to spell an interval.
            if control.unit != "hz" || control.inputs.first().map(|i| i.unit.as_str()) != Some("hz")
            {
                return Err(EngineError::new("UNIT_MISMATCH", "transpose requires hz"));
            }
            if control.inputs.len() == 2 {
                object(control, &[], 2)?;
                if control.inputs[1].unit != "octaves" {
                    return Err(EngineError::new(
                        "UNIT_MISMATCH",
                        "a modulated transpose offset must yield octaves",
                    ));
                }
            } else {
                let p = object(control, &["offset"], 1)?;
                let offset = p.get("offset").ok_or_else(|| {
                    EngineError::new("INVALID_CONTROL", "transpose offset missing")
                })?;
                if !matches!(
                    offset.get("unit").and_then(Value::as_str),
                    Some("octaves" | "semitones" | "cents")
                ) {
                    return Err(EngineError::new(
                        "UNIT_MISMATCH",
                        "transpose offset unit is invalid",
                    ));
                }
                number(Some(offset), "transpose offset")?;
            }
        }
        "plus" | "minus" => {
            object(control, &[], 2)?;
            if control
                .inputs
                .iter()
                .any(|input| input.unit != control.unit)
            {
                return Err(EngineError::new(
                    "UNIT_MISMATCH",
                    "arithmetic controls must share one unit",
                ));
            }
        }
        "times" => {
            let p = object(control, &["value"], 1)?;
            number(p.get("value"), "times value")?;
            if control.inputs[0].unit != control.unit {
                return Err(EngineError::new(
                    "UNIT_MISMATCH",
                    "times must preserve its input unit",
                ));
            }
        }
        "clamp" => {
            let p = object(control, &["lo", "hi"], 1)?;
            let lo = unit(p.get("lo"), &control.unit, "lo")?;
            let hi = unit(p.get("hi"), &control.unit, "hi")?;
            if lo > hi {
                return Err(EngineError::new("INVALID_CONTROL", "clamp lo exceeds hi"));
            }
        }
        "map" => {
            let p = object(control, &["input", "output", "curve"], 1)?;
            for (name, expected) in [
                ("input", control.inputs[0].unit.as_str()),
                ("output", control.unit.as_str()),
            ] {
                let pair = p
                    .get(name)
                    .and_then(Value::as_array)
                    .filter(|v| v.len() == 2)
                    .ok_or_else(|| {
                        EngineError::new(
                            "INVALID_CONTROL",
                            format!("map {name} must have two values"),
                        )
                    })?;
                for value in pair {
                    unit(Some(value), expected, name)?;
                }
            }
            if !matches!(
                p.get("curve").and_then(Value::as_str),
                Some("linear" | "exponential")
            ) {
                return Err(EngineError::new("INVALID_CONTROL", "unsupported map curve"));
            }
        }
        "random-unipolar" | "random-bipolar" | "sample-hold" | "random-walk" => {
            let moving = matches!(control.kind.as_str(), "sample-hold" | "random-walk");
            let allowed = if control.kind == "random-walk" {
                &[
                    "algorithm",
                    "seed",
                    "randomStreamId",
                    "rate",
                    "interpolation",
                    "step",
                    "clock",
                ][..]
            } else if moving {
                &[
                    "algorithm",
                    "seed",
                    "randomStreamId",
                    "rate",
                    "interpolation",
                    "clock",
                ][..]
            } else {
                &["algorithm", "seed", "randomStreamId"][..]
            };
            let p = object(control, allowed, 0)?;
            let expected = if control.kind == "random-unipolar" {
                "norm"
            } else {
                "bipolar"
            };
            if control.unit != expected {
                return Err(EngineError::new(
                    "UNIT_MISMATCH",
                    "stochastic control output unit differs",
                ));
            }
            if p.get("algorithm").and_then(Value::as_str) != Some("stochastic-control-v1") {
                return Err(EngineError::new(
                    "INVALID_CONTROL",
                    "unsupported stochastic algorithm",
                ));
            }
            match p.get("seed") {
                Some(Value::Null) => {}
                Some(v)
                    if v.as_i64()
                        .is_some_and(|s| s.unsigned_abs() <= 9_007_199_254_740_991) => {}
                _ => {
                    return Err(EngineError::new(
                        "INVALID_CONTROL",
                        "stochastic seed must be null or a safe integer",
                    ));
                }
            }
            super::validate::validate_id(
                p.get("randomStreamId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| {
                        EngineError::new("INVALID_CONTROL", "stochastic stream ID is missing")
                    })?,
            )?;
            if moving {
                let rate = p
                    .get("rate")
                    .and_then(Value::as_object)
                    .filter(|v| v.len() == 2 && v.contains_key("unit") && v.contains_key("value"))
                    .ok_or_else(|| {
                        EngineError::new("INVALID_CONTROL", "stochastic rate requires a unit value")
                    })?;
                let name = rate.get("unit").and_then(Value::as_str).unwrap_or("");
                if !matches!(name, "hz" | "beats" | "bars")
                    || unit(p.get("rate"), name, "stochastic rate")? <= 0.0
                {
                    return Err(EngineError::new(
                        "INVALID_CONTROL",
                        "stochastic rate must be positive Hz, Beats or Bars",
                    ));
                }
                if (name == "hz") == control.clock.is_some() {
                    return Err(EngineError::new(
                        "INVALID_CONTROL",
                        "musical stochastic periods require a clock; Hz must omit it",
                    ));
                }
                if !matches!(
                    p.get("interpolation").and_then(Value::as_str),
                    Some("step" | "linear" | "smooth")
                ) {
                    return Err(EngineError::new(
                        "INVALID_CONTROL",
                        "stochastic interpolation must be step, linear or smooth",
                    ));
                }
            }
            if control.kind == "random-walk" {
                let step = p
                    .get("step")
                    .and_then(Value::as_object)
                    .filter(|v| v.len() == 2 && v.contains_key("unit") && v.contains_key("value"))
                    .ok_or_else(|| {
                        EngineError::new("INVALID_CONTROL", "walk step requires a Norm")
                    })?;
                let _ = step;
                if !(0.0..=1.0).contains(&unit(p.get("step"), "norm", "walk step")?) {
                    return Err(EngineError::new(
                        "INVALID_CONTROL",
                        "walk step must be within 0..=1",
                    ));
                }
            }
        }
        "lfo-rate" => {
            let p = object(
                control,
                &["shape", "rateUnit", "algorithm", "width", "clock"],
                1,
            )?;
            if control.unit != "bipolar"
                || !matches!(control.inputs[0].unit.as_str(), "hz" | "beats" | "bars")
            {
                return Err(EngineError::new(
                    "UNIT_MISMATCH",
                    "variable LFO requires a typed rate and yields bipolar",
                ));
            }
            if p.get("algorithm").and_then(Value::as_str) != Some("phase-integral-v1")
                || p.get("rateUnit").and_then(Value::as_str)
                    != Some(control.inputs[0].unit.as_str())
                || !matches!(
                    p.get("shape").and_then(Value::as_str),
                    Some("sine" | "triangle" | "saw" | "square")
                )
            {
                return Err(EngineError::new(
                    "INVALID_CONTROL",
                    "invalid variable LFO algorithm, rate unit or shape",
                ));
            }
            if (control.inputs[0].unit == "hz") == control.clock.is_some() {
                return Err(EngineError::new(
                    "INVALID_CONTROL",
                    "variable musical LFO period requires its project clock",
                ));
            }
            super::control_bounds::control(&control.inputs[0])?.within(0.0, f64::MAX, true)?;
            if let Some(width) = p.get("width")
                && (p.get("shape").and_then(Value::as_str) != Some("square")
                    || !(0.0..=1.0).contains(&unit(Some(width), "norm", "lfo width")?))
            {
                return Err(EngineError::new(
                    "INVALID_CONTROL",
                    "LFO width requires a square and Norm in 0..=1",
                ));
            }
        }
        "lfo" => {
            let p = object(control, &["shape", "rate", "width", "clock"], 0)?;
            if control.unit != "bipolar" {
                return Err(EngineError::new("UNIT_MISMATCH", "lfo must yield bipolar"));
            }
            if !matches!(
                p.get("shape").and_then(Value::as_str),
                Some("sine" | "triangle" | "saw" | "square")
            ) {
                return Err(EngineError::new("INVALID_CONTROL", "unsupported lfo shape"));
            }
            let rate_unit = p
                .get("rate")
                .and_then(|v| v.get("unit"))
                .and_then(Value::as_str)
                .unwrap_or("");
            if !matches!(rate_unit, "hz" | "beats" | "bars") {
                return Err(EngineError::new(
                    "UNIT_MISMATCH",
                    "lfo rate requires Hz, Beats or Bars",
                ));
            }
            if (rate_unit == "hz") == control.clock.is_some() {
                return Err(EngineError::new(
                    "INVALID_CONTROL",
                    "musical LFO periods require a bound clock; Hz rates must omit it",
                ));
            }
            if unit(p.get("rate"), rate_unit, "lfo rate")? <= 0.0 {
                return Err(EngineError::new(
                    "INVALID_CONTROL",
                    "lfo rate must be positive",
                ));
            }
            if let Some(width) = p.get("width") {
                let value = unit(Some(width), "norm", "lfo width")?;
                if !(0.0..=1.0).contains(&value) {
                    return Err(EngineError::new(
                        "INVALID_CONTROL",
                        "lfo width must be within 0..=1",
                    ));
                }
            }
        }
        other => {
            return Err(EngineError::new(
                "INVALID_CONTROL",
                format!("unsupported control type: {other}"),
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn parse(control: &Value) -> ControlIr {
        serde_json::from_value(control.clone()).unwrap()
    }

    fn constant(unit: &str, scope: &str, value: f64) -> Value {
        control_json(
            "constant",
            unit,
            scope,
            json!({ "value": { "unit": unit, "value": value } }),
            vec![],
        )
    }

    fn rejects(control: &Value, in_voice: bool, code: &str) {
        let error = validate_control(&parse(control), in_voice).unwrap_err();
        assert_eq!(error.code, code, "{}: {}", control["type"], error.message);
    }

    #[test]
    fn pattern_curves_enforce_order_units_rate_and_project_scope_independently() {
        let valid = json!({"points":[
            {"at":{"unit":"ms","value":0},"value":{"unit":"norm","value":0.2}},
            {"at":{"unit":"ms","value":500},"value":{"unit":"norm","value":0.8}}],
            "interpolation":"linear","rateHz":null});
        let make = |parameters: Value, scope: &str| {
            control_json("pattern-curve", "norm", scope, parameters, vec![])
        };
        validate_control(&parse(&make(valid.clone(), "project")), false).unwrap();
        for parameters in [
            {
                let mut p = valid.clone();
                p["points"][1]["at"]["value"] = json!(0);
                p
            },
            {
                let mut p = valid.clone();
                p["points"][0]["value"]["value"] = json!(1.1);
                p
            },
            {
                let mut p = valid.clone();
                p["rateHz"] = json!(0);
                p
            },
            {
                let mut p = valid.clone();
                p["rateHz"] = json!(96001);
                p
            },
            {
                let mut p = valid.clone();
                p["interpolation"] = json!("exponential");
                p
            },
            {
                let mut p = valid.clone();
                p["points"] = json!([]);
                p
            },
            {
                let mut p = valid.clone();
                p.as_object_mut().unwrap().remove("rateHz");
                p
            },
            {
                let mut p = valid.clone();
                p["points"][0]["unknown"] = json!(1);
                p
            },
        ] {
            rejects(&make(parameters, "project"), false, "INVALID_CONTROL");
        }
        rejects(&make(valid.clone(), "voice"), true, "INVALID_CONTROL");
        let mut mismatched = valid;
        mismatched["points"][0]["value"]["unit"] = json!("bipolar");
        rejects(&make(mismatched, "project"), false, "UNIT_MISMATCH");
    }

    #[test]
    fn a_well_formed_tree_validates_and_recomputes_every_structural_hash() {
        let tree = control_json(
            "clamp",
            "hz",
            "project",
            json!({ "lo": { "unit": "hz", "value": 0.0 }, "hi": { "unit": "hz", "value": 900.0 } }),
            vec![control_json(
                "transpose",
                "hz",
                "project",
                json!({ "offset": { "unit": "semitones", "value": 7.0 } }),
                vec![constant("hz", "project", 440.0)],
            )],
        );
        validate_control(&parse(&tree), false).unwrap();
    }

    #[test]
    fn a_tampered_structural_hash_is_refused_at_any_depth() {
        // The engine trusts no hash the compiler sends: editing a nested
        // parameter without rehashing must not survive validation.
        let mut tree = control_json(
            "times",
            "hz",
            "project",
            json!({ "value": 2.0 }),
            vec![constant("hz", "project", 440.0)],
        );
        tree["inputs"][0]["parameters"]["value"]["value"] = json!(441.0);
        rejects(&tree, false, "INVALID_IR");

        let mut root = constant("hz", "project", 440.0);
        root["structuralHash"] =
            json!("sha256:0000000000000000000000000000000000000000000000000000000000000000");
        rejects(&root, false, "INVALID_IR");
    }

    #[test]
    fn voice_controls_are_refused_outside_a_voice_graph_with_a_specific_code() {
        // A relative control names a note value the author must bind; any
        // other voice-scoped control is an unbound-scope mistake instead.
        rejects(
            &control_json("rel-note", "hz", "voice", json!({}), vec![]),
            false,
            "UNBOUND_RELATIVE_CONTROL",
        );
        rejects(
            &control_json("rel-velocity", "norm", "voice", json!({}), vec![]),
            false,
            "UNBOUND_RELATIVE_CONTROL",
        );
        rejects(
            &control_json(
                "lfo",
                "bipolar",
                "voice",
                json!({ "shape": "sine", "rate": { "unit": "hz", "value": 2.0 } }),
                vec![],
            ),
            false,
            "UNBOUND_VOICE_CONTROL",
        );
        // Both are legal inside an instrument voice graph.
        validate_control(
            &parse(&control_json("rel-note", "hz", "voice", json!({}), vec![])),
            true,
        )
        .unwrap();
    }

    #[test]
    fn one_tree_cannot_mix_project_and_voice_scopes() {
        let mixed = control_json(
            "plus",
            "norm",
            "voice",
            json!({}),
            vec![
                constant("norm", "voice", 0.5),
                constant("norm", "project", 0.5),
            ],
        );
        rejects(&mixed, true, "INVALID_CONTROL_SCOPE");
        rejects(
            &constant("norm", "context", 0.5),
            true,
            "INVALID_CONTROL_SCOPE",
        );
    }

    #[test]
    fn unknown_types_units_and_parameters_are_named_in_the_refusal() {
        rejects(
            &constant("parsecs", "project", 1.0),
            false,
            "INVALID_CONTROL",
        );
        rejects(
            &control_json("teleport", "hz", "project", json!({}), vec![]),
            false,
            "INVALID_CONTROL",
        );
        rejects(
            &control_json(
                "constant",
                "hz",
                "project",
                json!({ "value": { "unit": "hz", "value": 1.0 }, "smoothing": 4 }),
                vec![],
            ),
            false,
            "UNKNOWN_PARAM",
        );
    }

    #[test]
    fn each_control_shape_enforces_its_own_range_and_arity_rules() {
        let adsr = |sustain: f64| {
            control_json(
                "adsr",
                "norm",
                "voice",
                json!({
                    "attack": { "unit": "ms", "value": 1.0 },
                    "decay": { "unit": "ms", "value": 1.0 },
                    "sustain": { "unit": "norm", "value": sustain },
                    "release": { "unit": "ms", "value": 1.0 },
                    "curve": "linear",
                }),
                vec![],
            )
        };
        validate_control(&parse(&adsr(1.0)), true).unwrap();
        rejects(&adsr(4.0), true, "INVALID_CONTROL");

        rejects(
            &control_json(
                "clamp",
                "hz",
                "project",
                json!({ "lo": { "unit": "hz", "value": 900.0 }, "hi": { "unit": "hz", "value": 100.0 } }),
                vec![constant("hz", "project", 440.0)],
            ),
            false,
            "INVALID_CONTROL",
        );
        rejects(
            &control_json(
                "lfo",
                "bipolar",
                "project",
                json!({ "shape": "sine", "rate": { "unit": "hz", "value": 0.0 } }),
                vec![],
            ),
            false,
            "INVALID_CONTROL",
        );
        // `times` takes exactly one input, so a missing one is an arity error.
        rejects(
            &control_json("times", "hz", "project", json!({ "value": 2.0 }), vec![]),
            false,
            "INVALID_CONTROL",
        );
        rejects(
            &control_json(
                "curve",
                "norm",
                "project",
                json!({
                    "points": [
                        { "at": { "unit": "ms", "value": 10.0 }, "value": { "unit": "norm", "value": 0.0 } },
                        { "at": { "unit": "ms", "value": 1.0 }, "value": { "unit": "norm", "value": 1.0 } },
                    ],
                    "interpolation": "linear",
                }),
                vec![],
            ),
            false,
            "INVALID_CONTROL",
        );
    }

    #[test]
    fn a_parameter_read_names_a_declared_parameter_and_carries_its_default() {
        let read = |unit: &str, scope: &str, parameters: Value| {
            control_json("rel-parameter", unit, scope, parameters, vec![])
        };
        let cutoff = json!({ "name": "cutoff", "default": { "unit": "hz", "value": 500.0 } });
        validate_control(&parse(&read("hz", "voice", cutoff.clone())), true).unwrap();

        // A parameter is a property of a voice, so it is unreadable outside one.
        rejects(
            &read("hz", "voice", cutoff.clone()),
            false,
            "UNBOUND_RELATIVE_CONTROL",
        );
        rejects(
            &read("hz", "project", cutoff.clone()),
            false,
            "INVALID_CONTROL_SCOPE",
        );
        // The default has to be readable in the unit the control yields.
        rejects(
            &read(
                "hz",
                "voice",
                json!({ "name": "cutoff", "default": { "unit": "norm", "value": 0.5 } }),
            ),
            true,
            "UNIT_MISMATCH",
        );
        rejects(
            &read("hz", "voice", json!({ "name": "cutoff" })),
            true,
            "INVALID_CONTROL",
        );
        rejects(
            &read(
                "hz",
                "voice",
                json!({ "name": "9lives", "default": { "unit": "hz", "value": 1.0 } }),
            ),
            true,
            "INVALID_ID",
        );
        rejects(
            &read(
                "hz",
                "voice",
                json!({ "name": "cutoff", "default": { "unit": "hz", "value": 1.0 }, "smoothing": 2 }),
            ),
            true,
            "UNKNOWN_PARAM",
        );
        // A scalar value is a bare number rather than a unit pair, in the
        // control's own parameters and in anything that maps over it.
        let ratio = read(
            "scalar",
            "voice",
            json!({ "name": "ratio", "default": 2.0 }),
        );
        validate_control(&parse(&ratio), true).unwrap();
        rejects(
            &read(
                "scalar",
                "voice",
                json!({ "name": "ratio", "default": { "unit": "hz", "value": 2.0 } }),
            ),
            true,
            "UNIT_MISMATCH",
        );
        validate_control(
            &parse(&control_json(
                "map",
                "norm",
                "voice",
                json!({
                    "input": [0.0, 1.0],
                    "output": [{ "unit": "norm", "value": 0.0 }, { "unit": "norm", "value": 1.0 }],
                    "curve": "linear",
                }),
                vec![ratio],
            )),
            true,
        )
        .unwrap();
    }

    #[test]
    fn units_must_agree_across_inputs_parameters_and_the_target_slot() {
        rejects(
            &control_json(
                "plus",
                "hz",
                "project",
                json!({}),
                vec![
                    constant("hz", "project", 1.0),
                    constant("norm", "project", 1.0),
                ],
            ),
            false,
            "UNIT_MISMATCH",
        );
        rejects(
            &control_json(
                "transpose",
                "hz",
                "project",
                json!({ "offset": { "unit": "norm", "value": 1.0 } }),
                vec![constant("hz", "project", 440.0)],
            ),
            false,
            "UNIT_MISMATCH",
        );
        // A control that yields the wrong unit for the parameter it modulates
        // is caught where the parameter is read, not where the tree is built.
        let payload = json!({ "kind": "control-v1", "control": constant("norm", "project", 0.5) });
        assert_eq!(
            parse_modulated(&payload, "hz", false).unwrap_err().code,
            "UNIT_MISMATCH"
        );
        assert!(parse_modulated(&payload, "norm", false).is_ok());
    }

    #[test]
    fn a_modulated_parameter_envelope_must_be_exactly_control_v1() {
        assert!(!is_modulated(&json!({ "unit": "hz", "value": 440.0 })));
        assert!(is_modulated(
            &json!({ "kind": "control-v1", "control": {} })
        ));
        for payload in [
            json!({ "unit": "hz", "value": 440.0 }),
            json!({ "kind": "control-v2", "control": constant("hz", "project", 1.0) }),
            json!({ "kind": "control-v1", "control": constant("hz", "project", 1.0), "extra": 1 }),
            json!("control-v1"),
        ] {
            assert_eq!(
                parse_modulated(&payload, "hz", false).unwrap_err().code,
                "INVALID_CONTROL",
                "{payload}"
            );
        }
    }
}
