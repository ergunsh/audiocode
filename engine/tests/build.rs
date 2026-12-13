//! Integration tests calling `audio_engine::build` directly, without going
//! through a subprocess.

mod common;

use audio_engine::{BuildCommand, build};
use common::{fixture_path, temp_root};
use sha2::{Digest, Sha256};
use std::fs;

/// Recomputes a node's structural hash exactly as `ir::validate` does:
/// `sha256("{"inputHashes":[...],"parameters":...,"type":"..."}")`, relying
/// on `serde_json::Value`'s `Map` already being a `BTreeMap` (no
/// `preserve_order` feature is enabled), so `to_string` already emits
/// alphabetically sorted keys — the same "canonical JSON" the engine uses.
fn structural_hash(kind: &str, parameters: &serde_json::Value, input_hashes: &[String]) -> String {
    let semantic = serde_json::json!({
        "type": kind,
        "parameters": parameters,
        "inputHashes": input_hashes,
    });
    format!(
        "sha256:{:x}",
        Sha256::digest(serde_json::to_string(&semantic).unwrap())
    )
}

#[test]
fn build_project_hash_matches_typescript_canonicalization() {
    // Registry 3 deliberately changes project identity for the accepted hat defaults.
    // Graph/event fields and sine PCM remain pinned; see the tone regression
    // in `playable.rs`.
    // This fixture is the exact canonical IR the TypeScript compiler produced
    // for `standalone(sine(hz(440)).gain(dB(-6)).id("tone"), { duration: sec(0.5) })`;
    // the hash below is `compileProjectIr(...).projectHash` from that same run.
    // Native validation independently recomputing the same hash is the
    // canonical/hash parity the two implementations must maintain.
    let output = build(BuildCommand {
        ir_path: fixture_path("tone-project.ir.json"),
    })
    .expect("build should succeed");
    assert!(output.ok);
    assert_eq!(
        output.project_hash,
        "sha256:c1d64f8919480b655326d4ca8f0714282a3b85f41444cd4de72e3146a4b2c0fc"
    );
    assert!(output.diagnostics.is_empty());
    assert_eq!(output.graph_summary.nodes, 2);
    assert_eq!(output.graph_summary.buses, 1);
    assert_eq!(output.graph_summary.instruments, 0);
    assert_eq!(output.graph_summary.patterns, 0);
    assert_eq!(output.graph_summary.sections, 0);
}

fn mutated_fixture(mutate: impl FnOnce(&mut serde_json::Value)) -> std::path::PathBuf {
    let text = fs::read_to_string(fixture_path("tone-project.ir.json")).unwrap();
    let mut value: serde_json::Value = serde_json::from_str(&text).unwrap();
    mutate(&mut value);
    let root = temp_root("build-mutated");
    let path = root.join("project.ir.json");
    fs::write(&path, serde_json::to_string(&value).unwrap()).unwrap();
    path
}

/// Native validation must reject an unknown node parameter even when the
/// node carrying it is internally self-consistent — its structural hash was
/// (re)computed over the very parameter set that includes the unknown key,
/// and the one node that depends on it has its own hash updated to match.
/// This is the "TypeScript compiler is not a security boundary" case: no
/// hash mismatch masks the policy violation.
#[test]
fn build_rejects_unknown_node_parameters() {
    let path = mutated_fixture(|value| {
        let nodes = value["dspGraphs"]["main"]["nodes"].as_object_mut().unwrap();
        let mut oscillator_id = None;
        let mut new_osc_hash = None;
        for (id, node) in nodes.iter_mut() {
            if node["type"] == "oscillator" {
                node["parameters"]["unexpectedParam"] = serde_json::json!(1);
                let hash = structural_hash("oscillator", &node["parameters"], &[]);
                node["structuralHash"] = serde_json::json!(hash);
                oscillator_id = Some(id.clone());
                new_osc_hash = Some(hash);
            }
        }
        let oscillator_id = oscillator_id.unwrap();
        let new_osc_hash = new_osc_hash.unwrap();
        for node in nodes.values_mut() {
            if node["type"] == "gain" && node["inputs"][0] == oscillator_id {
                let hash = structural_hash(
                    "gain",
                    &node["parameters"],
                    std::slice::from_ref(&new_osc_hash),
                );
                node["structuralHash"] = serde_json::json!(hash);
            }
        }
    });
    let error =
        build(BuildCommand { ir_path: path }).expect_err("unknown parameter must be rejected");
    assert_eq!(error.code, "UNKNOWN_PARAM");
}

