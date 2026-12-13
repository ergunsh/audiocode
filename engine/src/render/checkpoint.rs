//! Exact processor-state checkpoints for the first bounded graph slice.

use crate::artifact::cache::CheckpointObject;
use crate::dsp::processor::{MAX_CHECKPOINT_STATE_BYTES, Processor};
use crate::error::{EngineError, Result};
use crate::ir::canonical::{canonical_json, sha256_prefixed};
use crate::ir::plan::ExecutionPlan;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

pub(crate) const INTERVAL_SECONDS: usize = 1;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProcessorCheckpoint {
    node_structural_hash: String,
    state: Value,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CheckpointState {
    version: String,
    frame: usize,
    processors: Vec<ProcessorCheckpoint>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct EffectCheckpointState {
    version: String,
    frame: usize,
    effect_structural_hash: String,
    state: Value,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CompleteGraphCheckpointState {
    version: String,
    frame: usize,
    processors: Vec<ProcessorCheckpoint>,
}

pub(crate) fn eligible(plan: &ExecutionPlan) -> bool {
    let mut delays = 0;
    for node in &plan.nodes {
        match node.ir.kind.as_str() {
            "delay" => {
                let time_ms = node
                    .ir
                    .parameters
                    .pointer("/time/value")
                    .and_then(Value::as_f64);
                if !time_ms.is_some_and(|value| value > 0.0 && value <= 1_000.0) {
                    return false;
                }
                delays += 1;
            }
            "oscillator" | "noise" | "dc" | "impulse" | "gain" | "mix" | "multiply"
            | "multiply-scalar" | "multiply-control" | "pan" | "svf12" | "saturate" | "clip" => {}
            _ => return false,
        }
    }
    delays == 1
}

pub(crate) fn frame_before(start_frame: usize, sample_rate: u32) -> Option<usize> {
    let interval = sample_rate as usize * INTERVAL_SECONDS;
    let frame = start_frame / interval * interval;
    (frame > 0).then_some(frame)
}

pub(crate) fn identity(
    target_hash: &str,
    frame: usize,
    sample_rate: u32,
    seed: i64,
    schema: &str,
    profile_hash: &str,
) -> Value {
    json!({
        "checkpointIdentityVersion": "1",
        "targetStructuralHash": target_hash,
        "frame": frame,
        "sampleRate": sample_rate,
        "seed": seed,
        "schemaVersion": schema,
        "engineProfileHash": profile_hash,
    })
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn effect_identity(
    processor_kind: &str,
    dependency_hash: &str,
    effect_structural_hash: &str,
    frame: usize,
    sample_rate: u32,
    seed: i64,
    schema: &str,
    profile_hash: &str,
) -> Value {
    json!({
        "checkpointIdentityVersion": "2",
        "processorKind": processor_kind,
        "dependencyHash": dependency_hash,
        "effectStructuralHash": effect_structural_hash,
        "frame": frame,
        "sampleRate": sample_rate,
        "seed": seed,
        "schemaVersion": schema,
        "engineProfileHash": profile_hash,
    })
}

pub(crate) fn hash(identity: &Value) -> Result<String> {
    Ok(sha256_prefixed(canonical_json(identity)?.as_bytes()))
}

pub(crate) fn capture(
    plan: &ExecutionPlan,
    processors: &[Box<dyn Processor>],
    frame: usize,
) -> Result<Vec<u8>> {
    if processors.len() != plan.nodes.len() {
        return Err(EngineError::new(
            "INVALID_CHECKPOINT",
            "checkpoint processor plan extent is incompatible",
        ));
    }
    let timings = crate::dsp::graph_timing::plan_timings(plan)?;
    let mut states = Vec::new();
    for ((node, processor), timing) in plan.nodes.iter().zip(processors).zip(&timings) {
        match (
            timing.inner_stateful || timing.alignment_stateful,
            processor.checkpoint_at(frame)?,
        ) {
            (true, Some(state)) => states.push(ProcessorCheckpoint {
                node_structural_hash: node.ir.structural_hash.clone(),
                state,
            }),
            (true, None) => {
                return Err(EngineError::new(
                    "INVALID_CHECKPOINT",
                    format!("{} processor state is unavailable", node.ir.kind),
                ));
            }
            (false, None) => {}
            (false, Some(_)) => {
                return Err(EngineError::new(
                    "INVALID_CHECKPOINT",
                    format!("{} processor state is not admitted", node.ir.kind),
                ));
            }
        }
    }
    if states.is_empty() {
        return Err(EngineError::new(
            "INVALID_CHECKPOINT",
            "checkpointable graph contains no processor state",
        ));
    }
    let bytes = format!(
        "{}\n",
        canonical_json(&serde_json::to_value(CheckpointState {
            version: "1".into(),
            frame,
            processors: states,
        })?)?
    )
    .into_bytes();
    if bytes.len() > MAX_CHECKPOINT_STATE_BYTES {
        return Err(EngineError::new(
            "RESOURCE_LIMIT",
            "checkpoint state exceeds the bounded first-slice size",
        ));
    }
    Ok(bytes)
}

pub(crate) fn restore(
    plan: &ExecutionPlan,
    processors: &mut [Box<dyn Processor>],
    bytes: &[u8],
    expected_frame: usize,
) -> Result<()> {
    if bytes.len() > MAX_CHECKPOINT_STATE_BYTES {
        return Err(EngineError::new(
            "INVALID_CHECKPOINT",
            "checkpoint state exceeds the bounded first-slice size",
        ));
    }
    if processors.len() != plan.nodes.len() {
        return Err(EngineError::new(
            "INVALID_CHECKPOINT",
            "checkpoint processor plan extent is incompatible",
        ));
    }
    let state: CheckpointState = serde_json::from_slice(bytes).map_err(|_| {
        EngineError::new("INVALID_CHECKPOINT", "checkpoint state JSON is malformed")
    })?;
    if state.version != "1" || state.frame != expected_frame {
        return Err(EngineError::new(
            "INVALID_CHECKPOINT",
            "checkpoint state version or frame is incompatible",
        ));
    }
    let timings = crate::dsp::graph_timing::plan_timings(plan)?;
    let checkpointable_indices = plan
        .nodes
        .iter()
        .enumerate()
        .filter(|(index, _)| timings[*index].inner_stateful || timings[*index].alignment_stateful)
        .map(|(index, _)| index)
        .collect::<Vec<_>>();
    let expected_nodes = checkpointable_indices
        .iter()
        .map(|index| plan.nodes[*index].ir.structural_hash.as_str())
        .collect::<Vec<_>>();
    if state
        .processors
        .iter()
        .map(|processor| processor.node_structural_hash.as_str())
        .collect::<Vec<_>>()
        != expected_nodes
    {
        return Err(EngineError::new(
            "INVALID_CHECKPOINT",
            "checkpoint processor linkage is incompatible",
        ));
    }
    for (index, entry) in checkpointable_indices.into_iter().zip(state.processors) {
        processors[index].restore_checkpoint_at(&entry.state, expected_frame)?;
    }
    Ok(())
}

/// Graph state has a fixed topology after preparation. Reserve the longest
/// JSON scalar representation; numeric values and ring contents may change,
/// while strings, object keys and array extents are fixed by the admitted plan.
/// Null fields get a numeric allowance for fixed optional frame metadata.
/// Variable voice/allocator state uses its own explicit bound instead.
pub(crate) fn fixed_shape_state_bytes_bound(value: &Value) -> Result<usize> {
    let add = |a: usize, b: usize| {
        a.checked_add(b).ok_or_else(|| {
            EngineError::new("RESOURCE_LIMIT", "checkpoint state bound is too large")
        })
    };
    match value {
        Value::Null | Value::Number(_) => Ok(32),
        Value::Bool(_) => Ok(5),
        Value::String(_) => Ok(serde_json::to_vec(value)?.len()),
        Value::Array(values) => values.iter().try_fold(2, |total, item| {
            add(add(total, 1)?, fixed_shape_state_bytes_bound(item)?)
        }),
        Value::Object(values) => values.iter().try_fold(2, |total, (key, item)| {
            let key_bytes = serde_json::to_vec(key)?.len();
            add(
                add(add(total, key_bytes)?, 2)?,
                fixed_shape_state_bytes_bound(item)?,
            )
        }),
    }
}

/// Capture every state-bearing processor in the shared graph executor. A
/// processor returning `None` is reconstructed from its immutable plan and
/// absolute frame; every processor returning state is linked in plan order.
pub(crate) fn capture_complete_graph(
    plan: &ExecutionPlan,
    processors: &[Box<dyn Processor>],
    frame: usize,
) -> Result<Vec<u8>> {
    if processors.len() != plan.nodes.len() {
        return Err(EngineError::new(
            "INVALID_CHECKPOINT",
            "complete graph checkpoint processor extent is incompatible",
        ));
    }
    let timings = crate::dsp::graph_timing::plan_timings(plan)?;
    let mut states = Vec::new();
    for ((node, processor), timing) in plan.nodes.iter().zip(processors).zip(&timings) {
        match (
            timing.inner_stateful || timing.alignment_stateful,
            processor.checkpoint_at(frame)?,
        ) {
            (true, Some(state)) => states.push(ProcessorCheckpoint {
                node_structural_hash: node.ir.structural_hash.clone(),
                state,
            }),
            (true, None) => {
                return Err(EngineError::new(
                    "INVALID_CHECKPOINT",
                    format!("{} complete processor state is unavailable", node.ir.kind),
                ));
            }
            (false, None) => {}
            (false, Some(_)) => {
                return Err(EngineError::new(
                    "INVALID_CHECKPOINT",
                    format!("{} complete processor state is not admitted", node.ir.kind),
                ));
            }
        }
    }
    let bytes = format!(
        "{}\n",
        canonical_json(&serde_json::to_value(CompleteGraphCheckpointState {
            version: "session-graph-v1".into(),
            frame,
            processors: states,
        })?)?
    )
    .into_bytes();
    if bytes.len() > MAX_CHECKPOINT_STATE_BYTES {
        return Err(EngineError::new(
            "RESOURCE_LIMIT",
            "complete graph checkpoint state exceeds 16 MiB",
        ));
    }
    Ok(bytes)
}

/// Restore into a freshly prepared shared graph executor. Callers keep this
/// atomic by discarding the fresh executor on any error and installing it only
/// after the complete ordered state has validated.
pub(crate) fn restore_complete_graph(
    plan: &ExecutionPlan,
    processors: &mut [Box<dyn Processor>],
    bytes: &[u8],
    expected_frame: usize,
) -> Result<()> {
    if bytes.len() > MAX_CHECKPOINT_STATE_BYTES || processors.len() != plan.nodes.len() {
        return Err(EngineError::new(
            "INVALID_CHECKPOINT",
            "complete graph checkpoint size or processor extent is incompatible",
        ));
    }
    let state: CompleteGraphCheckpointState = serde_json::from_slice(bytes).map_err(|_| {
        EngineError::new(
            "INVALID_CHECKPOINT",
            "complete graph checkpoint JSON is malformed",
        )
    })?;
    if state.version != "session-graph-v1" || state.frame != expected_frame {
        return Err(EngineError::new(
            "INVALID_CHECKPOINT",
            "complete graph checkpoint version or frame is incompatible",
        ));
    }
    let timings = crate::dsp::graph_timing::plan_timings(plan)?;
    let checkpointable = plan
        .nodes
        .iter()
        .enumerate()
        .filter(|(index, _)| timings[*index].inner_stateful || timings[*index].alignment_stateful)
        .map(|(index, node)| (index, node.ir.structural_hash.as_str()))
        .collect::<Vec<_>>();
    if state
        .processors
        .iter()
        .map(|entry| entry.node_structural_hash.as_str())
        .collect::<Vec<_>>()
        != checkpointable
            .iter()
            .map(|(_, hash)| *hash)
            .collect::<Vec<_>>()
    {
        return Err(EngineError::new(
            "INVALID_CHECKPOINT",
            "complete graph checkpoint processor linkage is incompatible",
        ));
    }
    for ((index, _), entry) in checkpointable.into_iter().zip(state.processors) {
        processors[index].restore_checkpoint_at(&entry.state, expected_frame)?;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn session_identity(
    project_hash: &str,
    source_kind: &str,
    target_structural_hash: &str,
    frame: usize,
    sample_rate: u32,
    seed: i64,
    playback_mode: &str,
    playback_profile: &str,
    schema: &str,
    engine_profile_hash: &str,
) -> Value {
    json!({
        "checkpointIdentityVersion": "4",
        "kind": "complete-dev-source-session",
        "projectHash": project_hash,
        "sourceKind": source_kind,
        "target": "master",
        "targetStructuralHash": target_structural_hash,
        "frame": frame,
        "sampleRate": sample_rate,
        "seed": seed,
        "playbackMode": playback_mode,
        "playbackProfile": playback_profile,
        "schemaVersion": schema,
        "engineProfileHash": engine_profile_hash,
    })
}

pub(crate) fn capture_effect(
    effect_structural_hash: &str,
    state: Value,
    frame: usize,
) -> Result<Vec<u8>> {
    let bytes = format!(
        "{}\n",
        canonical_json(&serde_json::to_value(EffectCheckpointState {
            version: "1".into(),
            frame,
            effect_structural_hash: effect_structural_hash.into(),
            state,
        })?)?
    )
    .into_bytes();
    if bytes.len() > MAX_CHECKPOINT_STATE_BYTES {
        return Err(EngineError::new(
            "RESOURCE_LIMIT",
            "checkpoint state exceeds the bounded first-slice size",
        ));
    }
    Ok(bytes)
}

pub(crate) fn restore_effect(
    bytes: &[u8],
    expected_effect_structural_hash: &str,
    expected_frame: usize,
) -> Result<Value> {
    if bytes.len() > MAX_CHECKPOINT_STATE_BYTES {
        return Err(EngineError::new(
            "INVALID_CHECKPOINT",
            "checkpoint state exceeds the bounded first-slice size",
        ));
    }
    let state: EffectCheckpointState = serde_json::from_slice(bytes).map_err(|_| {
        EngineError::new("INVALID_CHECKPOINT", "checkpoint state JSON is malformed")
    })?;
    if state.version != "1"
        || state.frame != expected_frame
        || state.effect_structural_hash != expected_effect_structural_hash
    {
        return Err(EngineError::new(
            "INVALID_CHECKPOINT",
            "effect checkpoint version, frame, or linkage is incompatible",
        ));
    }
    Ok(state.state)
}

pub(crate) fn object(
    identity: &Value,
    checkpoint_hash: &str,
    state: Vec<u8>,
) -> Result<CheckpointObject> {
    let state_hash = sha256_prefixed(&state);
    let manifest = json!({
        "schemaVersion": "1",
        "kind": "checkpoint",
        "checkpointIdentity": identity,
        "checkpointHash": checkpoint_hash,
        "stateHash": state_hash,
        "stateBytes": state.len(),
    });
    Ok(CheckpointObject {
        state,
        manifest: format!("{}\n", canonical_json(&manifest)?).into_bytes(),
    })
}

pub(crate) fn validate_object(
    object: &CheckpointObject,
    identity: &Value,
    checkpoint_hash: &str,
) -> std::result::Result<(), String> {
    if object.state.len() > MAX_CHECKPOINT_STATE_BYTES {
        return Err("checkpoint state exceeds the bounded first-slice size".into());
    }
    let expected = self::object(identity, checkpoint_hash, object.state.clone())
        .map_err(|error| format!("{}: {}", error.code, error.message))?;
    if object.manifest != expected.manifest {
        return Err("checkpoint manifest does not match its identity or state".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dsp::{factory, runtime};
    use crate::ir::load::load_project;
    use crate::ir::plan::compile_plan;
    use serde_json::json;
    use std::path::PathBuf;

    fn fixture(name: &str) -> (crate::ir::types::ProjectIr, ExecutionPlan) {
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures")
            .join(name);
        let (project, _, _) = load_project(&path).unwrap();
        let graph = &project.dsp_graphs["main"];
        let plan = compile_plan(graph, &graph.root).unwrap();
        (project, plan)
    }

    fn processors(plan: &ExecutionPlan) -> Vec<Box<dyn Processor>> {
        plan.nodes
            .iter()
            .map(|node| factory::create(&node.ir, 48_000, 0, None).unwrap())
            .collect()
    }

    #[test]
    fn fixed_graph_state_bound_covers_changing_numeric_extremes() {
        let shape = json!({"kind":"fixed\"\n", "frames":0, "bits":[0,0], "samples":[0.0,0.0,0.0], "initialized":true, "optionalFrame":null});
        let bound = fixed_shape_state_bytes_bound(&shape).unwrap();
        for value in [
            f64::MIN,
            f64::MAX,
            f64::from_bits(1),
            -f64::from_bits(1),
            -0.0,
            1e-300,
        ] {
            let changed = json!({"kind":"fixed\"\n", "frames":u64::MAX, "bits":[u64::MAX,u64::MAX], "samples":[value,value,value], "initialized":false, "optionalFrame":u64::MAX});
            assert!(canonical_json(&changed).unwrap().len() <= bound);
        }
    }

    #[test]
    fn delay_state_round_trips_and_rejects_forged_shape_frame_and_extent() {
        let _counter = runtime::EXECUTED_FRAMES_TEST_LOCK.lock().unwrap();
        let (_, plan) = fixture("checkpoint-delay-project.ir.json");
        let (_, original) =
            runtime::execute_from(&plan, processors(&plan), 48_000, 0, 48_000, 144_000).unwrap();
        let bytes = capture(&plan, &original, 48_000).unwrap();
        let mut restored = processors(&plan);
        restore(&plan, &mut restored, &bytes, 48_000).unwrap();

        let mut wrong_frame: Value = serde_json::from_slice(&bytes).unwrap();
        wrong_frame["frame"] = json!(47_999);
        assert_eq!(
            restore(
                &plan,
                &mut processors(&plan),
                &serde_json::to_vec(&wrong_frame).unwrap(),
                48_000,
            )
            .unwrap_err()
            .code,
            "INVALID_CHECKPOINT"
        );

        let mut wrong_state_version: Value = serde_json::from_slice(&bytes).unwrap();
        wrong_state_version["version"] = json!("2");
        assert_eq!(
            restore(
                &plan,
                &mut processors(&plan),
                &serde_json::to_vec(&wrong_state_version).unwrap(),
                48_000,
            )
            .unwrap_err()
            .code,
            "INVALID_CHECKPOINT"
        );

        let mut wrong_kind: Value = serde_json::from_slice(&bytes).unwrap();
        wrong_kind["processors"][0]["state"]["kind"] = json!("delay-v2");
        assert_eq!(
            restore(
                &plan,
                &mut processors(&plan),
                &serde_json::to_vec(&wrong_kind).unwrap(),
                48_000,
            )
            .unwrap_err()
            .code,
            "INVALID_CHECKPOINT"
        );

        let mut non_finite_encoding: Value = serde_json::from_slice(&bytes).unwrap();
        non_finite_encoding["processors"][0]["state"]["dampL"] = Value::Null;
        assert_eq!(
            restore(
                &plan,
                &mut processors(&plan),
                &serde_json::to_vec(&non_finite_encoding).unwrap(),
                48_000,
            )
            .unwrap_err()
            .code,
            "INVALID_CHECKPOINT"
        );

        let mut wrong_extent: Value = serde_json::from_slice(&bytes).unwrap();
        wrong_extent["processors"][0]["state"]["left"] = json!([]);
        assert_eq!(
            restore(
                &plan,
                &mut processors(&plan),
                &serde_json::to_vec(&wrong_extent).unwrap(),
                48_000,
            )
            .unwrap_err()
            .code,
            "INVALID_CHECKPOINT"
        );

        let mut extra_bytes = bytes.clone();
        extra_bytes.push(b'x');
        assert_eq!(
            restore(&plan, &mut processors(&plan), &extra_bytes, 48_000)
                .unwrap_err()
                .code,
            "INVALID_CHECKPOINT"
        );

        let mut extra: Value = serde_json::from_slice(&bytes).unwrap();
        extra
            .as_object_mut()
            .unwrap()
            .insert("extra".into(), json!(true));
        assert_eq!(
            restore(
                &plan,
                &mut processors(&plan),
                &serde_json::to_vec(&extra).unwrap(),
                48_000,
            )
            .unwrap_err()
            .code,
            "INVALID_CHECKPOINT"
        );

        assert_eq!(
            restore(
                &plan,
                &mut processors(&plan),
                &bytes[..bytes.len() / 2],
                48_000,
            )
            .unwrap_err()
            .code,
            "INVALID_CHECKPOINT"
        );

        let mut wrong_linkage: Value = serde_json::from_slice(&bytes).unwrap();
        wrong_linkage["processors"][0]["nodeStructuralHash"] =
            json!("sha256:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff");
        assert_eq!(
            restore(
                &plan,
                &mut processors(&plan),
                &serde_json::to_vec(&wrong_linkage).unwrap(),
                48_000,
            )
            .unwrap_err()
            .code,
            "INVALID_CHECKPOINT"
        );

        let identity = identity(
            &plan.nodes.last().unwrap().ir.structural_hash,
            48_000,
            48_000,
            0,
            "2.20",
            "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        );
        let checkpoint_hash = hash(&identity).unwrap();
        let object = object(&identity, &checkpoint_hash, bytes.clone()).unwrap();
        validate_object(&object, &identity, &checkpoint_hash).unwrap();

        let mut wrong_identity = identity.clone();
        wrong_identity["schemaVersion"] = json!("2.19");
        assert!(validate_object(&object, &wrong_identity, &checkpoint_hash).is_err());
        let mut wrong_profile = identity.clone();
        wrong_profile["engineProfileHash"] =
            json!("sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
        assert!(validate_object(&object, &wrong_profile, &checkpoint_hash).is_err());
        let mut wrong_version = identity.clone();
        wrong_version["checkpointIdentityVersion"] = json!("2");
        assert!(validate_object(&object, &wrong_version, &checkpoint_hash).is_err());
        assert!(
            validate_object(
                &object,
                &identity,
                "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
            )
            .is_err()
        );
    }

    #[test]
    fn generated_processor_state_round_trips_exactly_and_rejects_each_invalid_domain() {
        let _counter = runtime::EXECUTED_FRAMES_TEST_LOCK.lock().unwrap();
        let (_, plan) = fixture("checkpoint-generated-project.ir.json");
        let full = runtime::execute(&plan, processors(&plan), 48_000, 72_000, 144_000).unwrap();
        let (_, at_checkpoint) =
            runtime::execute_from(&plan, processors(&plan), 48_000, 0, 48_000, 144_000).unwrap();
        let bytes = capture(&plan, &at_checkpoint, 48_000).unwrap();
        let mut restored = processors(&plan);
        restore(&plan, &mut restored, &bytes, 48_000).unwrap();
        let suffix = runtime::execute_from(&plan, restored, 48_000, 48_000, 24_000, 144_000)
            .unwrap()
            .0;
        assert_eq!(suffix.data[0], full.data[0][48_000..]);
        assert_eq!(suffix.data[1], full.data[1][48_000..]);

        let state: Value = serde_json::from_slice(&bytes).unwrap();
        let state_kinds = state["processors"]
            .as_array()
            .unwrap()
            .iter()
            .map(|processor| processor["state"]["kind"].as_str().unwrap())
            .collect::<Vec<_>>();
        assert_eq!(
            state_kinds,
            [
                "oscillator-v2",
                "noise-v1",
                "impulse-v1",
                "svf12-v1",
                "delay-v1",
            ]
        );

        let identity = identity(
            &plan.nodes[plan.root_index].ir.structural_hash,
            48_000,
            48_000,
            0,
            "2.20",
            "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        );
        let checkpoint_hash = hash(&identity).unwrap();
        let reject = |forged: Value| {
            let bytes = serde_json::to_vec(&forged).unwrap();
            let object = object(&identity, &checkpoint_hash, bytes.clone()).unwrap();
            validate_object(&object, &identity, &checkpoint_hash).unwrap();
            assert_eq!(
                restore(&plan, &mut processors(&plan), &bytes, 48_000)
                    .unwrap_err()
                    .code,
                "INVALID_CHECKPOINT"
            );
        };
        let processor_index = |kind: &str| {
            state["processors"]
                .as_array()
                .unwrap()
                .iter()
                .position(|processor| processor["state"]["kind"] == kind)
                .unwrap()
        };

        let oscillator = processor_index("oscillator-v2");
        let mut forged = state.clone();
        forged["processors"][oscillator]["state"]["phaseBits"] = json!(1.0_f64.to_bits());
        reject(forged);

        let noise = processor_index("noise-v1");
        let mut forged = state.clone();
        forged["processors"][noise]["state"]["state"] = json!(0);
        reject(forged);

        let impulse = processor_index("impulse-v1");
        let mut forged = state.clone();
        forged["processors"][impulse]["state"]["fired"] = json!(false);
        reject(forged);

        let filter = processor_index("svf12-v1");
        let mut forged = state.clone();
        forged["processors"][filter]["state"]["lowL"] = Value::Null;
        reject(forged);

        for index in 0..state["processors"].as_array().unwrap().len() {
            let mut wrong_kind = state.clone();
            wrong_kind["processors"][index]["state"]["kind"] = json!("forged-v1");
            reject(wrong_kind);

            let mut extra = state.clone();
            extra["processors"][index]["state"]
                .as_object_mut()
                .unwrap()
                .insert("extra".into(), json!(true));
            reject(extra);
        }
    }

    #[test]
    fn effect_envelope_binds_frame_linkage_identity_and_state_bytes() {
        let identity = effect_identity(
            "delay-effect",
            "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            48_000,
            48_000,
            7,
            "2.20",
            "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
        );
        let checkpoint_hash = hash(&identity).unwrap();
        let mut eq_identity = identity.clone();
        eq_identity["processorKind"] = json!("eq-effect");
        assert_ne!(hash(&eq_identity).unwrap(), checkpoint_hash);
        let bytes = capture_effect(
            "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            json!({ "kind": "delay-effect", "version": "1" }),
            48_000,
        )
        .unwrap();
        let state = restore_effect(
            &bytes,
            "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            48_000,
        )
        .unwrap();
        assert_eq!(state["kind"], "delay-effect");
        let object = object(&identity, &checkpoint_hash, bytes.clone()).unwrap();
        validate_object(&object, &identity, &checkpoint_hash).unwrap();

        assert_eq!(
            restore_effect(
                &bytes,
                "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
                48_000,
            )
            .unwrap_err()
            .code,
            "INVALID_CHECKPOINT"
        );
        assert_eq!(
            restore_effect(
                &bytes,
                "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                47_999,
            )
            .unwrap_err()
            .code,
            "INVALID_CHECKPOINT"
        );
        let mut wrong_version: Value = serde_json::from_slice(&bytes).unwrap();
        wrong_version["version"] = json!("2");
        assert_eq!(
            restore_effect(
                &serde_json::to_vec(&wrong_version).unwrap(),
                "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                48_000,
            )
            .unwrap_err()
            .code,
            "INVALID_CHECKPOINT"
        );

        let stale_identity = effect_identity(
            "delay-effect",
            "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            48_000,
            48_000,
            7,
            "2.25",
            "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
        );
        assert!(validate_object(&object, &stale_identity, &checkpoint_hash).is_err());
        assert!(
            validate_object(
                &object,
                &identity,
                "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
            )
            .is_err()
        );
    }
}
