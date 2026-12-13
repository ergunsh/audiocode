//! Conservative value intervals for storage/feedback admission, never sampled
//! trajectories. Called only after independent control shape/hash validation.
use super::types::ControlIr;
use crate::error::{EngineError, Result};
use crate::value::unit_or_number;
use serde_json::Value;

#[derive(Clone, Copy, Debug)]
pub(crate) struct Bounds {
    pub(crate) min: f64,
    pub(crate) max: f64,
}
fn fail() -> EngineError {
    EngineError::new(
        "UNBOUNDED_CONTROL",
        "cannot prove a finite control interval for motion storage or feedback",
    )
}
impl Bounds {
    fn new(a: f64, b: f64) -> Result<Self> {
        if !a.is_finite() || !b.is_finite() {
            return Err(fail());
        }
        Ok(Self {
            min: a.min(b),
            max: a.max(b),
        })
    }
    fn point(value: f64) -> Result<Self> {
        Self::new(value, value)
    }
    pub(crate) fn within(self, min: f64, max: f64, positive: bool) -> Result<Self> {
        if self.min < min || self.max > max || (positive && self.min <= 0.0) {
            return Err(EngineError::new(
                "INVALID_CONTROL",
                "complete control trajectory exceeds the parameter bounds",
            ));
        }
        Ok(self)
    }
}
fn number(value: &Value) -> Result<f64> {
    unit_or_number(value)
        .filter(|v| v.is_finite())
        .ok_or_else(fail)
}
fn pair(value: &Value) -> Result<[f64; 2]> {
    let values = value.as_array().filter(|v| v.len() == 2).ok_or_else(fail)?;
    Ok([number(&values[0])?, number(&values[1])?])
}
pub(crate) fn control(c: &ControlIr) -> Result<Bounds> {
    control_at(c, 0, &mut 4096)
}
fn control_at(c: &ControlIr, depth: usize, remaining: &mut usize) -> Result<Bounds> {
    if depth > 128 || *remaining == 0 {
        return Err(EngineError::new(
            "RESOURCE_LIMIT",
            "control interval proof exceeds bounded traversal",
        ));
    }
    *remaining -= 1;
    let p = &c.parameters;
    let mut child =
        |index: usize| control_at(c.inputs.get(index).ok_or_else(fail)?, depth + 1, remaining);
    match c.kind.as_str() {
        "constant" => Bounds::point(number(&p["value"])?),
        "curve" | "pattern-curve" => {
            let points = p["points"]
                .as_array()
                .filter(|v| !v.is_empty())
                .ok_or_else(fail)?;
            let mut result = Bounds::point(number(&points[0]["value"])?)?;
            for point in &points[1..] {
                let value = number(&point["value"])?;
                result.min = result.min.min(value);
                result.max = result.max.max(value);
            }
            Ok(result)
        }
        "exp" => Bounds::new(number(&p["from"])?, number(&p["to"])?),
        "adsr" | "rel-gate" | "rel-velocity" | "random-unipolar" => Bounds::new(0.0, 1.0),
        "lfo" | "lfo-rate" | "random-bipolar" | "sample-hold" | "random-walk" => {
            Bounds::new(-1.0, 1.0)
        }
        "plus" => {
            let a = child(0)?;
            let b = child(1)?;
            Bounds::new(a.min + b.min, a.max + b.max)
        }
        "minus" => {
            let a = child(0)?;
            let b = child(1)?;
            Bounds::new(a.min - b.max, a.max - b.min)
        }
        "times" => {
            let a = child(0)?;
            let scale = number(&p["value"])?;
            Bounds::new(a.min * scale, a.max * scale)
        }
        "clamp" => {
            // Prove the child cannot overflow before applying the clamp.
            child(0)?;
            Bounds::new(number(&p["lo"])?, number(&p["hi"])?)
        }
        "map" => {
            let a = child(0)?;
            let [low, high] = pair(&p["input"])?;
            let [from, to] = pair(&p["output"])?;
            let denominator = high - low;
            let map = |value| {
                let fraction = if denominator == 0.0 {
                    0.0
                } else {
                    (value - low) / denominator
                };
                crate::dsp::control::interpolation(
                    from,
                    to,
                    fraction,
                    p["curve"].as_str().unwrap_or("linear"),
                )
            };
            // Map extrapolates: its declared output pair is not a clamp.
            Bounds::new(map(a.min), map(a.max))
        }
        "transpose" => {
            let a = child(0)?;
            let offset = if c.inputs.len() == 2 {
                child(1)?
            } else {
                let divisor = match p["offset"]["unit"].as_str() {
                    Some("octaves") => 1.0,
                    Some("semitones") => 12.0,
                    Some("cents") => 1200.0,
                    _ => return Err(fail()),
                };
                Bounds::point(number(&p["offset"])? / divisor)?
            };
            let factors = [2.0f64.powf(offset.min), 2.0f64.powf(offset.max)];
            let products = [
                a.min * factors[0],
                a.min * factors[1],
                a.max * factors[0],
                a.max * factors[1],
            ];
            if products.iter().any(|v| !v.is_finite()) {
                return Err(fail());
            }
            Bounds::new(
                products.iter().copied().fold(f64::INFINITY, f64::min),
                products.iter().copied().fold(f64::NEG_INFINITY, f64::max),
            )
        }
        _ => Err(fail()),
    }
}

