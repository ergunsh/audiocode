//! A project parameter's explicitly seed-bound evaluator and recurrence cache.
use super::stochastic_control::{Plan, State};
use crate::error::{EngineError, Result};
use crate::ir::types::ControlIr;
use serde_json::Value;

#[path = "prepared_curve.rs"]
mod curve;

#[derive(Clone)]
pub(crate) struct PreparedControl {
    pub(crate) control: ControlIr,
    state: Option<State>,
    curve: Option<std::sync::Arc<curve::Curve>>,
}
impl std::fmt::Debug for PreparedControl {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PreparedControl")
            .field("control", &self.control)
            .field("seed_bound", &self.state.is_some())
            .finish()
    }
}
impl PreparedControl {
    pub(crate) fn new(control: ControlIr) -> Self {
        let curve = curve::Curve::prepare(&control).map(std::sync::Arc::new);
        Self {
            control,
            state: None,
            curve,
        }
    }
    pub(crate) fn bind_seed(&mut self, seed: i64) -> Result<()> {
        let plan = Plan::prepare([&self.control])?;
        self.state = if plan.is_empty() {
            None
        } else {
            Some(State::new(plan, seed)?)
        };
        Ok(())
    }
    pub(crate) fn at(&self, rate: u32, frame: usize) -> Result<f64> {
        if let Some(curve) = &self.curve {
            let value = curve.at(rate, frame as u64);
            if value.is_finite() {
                return Ok(value);
            }
        }
        super::control::evaluate_in(&self.control, rate, frame as u64, None, self.state.as_ref())
    }
    pub(crate) fn initialize(&mut self) -> Result<()> {
        if let Some(state) = &mut self.state {
            state.reset()?;
        }
        Ok(())
    }
    pub(crate) fn bytes(&self) -> Result<usize> {
        self.state.as_ref().map_or(Ok(0), |state| {
            state.state_bytes().and_then(|bytes| {
                bytes
                    .checked_add(state.checkpoint_bytes_bound())
                    .ok_or_else(|| {
                        EngineError::new("RESOURCE_LIMIT", "control state size overflow")
                    })
            })
        })
    }
    fn checkpoint(&self) -> Option<Value> {
        self.state
            .as_ref()
            .map(|s| serde_json::to_value(s.checkpoint()).expect("integer control checkpoint"))
    }
    fn restore(&mut self, saved: Option<Value>) -> Result<()> {
        match (&mut self.state, saved) {
            (Some(state), Some(saved)) => {
                state.restore(serde_json::from_value(saved).map_err(|_| {
                    EngineError::new("INVALID_CHECKPOINT", "malformed stochastic parameter state")
                })?)
            }
            (None, None) => Ok(()),
            _ => Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "stochastic parameter binding differs",
            )),
        }
    }
}

/// Only stochastic owners extend existing checkpoint envelopes. Positional
/// entries keep independent parameter caches, even if they share stream IDs.
pub(crate) fn checkpoint<'a>(
    mut value: Value,
    controls: impl IntoIterator<Item = Option<&'a PreparedControl>>,
) -> Value {
    let states = controls
        .into_iter()
        .map(|c| c.and_then(PreparedControl::checkpoint))
        .collect::<Vec<_>>();
    if states.iter().any(Option::is_some) {
        value["stochasticControls"] = serde_json::json!(states);
    }
    value
}

/// Restored into a fresh effect owner by complete state restoration. Native
/// processors still validate their own old envelope after this field is removed.
pub(crate) fn restore<'a>(
    value: &Value,
    controls: impl IntoIterator<Item = Option<&'a mut PreparedControl>>,
) -> Result<Value> {
    let mut value = value.clone();
    let saved = value
        .as_object_mut()
        .and_then(|v| v.remove("stochasticControls"));
    let controls = controls.into_iter().collect::<Vec<_>>();
    let states: Vec<Option<Value>> = match saved {
        Some(saved) => serde_json::from_value(saved)
            .map_err(|_| EngineError::new("INVALID_CHECKPOINT", "invalid parameter state list"))?,
        None => vec![None; controls.len()],
    };
    if states.len() != controls.len() {
        return Err(EngineError::new(
            "INVALID_CHECKPOINT",
            "parameter state extent differs",
        ));
    }
    for (control, saved) in controls.into_iter().zip(states) {
        match control {
            Some(control) => control.restore(saved)?,
            None if saved.is_none() => {}
            _ => {
                return Err(EngineError::new(
                    "INVALID_CHECKPOINT",
                    "literal parameter has stochastic state",
                ));
            }
        }
    }
    Ok(value)
}

/// Budget each consuming envelope independently, matching parameter ownership.
/// Identical pinned controls in two slots share values, not mutable caches.
pub(crate) fn parameters_bytes(value: &Value) -> Result<usize> {
    let add = |a: usize, b: usize| {
        a.checked_add(b).ok_or_else(|| {
            EngineError::new("RESOURCE_LIMIT", "stochastic parameter storage overflow")
        })
    };
    match value {
        Value::Object(fields)
            if fields.get("kind").and_then(Value::as_str) == Some("control-v1") =>
        {
            let control: ControlIr =
                serde_json::from_value(fields.get("control").cloned().ok_or_else(|| {
                    EngineError::new("INVALID_CONTROL", "missing control payload")
                })?)?;
            let plan = Plan::prepare([&control])?;
            add(plan.state_bytes()?, plan.checkpoint_bytes_bound())
        }
        Value::Object(fields) => fields
            .values()
            .try_fold(0, |sum, value| add(sum, parameters_bytes(value)?)),
        Value::Array(values) => values
            .iter()
            .try_fold(0, |sum, value| add(sum, parameters_bytes(value)?)),
        _ => Ok(0),
    }
}
