//! Shared leaf helpers for reading unit-tagged and plain values out of the
//! (still partly untyped) `parameters` payloads carried by the IR, plus the
//! nearest-even frame-rounding rule used anywhere a time in seconds becomes a
//! sample count. No other module owns filesystem, CLI, or DSP state, so this
//! module may be depended on from anywhere in the crate.

use crate::error::{EngineError, Result};
use serde_json::Value;

pub(crate) fn unit_value(object: &Value, key: &str, unit: &str) -> Result<f64> {
    let value = object
        .get(key)
        .ok_or_else(|| EngineError::new("INVALID_IR", format!("missing parameter: {key}")))?;
    if value.get("unit").and_then(Value::as_str) != Some(unit) {
        return Err(EngineError::new(
            "UNIT_MISMATCH",
            format!("{key} requires {unit}"),
        ));
    }
    value
        .get("value")
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite())
        .ok_or_else(|| EngineError::new("INVALID_UNIT_VALUE", format!("{key} must be finite")))
}

pub(crate) fn positive_unit(object: &Value, key: &str, unit: &str) -> Result<f64> {
    let value = unit_value(object, key, unit)?;
    if value <= 0.0 {
        Err(EngineError::new(
            "INVALID_UNIT_VALUE",
            format!("{key} must be positive"),
        ))
    } else {
        Ok(value)
    }
}

pub(crate) fn nonnegative_unit(object: &Value, key: &str, unit: &str) -> Result<f64> {
    let value = unit_value(object, key, unit)?;
    if value < 0.0 {
        Err(EngineError::new(
            "INVALID_UNIT_VALUE",
            format!("{key} may not be negative"),
        ))
    } else {
        Ok(value)
    }
}

pub(crate) fn bounded_unit(
    object: &Value,
    key: &str,
    unit: &str,
    min: f64,
    max: f64,
) -> Result<f64> {
    let value = unit_value(object, key, unit)?;
    if value < min || value > max {
        Err(EngineError::new(
            "INVALID_UNIT_VALUE",
            format!("{key} is outside {min}..{max}"),
        ))
    } else {
        Ok(value)
    }
}

pub(crate) fn finite_number(object: &Value, key: &str) -> Result<f64> {
    object
        .get(key)
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite())
        .ok_or_else(|| EngineError::new("INVALID_UNIT_VALUE", format!("{key} must be finite")))
}

pub(crate) fn string_param<'a>(object: &'a Value, key: &str) -> Result<&'a str> {
    object
        .get(key)
        .and_then(Value::as_str)
        .ok_or_else(|| EngineError::new("INVALID_IR", format!("{key} must be a string")))
}

/// A number, or an object carrying it under a `value` field (used by control
/// point payloads, which may be plain numbers or unit-tagged values).
pub(crate) fn unit_or_number(value: &Value) -> Option<f64> {
    value
        .as_f64()
        .or_else(|| value.get("value").and_then(Value::as_f64))
}

/// Round-half-to-even, matching IEEE 754 `roundTiesToEven`, used to convert a
/// seconds position into a frame count without directional bias.
pub(crate) fn round_ties_even(value: f64) -> Result<u64> {
    if !value.is_finite() || value < 0.0 || value > u64::MAX as f64 {
        return Err(EngineError::new(
            "INVALID_TIME_RANGE",
            "frame position is out of range",
        ));
    }
    let floor = value.floor();
    let fraction = value - floor;
    Ok(if fraction < 0.5 {
        floor as u64
    } else if fraction > 0.5 {
        floor as u64 + 1
    } else if (floor as u64).is_multiple_of(2) {
        floor as u64
    } else {
        floor as u64 + 1
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ties_round_to_even_frames() {
        assert_eq!(round_ties_even(2.5).unwrap(), 2);
        assert_eq!(round_ties_even(3.5).unwrap(), 4);
    }
}
