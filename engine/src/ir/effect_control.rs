//! Prepared project-scoped effect parameters. Literal constants retain the
//! static processor path; moving controls are evaluated on the owner's clock.

use crate::dsp::prepared_control::PreparedControl;
use crate::error::{EngineError, Result};
use crate::ir::control::parse_modulated;
use serde_json::Value;

#[derive(Debug, Clone, Copy)]
pub(crate) enum EffectUnit {
    Frequency,
    Gain,
    Q,
    Threshold,
    Normalized,
    Milliseconds,
    Beats,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ir::control::control_json;
    use serde_json::json;

    fn constant(unit: &str, value: f64, scope: &str) -> Value {
        json!({"kind": "control-v1", "control": control_json(
            "constant", unit, scope, json!({"value": {"unit": unit, "value": value}}), vec![]
        )})
    }

    #[test]
    fn effect_literals_and_literal_controls_share_exact_static_values() {
        for (unit, name, value) in [
            (EffectUnit::Frequency, "hz", 1234.5),
            (EffectUnit::Q, "q", 0.71),
            (EffectUnit::Gain, "db-gain", -7.25),
            (EffectUnit::Threshold, "dbfs", -23.5),
            (EffectUnit::Normalized, "norm", 0.35),
        ] {
            let literal =
                EffectParameter::prepare(&json!({"unit": name, "value": value}), unit).unwrap();
            let control =
                EffectParameter::prepare(&constant(name, value, "project"), unit).unwrap();
            assert_eq!(literal.static_value(), control.static_value());
            assert_eq!(
                literal.at(96_000, 98765).unwrap().to_bits(),
                control.at(96_000, 98765).unwrap().to_bits()
            );
        }
    }

    #[test]
    fn effect_admission_checks_shape_hash_scope_units_and_literal_domains() {
        for (unit, name, invalid) in [
            (EffectUnit::Frequency, "hz", 0.0),
            (EffectUnit::Q, "q", -1.0),
            (EffectUnit::Gain, "db-gain", 1000.0),
            (EffectUnit::Normalized, "norm", 1.1),
        ] {
            assert!(EffectParameter::prepare(&constant(name, invalid, "project"), unit).is_err());
        }
        let mut value = constant("norm", 0.5, "project");
        value["control"]["structuralHash"] = json!("sha256:forged");
        assert!(EffectParameter::prepare(&value, EffectUnit::Normalized).is_err());
        assert!(
            EffectParameter::prepare(&constant("norm", 0.5, "voice"), EffectUnit::Normalized)
                .is_err()
        );
        assert!(
            EffectParameter::prepare(&constant("hz", 100.0, "project"), EffectUnit::Normalized)
                .is_err()
        );
        assert!(
            EffectParameter::prepare(
                &json!({"unit":"norm", "value":0.5, "inert":true}),
                EffectUnit::Normalized
            )
            .is_err()
        );
    }

    #[test]
    fn effect_evaluated_domains_are_checked_at_the_requested_project_frame() {
        let curve = control_json(
            "curve",
            "norm",
            "project",
            json!({
                "points": [
                    {"at":{"unit":"ms","value":0}, "value":{"unit":"norm","value":0.0}},
                    {"at":{"unit":"ms","value":83}, "value":{"unit":"norm","value":1.0}}
                ], "interpolation":"step"
            }),
            vec![],
        );
        let doubled = control_json("times", "norm", "project", json!({"value":2}), vec![curve]);
        let parameter = EffectParameter::prepare(
            &json!({"kind":"control-v1", "control":doubled}),
            EffectUnit::Normalized,
        )
        .unwrap();
        assert!(parameter.static_value().is_none());
        for rate in [48_000, 96_000] {
            let boundary = rate as usize * 83 / 1000;
            assert_eq!(parameter.at(rate, boundary - 1).unwrap(), 0.0);
            assert_eq!(
                parameter.at(rate, boundary).unwrap_err().code,
                "INVALID_UNIT_VALUE"
            );
        }
    }
}

