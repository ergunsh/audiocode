//! Native control-boundary coverage for stochastic-control-v1.

use super::control::control_json;
use super::types::ControlIr;
use serde_json::{Value, json};

fn value(kind: &str, unit: &str, scope: &str, seed: Value) -> Value {
    let mut parameters = json!({
        "algorithm": "stochastic-control-v1",
        "randomStreamId": "native-test",
        "seed": seed
    });
    if matches!(kind, "sample-hold" | "random-walk") {
        parameters["rate"] = json!({"unit":"hz", "value":2.0});
        parameters["interpolation"] = json!("step");
    }
    if kind == "random-walk" {
        parameters["step"] = json!({"unit":"norm", "value":0.25});
    }
    control_json(kind, unit, scope, parameters, vec![])
}

fn valid(value: Value, in_voice: bool) -> bool {
    let Ok(control) = serde_json::from_value::<ControlIr>(value) else {
        return false;
    };
    super::control::validate_control(&control, in_voice).is_ok()
}

/// Recompute the canonical hash after changing a semantic field. This keeps
/// each negative case on the validator branch it intends to exercise; the
/// forged-hash case below is the sole deliberate hash failure.
fn rebuild(value: &Value) -> Value {
    control_json(
        value["type"].as_str().unwrap(),
        value["unit"].as_str().unwrap(),
        value["scope"].as_str().unwrap(),
        value["parameters"].clone(),
        vec![],
    )
}

#[test]
fn all_stochastic_constructors_are_admitted() {
    assert!(valid(
        value("random-unipolar", "norm", "project", Value::Null),
        false
    ));
    assert!(valid(
        value("random-bipolar", "bipolar", "project", json!(7)),
        false
    ));
    assert!(valid(
        value("sample-hold", "bipolar", "project", Value::Null),
        false
    ));
    assert!(valid(
        value("random-walk", "bipolar", "project", json!(7)),
        false
    ));
}

#[test]
fn stochastic_boundary_rejects_malformed_algorithm_seed_id_and_hash() {
    let mut algorithm = value("random-bipolar", "bipolar", "project", Value::Null);
    algorithm["parameters"]["algorithm"] = json!("stochastic-control-v2");
    assert!(!valid(rebuild(&algorithm), false));

    let mut seed = value("random-bipolar", "bipolar", "project", Value::Null);
    seed["parameters"]["seed"] = json!(9_007_199_254_740_992_i64);
    assert!(!valid(rebuild(&seed), false));

    for id in [json!(""), json!("1starts"), json!("bad space")] {
        let mut malformed = value("random-bipolar", "bipolar", "project", Value::Null);
        malformed["parameters"]["randomStreamId"] = id;
        assert!(!valid(rebuild(&malformed), false));
    }

    let mut hash = value("random-bipolar", "bipolar", "project", Value::Null);
    hash["structuralHash"] = json!("sha256:forged");
    assert!(!valid(hash, false));
}

#[test]
fn stochastic_boundary_rejects_bad_rate_interpolation_step_clock_scope_and_unit() {
    let mut rate = value("sample-hold", "bipolar", "project", Value::Null);
    rate["parameters"]["rate"]["value"] = json!(0.0);
    assert!(!valid(rebuild(&rate), false));

    let mut interpolation = value("sample-hold", "bipolar", "project", Value::Null);
    interpolation["parameters"]["interpolation"] = json!("cubic");
    assert!(!valid(rebuild(&interpolation), false));

    let mut step = value("random-walk", "bipolar", "project", Value::Null);
    step["parameters"]["step"]["value"] = json!(1.1);
    assert!(!valid(rebuild(&step), false));

    let mut clock = value("sample-hold", "bipolar", "project", Value::Null);
    clock["parameters"]["clock"] = json!({});
    assert!(!valid(rebuild(&clock), false));

    let scoped = value("random-bipolar", "bipolar", "voice", Value::Null);
    assert!(!valid(scoped.clone(), false));
    assert!(valid(scoped, true));

    let wrong_unit = value("random-unipolar", "bipolar", "project", Value::Null);
    assert!(!valid(rebuild(&wrong_unit), false));
}

#[test]
fn stochastic_boundary_rejects_unknown_kind_and_unknown_parameter() {
    let mut unknown_kind = value("random-bipolar", "bipolar", "project", Value::Null);
    unknown_kind["type"] = json!("random-chaos");
    assert!(!valid(rebuild(&unknown_kind), false));

    let mut unknown_parameter = value("random-bipolar", "bipolar", "project", Value::Null);
    unknown_parameter["parameters"]["extra"] = json!(true);
    assert!(!valid(rebuild(&unknown_parameter), false));
}