pub(crate) fn parameter(value: &Value, unit: &str, allow_voice: bool) -> Result<Bounds> {
    if super::control::is_modulated(value) {
        control(&super::control::parse_modulated(value, unit, allow_voice)?)
    } else {
        let fields = value.as_object().ok_or_else(fail)?;
        if fields.len() != 2 || value["unit"].as_str() != Some(unit) {
            return Err(EngineError::new(
                "UNIT_MISMATCH",
                format!("motion parameter requires {unit}"),
            ));
        }
        Bounds::point(number(value)?)
    }
}

#[cfg(test)]
mod tests {
    use super::super::control::control_json;
    use super::*;
    use serde_json::json;
    fn tree(kind: &str, unit: &str, p: Value, inputs: Vec<Value>) -> Value {
        control_json(kind, unit, "project", p, inputs)
    }
    #[test]
    fn extrapolation_negative_scaling_and_clamping_have_conservative_bounds() {
        let source = tree(
            "curve",
            "bipolar",
            json!({"points":[{"at":{"unit":"ms","value":0},"value":{"unit":"bipolar","value":-2}},{"at":{"unit":"ms","value":1000},"value":{"unit":"bipolar","value":3}}],"interpolation":"linear"}),
            vec![],
        );
        let mapped = tree(
            "map",
            "ms",
            json!({"input":[{"unit":"bipolar","value":-1},{"unit":"bipolar","value":1}],"output":[{"unit":"ms","value":10},{"unit":"ms","value":20}],"curve":"linear"}),
            vec![source],
        );
        let c: ControlIr = serde_json::from_value(mapped.clone()).unwrap();
        let bounds = control(&c).unwrap();
        assert_eq!((bounds.min, bounds.max), (5.0, 30.0));
        assert!(bounds.within(10.0, 20.0, true).is_err());
        let negative = tree("times", "ms", json!({"value":-2}), vec![mapped]);
        let c: ControlIr = serde_json::from_value(negative).unwrap();
        let bounds = control(&c).unwrap();
        assert_eq!((bounds.min, bounds.max), (-60.0, -10.0));
    }
    #[test]
    fn literal_and_full_curve_extents_are_checked_without_sampling() {
        assert!(
            parameter(&json!({"unit":"ms","value":100}), "ms", false)
                .unwrap()
                .within(0.0, 100.0, true)
                .is_ok()
        );
        let curve = tree(
            "curve",
            "ms",
            json!({"points":[{"at":{"unit":"ms","value":0},"value":{"unit":"ms","value":10}},{"at":{"unit":"ms","value":1000},"value":{"unit":"ms","value":60001}}],"interpolation":"step"}),
            vec![],
        );
        assert!(
            parameter(&json!({"kind":"control-v1","control":curve}), "ms", false)
                .unwrap()
                .within(0.0, 60000.0, true)
                .is_err()
        );
    }
}