impl EffectUnit {
    fn name(self) -> &'static str {
        match self {
            Self::Frequency => "hz",
            Self::Gain => "db-gain",
            Self::Q => "q",
            Self::Threshold => "dbfs",
            Self::Normalized => "norm",
            Self::Milliseconds => "ms",
            Self::Beats => "beats",
        }
    }

    fn validate(self, value: f64) -> Result<f64> {
        let valid = match self {
            Self::Frequency | Self::Q | Self::Milliseconds | Self::Beats => value > 0.0,
            Self::Gain => 10.0_f32.powf(value as f32 / 20.0).is_finite(),
            Self::Threshold => true,
            Self::Normalized => (0.0..=1.0).contains(&value),
        };
        if value.is_finite() && valid {
            Ok(value)
        } else {
            Err(EngineError::new(
                "INVALID_UNIT_VALUE",
                format!("effect {} value is outside its finite domain", self.name()),
            ))
        }
    }
}

#[derive(Debug, Clone)]
enum PreparedValue {
    Static(f64),
    Dynamic(Box<PreparedControl>),
}

#[derive(Debug, Clone)]
pub(crate) struct EffectParameter {
    unit: EffectUnit,
    value: PreparedValue,
}

impl EffectParameter {
    pub(crate) fn control(&self) -> Option<&PreparedControl> {
        match &self.value {
            PreparedValue::Dynamic(c) => Some(c),
            _ => None,
        }
    }
    pub(crate) fn control_mut(&mut self) -> Option<&mut PreparedControl> {
        match &mut self.value {
            PreparedValue::Dynamic(c) => Some(c),
            _ => None,
        }
    }
    pub(crate) fn bind_seed(&mut self, seed: i64) -> Result<()> {
        if let Some(c) = self.control_mut() {
            c.bind_seed(seed)?;
        }
        Ok(())
    }
    pub(crate) fn initialize(&mut self) -> Result<()> {
        if let Some(c) = self.control_mut() {
            c.initialize()?;
        }
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn state_identity(&self) -> Value {
        match &self.value {
            PreparedValue::Static(value) => Value::String(value.to_bits().to_string()),
            PreparedValue::Dynamic(control) => {
                serde_json::json!({"controlHash": control.control.structural_hash})
            }
        }
    }

    pub(crate) fn prepare(value: &Value, unit: EffectUnit) -> Result<Self> {
        let prepared = if value.get("kind").is_some() {
            let control = parse_modulated(value, unit.name(), false)?;
            if control.kind == "constant" {
                PreparedValue::Static(
                    unit.validate(crate::dsp::control::evaluate(&control, 48_000, 0, None)?)?,
                )
            } else {
                PreparedValue::Dynamic(Box::new(PreparedControl::new(control)))
            }
        } else {
            let object = value.as_object().ok_or_else(|| {
                EngineError::new(
                    "INVALID_UNIT_VALUE",
                    "effect parameter must be a unit object",
                )
            })?;
            if object.len() != 2 || !object.contains_key("value") || !object.contains_key("unit") {
                return Err(EngineError::new(
                    "INVALID_IR",
                    "effect unit must contain only unit and value",
                ));
            }
            if value.get("unit").and_then(Value::as_str) != Some(unit.name()) {
                return Err(EngineError::new(
                    "UNIT_MISMATCH",
                    format!("effect parameter requires {}", unit.name()),
                ));
            }
            let number = value.get("value").and_then(Value::as_f64).ok_or_else(|| {
                EngineError::new("INVALID_UNIT_VALUE", "effect parameter must be finite")
            })?;
            PreparedValue::Static(unit.validate(number)?)
        };
        Ok(Self {
            unit,
            value: prepared,
        })
    }

    pub(crate) fn static_value(&self) -> Option<f64> {
        match self.value {
            PreparedValue::Static(value) => Some(value),
            PreparedValue::Dynamic(_) => None,
        }
    }

    pub(crate) fn at(&self, sample_rate: u32, project_frame: usize) -> Result<f64> {
        match &self.value {
            PreparedValue::Static(value) => Ok(*value),
            PreparedValue::Dynamic(control) => {
                self.unit.validate(control.at(sample_rate, project_frame)?)
            }
        }
    }
}