#[test]
fn build_rejects_malformed_node_references() {
    let path = mutated_fixture(|value| {
        let nodes = value["dspGraphs"]["main"]["nodes"].as_object_mut().unwrap();
        for node in nodes.values_mut() {
            if node["type"] == "gain" {
                node["inputs"] = serde_json::json!(["node-does-not-exist"]);
            }
        }
    });
    let error =
        build(BuildCommand { ir_path: path }).expect_err("dangling reference must be rejected");
    assert_eq!(error.code, "INVALID_IR");
}

#[test]
fn build_rejects_structural_hash_tampering() {
    let path = mutated_fixture(|value| {
        let nodes = value["dspGraphs"]["main"]["nodes"].as_object_mut().unwrap();
        for node in nodes.values_mut() {
            if node["type"] == "oscillator" {
                node["parameters"]["frequency"]["value"] = serde_json::json!(880);
            }
        }
    });
    let error = build(BuildCommand { ir_path: path })
        .expect_err("tampered parameters must fail hash verification");
    assert_eq!(error.code, "INVALID_IR");
}

#[test]
fn build_refuses_legacy_oscillator_profile_without_reinterpreting_old_audio() {
    let path = mutated_fixture(|value| {
        value["engineProfile"]["dspPrimitiveVersions"]["oscillator"] = serde_json::json!("1");
    });
    let error = build(BuildCommand { ir_path: path })
        .expect_err("legacy profile requires the pinned legacy renderer");
    assert_eq!(error.code, "ENGINE_PROFILE_MISMATCH");
}

#[test]
fn build_requires_current_default_registry_independently_of_sdk_migration() {
    for version in ["1", "2", "4"] {
        let path = mutated_fixture(|value| {
            value["engineProfile"]["defaultRegistryVersion"] = serde_json::json!(version);
        });
        let error = build(BuildCommand { ir_path: path }).expect_err("registry mismatch");
        assert_eq!(error.code, "ENGINE_PROFILE_MISMATCH");
    }
}

#[test]
fn build_refuses_legacy_distortion_profile_without_reinterpreting_old_audio() {
    let path = mutated_fixture(|value| {
        value["engineProfile"]["dspPrimitiveVersions"]["distortion"] = serde_json::json!("1");
    });
    let error = build(BuildCommand { ir_path: path })
        .expect_err("legacy distortion requires the pinned legacy renderer");
    assert_eq!(error.code, "ENGINE_PROFILE_MISMATCH");
}

#[test]
fn oscillator_width_and_antialias_validate_independently_of_typescript() {
    for (parameter, value, code) in [
        (
            "width",
            serde_json::json!({"unit":"hz", "value":0.5}),
            "UNIT_MISMATCH",
        ),
        (
            "width",
            serde_json::json!({"unit":"norm", "value":1.01}),
            "INVALID_UNIT_VALUE",
        ),
        ("antialias", serde_json::json!("true"), "INVALID_IR"),
    ] {
        let path = mutated_fixture(|project| {
            let nodes = project["dspGraphs"]["main"]["nodes"]
                .as_object_mut()
                .unwrap();
            let mut changed = None;
            for (id, node) in nodes.iter_mut() {
                if node["type"] == "oscillator" {
                    node["parameters"][parameter] = value.clone();
                    let hash = structural_hash("oscillator", &node["parameters"], &[]);
                    node["structuralHash"] = serde_json::json!(hash);
                    changed = Some((id.clone(), hash));
                }
            }
            let (id, hash) = changed.unwrap();
            for node in nodes.values_mut() {
                if node["type"] == "gain" && node["inputs"][0] == id {
                    node["structuralHash"] = serde_json::json!(structural_hash(
                        "gain",
                        &node["parameters"],
                        std::slice::from_ref(&hash)
                    ));
                }
            }
        });
        assert_eq!(
            build(BuildCommand { ir_path: path }).unwrap_err().code,
            code
        );
    }
}

#[test]
fn build_refuses_unversioned_or_linear_resampling_profiles() {
    for version in [None, Some("linear-v1")] {
        let path = mutated_fixture(|value| {
            let profile = value["engineProfile"].as_object_mut().unwrap();
            profile.remove("resamplerVersion");
            if let Some(version) = version {
                profile.insert("resamplerVersion".to_owned(), serde_json::json!(version));
            }
        });
        assert_eq!(
            build(BuildCommand { ir_path: path }).unwrap_err().code,
            "ENGINE_PROFILE_MISMATCH"
        );
    }
}

#[test]
fn build_refuses_the_previous_groove_compiler_profile() {
    let path = mutated_fixture(|value| {
        value["engineProfile"]["compilerVersion"] = serde_json::json!("0.1.0");
    });
    assert_eq!(
        build(BuildCommand { ir_path: path }).unwrap_err().code,
        "ENGINE_PROFILE_MISMATCH"
    );
}
