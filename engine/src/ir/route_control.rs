//! Route values retain the numeric wire form for static projects. Dynamic
//! values use the existing independently validated control-v1 envelope.

use crate::dsp::prepared_control::PreparedControl;
use crate::error::{EngineError, Result};
use crate::ir::control::parse_modulated;
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(untagged)]
pub(crate) enum RouteValue {
    Static(f64),
    Dynamic(Value),
}

impl From<f64> for RouteValue {
    fn from(value: f64) -> Self {
        Self::Static(value)
    }
}

#[derive(Clone, Copy)]
pub(crate) enum RouteUnit {
    Gain,
    Pan,
    Width,
}

impl RouteUnit {
    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Gain => "db-gain",
            Self::Pan => "bipolar",
            Self::Width => "norm",
        }
    }

    pub(crate) fn validate(self, value: f64) -> Result<f64> {
        let in_domain = match self {
            Self::Gain => 10.0_f32.powf(value as f32 / 20.0).is_finite(),
            Self::Pan => (-1.0..=1.0).contains(&value),
            Self::Width => (0.0..=1.0).contains(&value),
        };
        if value.is_finite() && in_domain {
            Ok(value)
        } else {
            Err(EngineError::new(
                "INVALID_UNIT_VALUE",
                format!("route {} value is outside its finite domain", self.name()),
            ))
        }
    }
}

impl RouteValue {
    pub(crate) fn consumes_root_seed(&self) -> bool {
        match self {
            Self::Static(_) => false,
            Self::Dynamic(value) => crate::dsp::stochastic_control::consumes_root_seed(value),
        }
    }

    pub(crate) fn state_identity(&self) -> Value {
        match self {
            Self::Static(value) => Value::String(value.to_bits().to_string()),
            Self::Dynamic(value) => {
                serde_json::json!({"controlHash": value.pointer("/control/structuralHash")})
            }
        }
    }

    pub(crate) fn prepare(&self, unit: RouteUnit) -> Result<RouteParameter> {
        let value = match self {
            Self::Static(value) => PreparedValue::Static(unit.validate(*value)?),
            Self::Dynamic(value) => PreparedValue::Dynamic(Box::new(PreparedControl::new(
                parse_modulated(value, unit.name(), false)?,
            ))),
        };
        Ok(RouteParameter { unit, value })
    }
}

#[derive(Clone)]
enum PreparedValue {
    Static(f64),
    Dynamic(Box<PreparedControl>),
}

/// Parsed once by the route owner. Evaluation has no allocation or mutable
/// phase: the caller supplies the latency-compensated project frame.
#[derive(Clone)]
pub(crate) struct RouteParameter {
    unit: RouteUnit,
    value: PreparedValue,
}

impl RouteParameter {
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
