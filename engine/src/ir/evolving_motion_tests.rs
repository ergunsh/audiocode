//! Native trust-boundary coverage for evolving-rate controls and moving graph delay.

use super::control::control_json;
use super::types::ControlIr;
use serde_json::{Value, json};

fn control(value: Value) -> ControlIr {
    serde_json::from_value(value).expect("canonical test control")
}

fn rate_control(unit: &str, value: f64) -> Value {
    control_json(
        "constant",
        unit,
        "project",
        json!({"value":{"unit":unit,"value":value}}),
        vec![],
    )
}

fn lfo_rate(unit: &str, value: f64, clock: Option<Value>) -> Value {
    let mut parameters = json!({"shape":"saw","rateUnit":unit,"algorithm":"phase-integral-v1"});
    if let Some(clock) = clock {
        parameters["clock"] = clock;
    }
    control_json(
        "lfo-rate",
        "bipolar",
        "project",
        parameters,
        vec![rate_control(unit, value)],
    )
}

fn lfo_rate_with_input(unit: &str, input: Value, clock: Option<Value>) -> Value {
    let mut parameters = json!({"shape":"saw","rateUnit":unit,"algorithm":"phase-integral-v1"});
    if let Some(clock) = clock {
        parameters["clock"] = clock;
    }
    control_json("lfo-rate", "bipolar", "project", parameters, vec![input])
}

fn clock() -> Value {
    json!({
        "tempoMap":{"points":[
            {"atBeats":0,"bpm":{"unit":"bpm","value":600},"curve":"step"},
            {"atBeats":4,"bpm":{"unit":"bpm","value":300},"curve":"step"}
        ]},
        "meterMap":{"points":[
            {"atBeats":0,"numerator":4,"denominator":4},
            {"atBeats":8,"numerator":3,"denominator":4}
        ]}
    })
}

#[test]
fn lfo_rate_accepts_positive_hz_beats_and_bars() {
    for unit in ["hz", "beats", "bars"] {
        let value = lfo_rate(unit, 2.0, (unit != "hz").then_some(clock()));
        let tree = control(value);
        super::control::validate_control(&tree, false).unwrap();
        assert_eq!(tree.kind, "lfo-rate");
        assert_eq!(tree.inputs[0].unit, unit);
    }
}

#[test]
fn lfo_rate_rejects_bad_algorithm_and_nonpositive_trajectory() {
    let mut algorithm = lfo_rate("hz", 2.0, None);
    algorithm["parameters"]["algorithm"] = json!("phase-integral-v0");
    let algorithm = control(algorithm);
    assert!(super::control::validate_control(&algorithm, false).is_err());

    for value in [0.0, -1.0] {
        let child = control_json(
            "curve",
            "hz",
            "project",
            json!({"points":[
                {"at":{"unit":"ms","value":0},"value":{"unit":"hz","value":2}},
                {"at":{"unit":"ms","value":100},"value":{"unit":"hz","value":value}}
            ],"interpolation":"linear"}),
            vec![],
        );
        let rate = control(lfo_rate_with_input("hz", child, None));
        assert!(
            super::control::validate_control(&rate, false).is_err(),
            "trajectory {value}"
        );
    }
}

#[test]
fn lfo_rate_rejects_forged_or_mismatched_clock() {
    let mut forged = lfo_rate("beats", 2.0, Some(clock()));
    forged["parameters"]["clock"]["tempoMap"]["points"][0]["bpm"]["value"] = json!(601);
    let forged = control(forged);
    assert!(super::control::validate_control(&forged, false).is_err());
    // A synchronized rate without a complete clock cannot enter the native
    // evaluator; project-level identity is checked by validate_project.
    let mut missing = lfo_rate("beats", 2.0, Some(clock()));
    missing["parameters"]
        .as_object_mut()
        .unwrap()
        .remove("clock");
    let missing = control(missing);
    assert!(super::control::validate_control(&missing, false).is_err());
    let mismatched = control(lfo_rate_with_input(
        "beats",
        rate_control("hz", 2.0),
        Some(clock()),
    ));
    assert!(super::control::validate_control(&mismatched, false).is_err());
}

#[test]
fn evolving_motion_admission_binds_clock_to_project_and_bounds_aggregate_phase_work() {
    let value = json!({"kind":"control-v1","control":lfo_rate("hz", 2.0, None)});
    let mut budget = crate::dsp::stochastic_admission::Budget::default();
    budget.parameters(&value, 96_000, 21_600_000, 16).unwrap();
    assert_eq!(
        budget.parameters(&value, 96_000, 1, 1).unwrap_err().code,
        "RESOURCE_LIMIT"
    );
    assert_eq!(
        crate::dsp::stochastic_admission::Budget::default()
            .parameters(&value, 96_000, u64::MAX, 2)
            .unwrap_err()
            .code,
        "RESOURCE_LIMIT"
    );

    let mut project: super::types::ProjectIr =
        serde_json::from_str(include_str!("../../tests/fixtures/playable-chord.ir.json")).unwrap();
    // Mutate an ordinary SDK fixture to exercise the independent clock binding
    // validator, with a validly rehashed control using a different project clock.
    let other = lfo_rate("beats", 2.0, Some(clock()));
    super::control::validate_control(&control(other.clone()), false).unwrap();
    project
        .dsp_graphs
        .values_mut()
        .next()
        .unwrap()
        .nodes
        .values_mut()
        .next()
        .unwrap()
        .parameters["clockProbe"] = json!({"kind":"control-v1","control":other});
    assert_eq!(
        super::clock::validate_control_clocks(&project)
            .unwrap_err()
            .code,
        "INVALID_CONTROL"
    );
}

#[test]
fn evolving_motion_rejects_mistagged_nested_constant_before_evaluation() {
    let child = control_json(
        "constant",
        "hz",
        "project",
        json!({"value":{"unit":"beats","value":2}}),
        vec![],
    );
    let tree = control(lfo_rate_with_input("hz", child, None));
    assert_eq!(
        super::control::validate_control(&tree, false)
            .unwrap_err()
            .code,
        "UNIT_MISMATCH"
    );
}
