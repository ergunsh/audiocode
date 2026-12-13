use super::control::evaluate_in;
use super::processor::ProcessContext;
use crate::error::{EngineError, Result};
use crate::ir::types::ControlIr;
use serde_json::Value;

pub(crate) enum ParamSource {
    Literal(f64),
    Control(ControlIr),
}

impl ParamSource {
    pub(crate) fn parse(parameters: &Value, key: &str, unit: &str) -> Result<Self> {
        let raw = parameters
            .get(key)
            .ok_or_else(|| EngineError::new("INVALID_IR", format!("missing parameter: {key}")))?;
        if raw.get("kind").and_then(Value::as_str) == Some("control-v1") {
            let control: ControlIr =
                serde_json::from_value(raw.get("control").cloned().ok_or_else(|| {
                    EngineError::new("INVALID_CONTROL", "control-v1 payload missing")
                })?)?;
            if control.unit != unit {
                return Err(EngineError::new(
                    "UNIT_MISMATCH",
                    format!("parameter requires {unit}"),
                ));
            }
            Ok(Self::Control(control))
        } else {
            if raw.get("unit").and_then(Value::as_str) != Some(unit) {
                return Err(EngineError::new(
                    "UNIT_MISMATCH",
                    format!("parameter requires {unit}"),
                ));
            }
            let value = raw
                .get("value")
                .and_then(Value::as_f64)
                .filter(|value| value.is_finite())
                .ok_or_else(|| {
                    EngineError::new("INVALID_UNIT_VALUE", "parameter value must be finite")
                })?;
            Ok(Self::Literal(value))
        }
    }

    pub(crate) fn value_at(&self, ctx: &ProcessContext, offset: usize) -> Result<f64> {
        match self {
            Self::Literal(value) => Ok(*value),
            Self::Control(control) => evaluate_in(
                control,
                ctx.sample_rate,
                (ctx.absolute_frame + offset) as u64,
                None,
                ctx.stochastic,
            ),
        }
    }
}
