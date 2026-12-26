//! Black-box acceptance tests for the Milestone 3 playable IR bridge.

mod common;

use audio_engine::{BuildCommand, EngineError, RenderCommand, RenderOutput, build, render};
use common::{fixture_path, temp_root};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::Path;

fn chord_ir() -> Value {
    serde_json::from_slice(&fs::read(fixture_path("playable-chord.ir.json")).unwrap()).unwrap()
}

/// The ID of the one node of `kind` in `graph`. Looking a node up by its kind
/// rather than its hash-derived ID keeps a mutation test from silently becoming
/// a no-op if the fixture is regenerated: `serde_json`'s `IndexMut` inserts
/// `Null` for a missing key, so a stale ID would corrupt a different field than
/// the test intends and still "pass".
fn node_of_kind(ir: &Value, graph: &str, kind: &str) -> String {
    let nodes = ir["dspGraphs"][graph]["nodes"]
        .as_object()
        .unwrap_or_else(|| panic!("graph {graph} has no nodes"));
    let mut found: Vec<&String> = nodes
        .iter()
        .filter(|(_, node)| node["type"] == kind)
        .map(|(id, _)| id)
        .collect();
    assert_eq!(
        found.len(),
        1,
        "expected exactly one {kind} node in {graph}"
    );
    found.pop().unwrap().clone()
}

fn fixture_ir(name: &str) -> Value {
    serde_json::from_slice(&fs::read(fixture_path(name)).unwrap()).unwrap()
}

fn render_value(value: &Value, label: &str) -> Result<RenderOutput, EngineError> {
    render_value_with_seed(value, label, 0)
}

fn render_value_with_seed(
    value: &Value,
    label: &str,
    seed: i64,
) -> Result<RenderOutput, EngineError> {
    let root = temp_root(label);
    let ir_path = root.join("project.ir.json");
    let options_path = root.join("render-options.json");
    fs::write(&ir_path, serde_json::to_vec(value).unwrap()).unwrap();
    fs::write(
        &options_path,
        serde_json::to_vec(&json!({
            "range": "all",
            "quality": "preview",
            "intent": "preview",
            "seed": seed,
            "sampleRate": 48000,
            "encoding": "wav-f32",
            "tail": "truncate",
        }))
        .unwrap(),
    )
    .unwrap();
    render(RenderCommand {
        ir_path,
        target: "master".to_owned(),
        project_root: root.clone(),
        artifact_root: root,
        options_path,
    })
}

fn wav_mono(path: &Path) -> Vec<f32> {
    let bytes = fs::read(path).unwrap();
    let channels = u16::from_le_bytes(bytes[22..24].try_into().unwrap()) as usize;
    let mut offset = 12;
    loop {
        let id = &bytes[offset..offset + 4];
        let size = u32::from_le_bytes(bytes[offset + 4..offset + 8].try_into().unwrap()) as usize;
        let data_start = offset + 8;
        if id == b"data" {
            return (0..size / (channels * 4))
                .map(|frame| {
                    let start = data_start + frame * channels * 4;
                    f32::from_le_bytes(bytes[start..start + 4].try_into().unwrap())
                })
                .collect();
        }
        offset = data_start + size + size % 2;
    }
}

fn events_mut(value: &mut Value) -> &mut Vec<Value> {
    value["patterns"]
        .as_object_mut()
        .unwrap()
        .values_mut()
        .next()
        .unwrap()["events"]
        .as_array_mut()
        .unwrap()
}

fn rms(samples: &[f32]) -> f32 {
    (samples.iter().map(|sample| sample * sample).sum::<f32>() / samples.len() as f32).sqrt()
}

fn canonical_value(value: &Value) -> Value {
    match value {
        Value::Object(object) => {
            let mut entries = object.iter().collect::<Vec<_>>();
            entries.sort_unstable_by_key(|(key, _)| *key);
            let mut normalized = Map::new();
            for (key, value) in entries {
                normalized.insert(key.clone(), canonical_value(value));
            }
            Value::Object(normalized)
        }
        Value::Array(values) => Value::Array(values.iter().map(canonical_value).collect()),
        _ => value.clone(),
    }
}

fn structural_hash(kind: &str, parameters: Value, input_hashes: Vec<String>) -> String {
    let semantic = json!({ "type": kind, "parameters": parameters, "inputHashes": input_hashes });
    let canonical = serde_json::to_string(&canonical_value(&semantic)).unwrap();
    format!("sha256:{:x}", Sha256::digest(canonical.as_bytes()))
}

fn control_hash(
    kind: &str,
    unit: &str,
    scope: &str,
    parameters: Value,
    input_hashes: Vec<String>,
) -> String {
    let semantic = json!({
        "type": kind,
        "unit": unit,
        "scope": scope,
        "parameters": parameters,
        "inputHashes": input_hashes,
    });
    let canonical = serde_json::to_string(&canonical_value(&semantic)).unwrap();
    format!("sha256:{:x}", Sha256::digest(canonical.as_bytes()))
}

#[test]
fn playable_build_resolves_the_graph_referenced_by_the_main_bus() {
    let root = temp_root("playable-build");
    let ir_path = root.join("project.ir.json");
    fs::write(&ir_path, serde_json::to_vec(&chord_ir()).unwrap()).unwrap();
    let output = build(BuildCommand { ir_path }).expect("playable IR should build");
    assert!(output.ok);
    assert_eq!(output.graph_summary.nodes, 2);
    assert_eq!(output.graph_summary.instruments, 1);
}

#[test]
fn playable_chord_is_deterministic_non_silent_and_polyphonic() {
    let chord = chord_ir();
    let first = render_value(&chord, "playable-chord-a").expect("chord should render");
    let second = render_value(&chord, "playable-chord-b").expect("chord should render again");
    assert_eq!(first.native_pcm_hash, second.native_pcm_hash);

    let chord_pcm = wav_mono(&first.path);
    assert!(chord_pcm.iter().any(|sample| sample.abs() > 1.0e-4));

    let mut single = chord_ir();
    events_mut(&mut single).truncate(1);
    let single_pcm = wav_mono(&render_value(&single, "playable-single").unwrap().path);
    assert_ne!(
        chord_pcm, single_pcm,
        "three note frequencies must reach PCM"
    );
    assert!(
        rms(&chord_pcm[..12_000]) > rms(&single_pcm[..12_000]) * 1.25,
        "simultaneous notes must be rendered as independent summed voices"
    );
}

#[test]
fn instrument_materialization_renders_one_note_with_exact_noteoff_and_tail() {
    let frozen = fixture_ir("instrument-materialization-project.ir.json");
    let first = render_value_with_seed(&frozen, "instrument-materialization-a", 17).unwrap();
    let second = render_value_with_seed(&frozen, "instrument-materialization-b", 17).unwrap();
    assert_eq!(first.native_pcm_hash, second.native_pcm_hash);

    let pcm = wav_mono(&first.path);
    assert_eq!(pcm.len(), 5_760, "80 ms source plus 40 ms tail at 48 kHz");
    assert!(pcm[..3_840].iter().any(|sample| sample.abs() > 1.0e-4));
    assert!(
        pcm[3_840..].iter().any(|sample| sample.abs() > 1.0e-4),
        "NoteOff at frame 3840 must enter the declared release tail"
    );
    assert!(pcm.iter().all(|sample| sample.is_finite()));
}

#[test]
fn playable_note_content_changes_both_pcm_and_render_identity() {
    let original = chord_ir();
    let original_output = render_value(&original, "playable-identity-original").unwrap();
    let mut changed = chord_ir();
    events_mut(&mut changed)[0]["pitch"] = json!({ "midi": 61, "frequencyHz": 277.1826309768721 });
    let changed_output = render_value(&changed, "playable-identity-changed").unwrap();
    assert_ne!(
        original_output.native_pcm_hash,
        changed_output.native_pcm_hash
    );
    assert_ne!(original_output.render_hash, changed_output.render_hash);
}

#[test]
fn seeded_percussion_is_deterministic_per_seed_and_changes_with_seed() {
    let hat = fixture_ir("playable-hat.ir.json");
    let first = render_value_with_seed(&hat, "playable-hat-seed-a", 17).unwrap();
    let second = render_value_with_seed(&hat, "playable-hat-seed-b", 17).unwrap();
    assert_eq!(first.native_pcm_hash, second.native_pcm_hash);
    assert_eq!(first.render_hash, second.render_hash);
    let changed = render_value_with_seed(&hat, "playable-hat-seed-c", 18).unwrap();
    assert_ne!(first.native_pcm_hash, changed.native_pcm_hash);
    assert_ne!(first.render_hash, changed.render_hash);
}

#[test]
fn playable_manifest_advertises_voice_primitives_and_hat_pcm_is_finite() {
    let output = render_value(&fixture_ir("playable-hat.ir.json"), "playable-hat-render").unwrap();
    let manifest: Value = serde_json::from_slice(&fs::read(output.manifest_path).unwrap()).unwrap();
    let primitives = &manifest["engineProfile"]["dspPrimitiveVersions"];
    assert_eq!(primitives["impulse"], "1");
    assert_eq!(primitives["saturate"], "4");
    assert_eq!(primitives["voiceEnvelope"], "2");
    assert_eq!(primitives["voiceGate"], "5");

    let pcm = wav_mono(&output.path);
    assert!(pcm.iter().all(|sample| sample.is_finite()));
    assert!(pcm.iter().any(|sample| sample.abs() > 1.0e-4));
}

#[test]
fn legacy_tone_fixture_pcm_and_encoding_hashes_do_not_regress() {
    let output = render_value(
        &fixture_ir("tone-project.ir.json"),
        "legacy-tone-regression",
    )
    .unwrap();
    // Native trigonometric rounding varies between libc implementations.
    // Keep an exact pair for the Linux glibc reference on both supported CPUs.
    let (native, encoded) = if cfg!(all(
        target_os = "linux",
        any(target_arch = "x86_64", target_arch = "aarch64"),
        target_env = "gnu"
    )) {
        (
            "sha256:35a14c623a3217a279beca258e3b84c3788c935fb6ba6ac41cdac47639c0fe24",
            "sha256:b3f14a1375e7c3df6506ca81fd37bd0c79064608490a5d946289ea662a49c69a",
        )
    } else {
        (
            "sha256:f38c6d921ae23c310cea4cb5090654af768797749b14f9cc2180e2399c1057f1",
            "sha256:0e078549b586eb3c6fff441f63fc915f140cf8469ccc7794ce476556a860fd0e",
        )
    };
    assert_eq!(output.native_pcm_hash, native);
    assert_eq!(output.encoded_file_hash, encoded);
}

#[test]
fn zero_gate_is_silent_and_nonzero_gate_stops_at_its_exact_noteoff_frame() {
    let mut silent = chord_ir();
    for event in events_mut(&mut silent) {
        event["gate"] = json!(0.0);
    }
    let silent_pcm = wav_mono(&render_value(&silent, "playable-zero-gate").unwrap().path);
    assert!(silent_pcm.iter().all(|sample| *sample == 0.0));

    let mut gated = chord_ir();
    for event in events_mut(&mut gated) {
        event["gate"] = json!(0.5);
    }
    let gated_pcm = wav_mono(&render_value(&gated, "playable-gated-off").unwrap().path);
    // One beat at 120 BPM is 24,000 frames; gate 0.5 ends at frame 12,000.
    assert!(
        gated_pcm[1_000..12_000]
            .iter()
            .any(|sample| sample.abs() > 1.0e-4)
    );
    assert!(gated_pcm[12_000..].iter().all(|sample| *sample == 0.0));
}

#[test]
fn oldest_stealing_is_deterministic_and_none_reports_overflow() {
    let mut oldest = chord_ir();
    oldest["instruments"]["synth"]["maxVoices"] = json!(1);
    let first = render_value(&oldest, "playable-oldest-a").unwrap();
    let second = render_value(&oldest, "playable-oldest-b").unwrap();
    assert_eq!(first.native_pcm_hash, second.native_pcm_hash);
    assert!(
        wav_mono(&first.path)
            .iter()
            .any(|sample| sample.abs() > 1.0e-4)
    );

    let mut none = oldest;
    none["instruments"]["synth"]["steal"] = json!("none");
    let error = render_value(&none, "playable-overflow-none").unwrap_err();
    assert_eq!(error.code, "VOICE_OVERFLOW");
}

#[test]
fn malformed_pattern_and_voice_template_boundaries_are_rejected() {
    let mut occurrence = chord_ir();
    let events = events_mut(&mut occurrence);
    // Same-pitch simultaneous occurrences must be strictly source-call ordered.
    events[0]["occurrenceIndex"] = json!(1);
    events[1]["pitch"] = json!({ "midi": 60, "frequencyHz": 261.6255653005986 });
    events[1]["occurrenceIndex"] = json!(0);
    assert_eq!(
        render_value(&occurrence, "playable-bad-occurrence")
            .unwrap_err()
            .code,
        "INVALID_IR"
    );

    let mut rational = chord_ir();
    events_mut(&mut rational)[0]["duration"] = json!({ "numerator": "2", "denominator": "4" });
    assert_eq!(
        render_value(&rational, "playable-unreduced-rational")
            .unwrap_err()
            .code,
        "INVALID_IR"
    );

    let mut articulation = chord_ir();
    events_mut(&mut articulation)[0]["articulation"] = json!("not-declared");
    assert_eq!(
        render_value(&articulation, "playable-unknown-articulation")
            .unwrap_err()
            .code,
        "UNKNOWN_ARTICULATION"
    );

    let mut control = chord_ir();
    let oscillator_id = node_of_kind(&control, "instrument-synth", "oscillator");
    let gate_id = node_of_kind(&control, "instrument-synth", "voice-gate");
    let frequency = &mut control["dspGraphs"]["instrument-synth"]["nodes"][&oscillator_id]["parameters"]
        ["frequency"]["control"];
    frequency["type"] = json!("not-a-control");
    frequency["structuralHash"] = json!(control_hash(
        "not-a-control",
        frequency["unit"].as_str().unwrap(),
        frequency["scope"].as_str().unwrap(),
        frequency["parameters"].clone(),
        vec![],
    ));
    let oscillator = &mut control["dspGraphs"]["instrument-synth"]["nodes"][&oscillator_id];
    let oscillator_hash = structural_hash("oscillator", oscillator["parameters"].clone(), vec![]);
    oscillator["structuralHash"] = json!(oscillator_hash.clone());
    let gate = &mut control["dspGraphs"]["instrument-synth"]["nodes"][&gate_id];
    gate["structuralHash"] = json!(structural_hash(
        "voice-gate",
        gate["parameters"].clone(),
        vec![oscillator_hash],
    ));
    assert_eq!(
        render_value(&control, "playable-invalid-control")
            .unwrap_err()
            .code,
        "INVALID_CONTROL"
    );
}

/// Two independent layers: a pad sustained across beats 0-2, and a hit on beat
/// one. `playable-layer-pad` and `playable-layer-hit` are the same two layers
/// alone, generated from the same definitions.
fn two_layer_ir() -> Value {
    fixture_ir("playable-layers.ir.json")
}

fn peak(output: &RenderOutput) -> f64 {
    let bytes = fs::read(&output.path).unwrap();
    let mut maximum = 0.0_f64;
    for chunk in bytes[44..].chunks_exact(4) {
        let sample = f32::from_le_bytes(chunk.try_into().unwrap()) as f64;
        if sample.abs() > maximum {
            maximum = sample.abs();
        }
    }
    maximum
}

#[test]
fn layers_sum_and_are_not_merely_one_layer() {
    let merged = two_layer_ir();
    let both = render_value(&merged, "playable-layers-both").expect("two layers should render");
    let chord = render_value(
        &fixture_ir("playable-layer-pad.ir.json"),
        "playable-layers-pad",
    )
    .unwrap();
    let hat = render_value(
        &fixture_ir("playable-layer-hit.ir.json"),
        "playable-layers-hit",
    )
    .unwrap();

    // The summed render must differ from either layer alone, and must be at
    // least as loud as the louder of them -- a render that silently dropped a
    // layer would equal one of these.
    assert_ne!(both.native_pcm_hash, chord.native_pcm_hash);
    assert_ne!(both.native_pcm_hash, hat.native_pcm_hash);
    let combined = peak(&both);
    assert!(combined.is_finite() && combined > 0.0);
    assert!(combined >= peak(&chord).max(peak(&hat)) - 1.0e-6);

    // Layering is deterministic like every other render.
    let again = render_value(&merged, "playable-layers-again").unwrap();
    assert_eq!(both.native_pcm_hash, again.native_pcm_hash);
}

#[test]
fn layer_ordering_and_duplicate_layers_are_rejected() {
    let mut unsorted = two_layer_ir();
    let sources = unsorted["standalone"]["playable"]["sources"]
        .as_array_mut()
        .unwrap();
    sources.swap(0, 1);
    assert_eq!(
        render_value(&unsorted, "playable-layers-unsorted")
            .unwrap_err()
            .code,
        "UNROUTED_ARRANGEMENT_LAYER"
    );

    // The same pattern twice would emit each note ID twice, so one NoteOff
    // would terminate both voices.
    let mut duplicate = chord_ir();
    let first = duplicate["standalone"]["playable"]["sources"][0].clone();
    duplicate["standalone"]["playable"]["sources"] = json!([first.clone(), first]);
    assert_eq!(
        render_value(&duplicate, "playable-layers-duplicate")
            .unwrap_err()
            .code,
        "UNROUTED_ARRANGEMENT_LAYER"
    );

    let mut empty = chord_ir();
    empty["standalone"]["playable"]["sources"] = json!([]);
    assert_eq!(
        render_value(&empty, "playable-layers-empty")
            .unwrap_err()
            .code,
        "UNROUTED_ARRANGEMENT_LAYER"
    );

    // A layer naming an instrument the project does not carry.
    let mut dangling = chord_ir();
    dangling["standalone"]["playable"]["sources"][0]["instrument"] = json!("absent");
    assert_eq!(
        render_value(&dangling, "playable-layers-dangling")
            .unwrap_err()
            .code,
        "INVALID_IR"
    );
}

#[test]
fn a_layered_build_reports_every_instrument_pattern_and_node() {
    let merged = two_layer_ir();
    let root = temp_root("playable-layers-build");
    let ir_path = root.join("project.ir.json");
    fs::write(&ir_path, serde_json::to_vec(&merged).unwrap()).unwrap();
    let output = build(BuildCommand { ir_path }).expect("layered build should succeed");
    assert_eq!(output.graph_summary.instruments, 2);
    assert_eq!(output.graph_summary.patterns, 2);
    let chord_nodes = chord_ir()["dspGraphs"]["instrument-synth"]["nodes"]
        .as_object()
        .unwrap()
        .len();
    // Node counts sum across layers rather than reporting only the bus graph.
    assert!(output.graph_summary.nodes > chord_nodes);
}

/// The given fixture with each layer in its own group instead of a shared one.
/// A choke group is instrument metadata rather than graph structure, so this
/// needs no rehashing.
fn separate_choke_groups(name: &str) -> Value {
    let mut ir = fixture_ir(name);
    let keys: Vec<String> = ir["instruments"]
        .as_object()
        .unwrap()
        .keys()
        .cloned()
        .collect();
    for (index, key) in keys.iter().enumerate() {
        ir["instruments"][key]["chokeGroup"] = json!(format!("group-{index}"));
    }
    ir
}

#[test]
fn a_choke_group_reaches_across_layers() {
    // The fixture's two layers share a group, and its second layer starts a
    // beat after the first, so that NoteOn lands while the first is sounding.
    let shared = render_value(
        &fixture_ir("playable-choke.ir.json"),
        "playable-choke-shared",
    )
    .expect("shared choke group should render");
    let separate = render_value(
        &separate_choke_groups("playable-choke.ir.json"),
        "playable-choke-separate",
    )
    .expect("separate choke groups should render");

    // With one shared group the later layer's NoteOn silences the first layer's
    // sounding voice; with separate groups it does not, so the renders differ
    // and the choked one cannot be louder.
    assert_ne!(shared.native_pcm_hash, separate.native_pcm_hash);
    assert!(peak(&shared) <= peak(&separate) + 1.0e-6);
}

#[test]
fn a_noteon_sharing_a_frame_with_a_noteoff_still_chokes() {
    // In `playable-same-frame` the stab layer's second note starts exactly
    // where its first ends, so that frame carries a NoteOff and a NoteOn in one
    // layer, while the bed layer sustains across it. `EventKind` orders NoteOff
    // before NoteOn, so a scan that looked only at each layer's first due event
    // would miss the NoteOn's choke group entirely.
    let shared = render_value(
        &fixture_ir("playable-same-frame.ir.json"),
        "playable-sameframe-shared",
    )
    .expect("shared choke group should render");
    let separate = render_value(
        &separate_choke_groups("playable-same-frame.ir.json"),
        "playable-sameframe-separate",
    )
    .expect("separate choke groups should render");
    assert_ne!(shared.native_pcm_hash, separate.native_pcm_hash);
    // The sustained bed is choked by the stab, so it cannot be louder.
    assert!(peak(&shared) <= peak(&separate) + 1.0e-6);
}

/// The chord fixture with an ADSR on its root voice-gate, and the matching
/// declared tail. Structural hashes are recomputed because the root node's
/// parameters change.
fn enveloped_chord_ir(attack_ms: f64, release_ms: f64) -> Value {
    let mut ir = chord_ir();
    let graph_id = "instrument-synth";
    let root = ir["dspGraphs"][graph_id]["root"]
        .as_str()
        .unwrap()
        .to_owned();
    let inputs: Vec<String> = ir["dspGraphs"][graph_id]["nodes"][&root]["inputs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|input| input.as_str().unwrap().to_owned())
        .collect();
    let input_hashes: Vec<String> = inputs
        .iter()
        .map(|input| {
            ir["dspGraphs"][graph_id]["nodes"][input]["structuralHash"]
                .as_str()
                .unwrap()
                .to_owned()
        })
        .collect();
    {
        let node = &mut ir["dspGraphs"][graph_id]["nodes"][&root];
        let parameters = json!({
            "attack": { "unit": "ms", "value": attack_ms },
            "decay": { "unit": "ms", "value": 0.0 },
            "sustain": { "unit": "norm", "value": 1.0 },
            "release": { "unit": "ms", "value": release_ms },
            "curve": "exponential",
        });
        node["parameters"]["ampEnvelope"] = json!({
            "kind": "control-v1",
            "control": {
                "type": "adsr",
                "unit": "norm",
                "scope": "voice",
                "parameters": parameters.clone(),
                "inputs": [],
                "structuralHash": control_hash("adsr", "norm", "voice", parameters, vec![]),
            },
        });
        let hash = structural_hash("voice-gate", node["parameters"].clone(), input_hashes);
        node["structuralHash"] = json!(hash);
    }
    ir["standalone"]["playable"]["tailSeconds"] = json!(release_ms / 1000.0);
    ir
}

#[test]
fn an_amp_envelope_shapes_the_voice_and_extends_the_render_by_its_release() {
    let gated = render_value(&chord_ir(), "playable-envelope-gated").unwrap();
    let shaped = render_value(&enveloped_chord_ir(40.0, 300.0), "playable-envelope-shaped")
        .expect("an enveloped voice should render");

    assert_ne!(gated.native_pcm_hash, shaped.native_pcm_hash);

    // The release lengthens the render by exactly its own duration.
    let frames = |output: &RenderOutput| (fs::read(&output.path).unwrap().len() - 44) / 8;
    let added = frames(&shaped) as i64 - frames(&gated) as i64;
    assert_eq!(added, (0.300 * 48_000.0) as i64);

    // The attack ramp means the first milliseconds are quieter than the body.
    let bytes = fs::read(&shaped.path).unwrap();
    let peak_near = |seconds: f64| {
        let centre = (seconds * 48_000.0) as usize;
        let mut maximum = 0.0_f32;
        for index in centre.saturating_sub(240)..(centre + 240).min(frames(&shaped)) {
            let offset = 44 + index * 8;
            let sample = f32::from_le_bytes(bytes[offset..offset + 4].try_into().unwrap());
            maximum = maximum.max(sample.abs());
        }
        maximum
    };
    assert!(
        peak_near(0.004) < peak_near(0.20) * 0.5,
        "the attack ramp should still be climbing 4ms in"
    );
    // And the voice is still sounding after its NoteOff, inside the release.
    assert!(peak_near(0.55) > 0.0);
}

#[test]
fn malformed_amp_envelopes_and_mismatched_tails_are_rejected() {
    let mut bad_kind = enveloped_chord_ir(10.0, 100.0);
    let graph_id = "instrument-synth";
    let root = bad_kind["dspGraphs"][graph_id]["root"]
        .as_str()
        .unwrap()
        .to_owned();
    let control = &mut bad_kind["dspGraphs"][graph_id]["nodes"][&root]["parameters"]["ampEnvelope"]
        ["control"];
    control["type"] = json!("not-a-control");
    control["structuralHash"] = json!(control_hash(
        "not-a-control",
        "norm",
        "voice",
        control["parameters"].clone(),
        vec![],
    ));
    let input_ids = bad_kind["dspGraphs"][graph_id]["nodes"][&root]["inputs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|input| input.as_str().unwrap().to_owned())
        .collect::<Vec<_>>();
    let input_hashes = input_ids
        .iter()
        .map(|input| {
            bad_kind["dspGraphs"][graph_id]["nodes"][input]["structuralHash"]
                .as_str()
                .unwrap()
                .to_owned()
        })
        .collect();
    let node = &mut bad_kind["dspGraphs"][graph_id]["nodes"][&root];
    node["structuralHash"] = json!(structural_hash(
        "voice-gate",
        node["parameters"].clone(),
        input_hashes
    ));
    assert_eq!(
        render_value(&bad_kind, "playable-envelope-bad-kind")
            .unwrap_err()
            .code,
        "INVALID_CONTROL"
    );

    let mut bad_sustain = enveloped_chord_ir(10.0, 100.0);
    bad_sustain["dspGraphs"][graph_id]["nodes"][&root]["parameters"]["ampEnvelope"]["control"]["parameters"]
        ["sustain"]["value"] = json!(4.0);
    assert_eq!(
        render_value(&bad_sustain, "playable-envelope-bad-sustain")
            .unwrap_err()
            .code,
        "INVALID_CONTROL"
    );

    // A tail longer than the declared release would silently extend the render.
    let mut lying_tail = enveloped_chord_ir(10.0, 100.0);
    lying_tail["standalone"]["playable"]["tailSeconds"] = json!(5.0);
    assert_eq!(
        render_value(&lying_tail, "playable-envelope-lying-tail")
            .unwrap_err()
            .code,
        "INVALID_IR"
    );

    // A hard-gated project must not declare a tail either.
    let mut unearned_tail = chord_ir();
    unearned_tail["standalone"]["playable"]["tailSeconds"] = json!(0.5);
    assert_eq!(
        render_value(&unearned_tail, "playable-envelope-unearned-tail")
            .unwrap_err()
            .code,
        "INVALID_IR"
    );
}

fn parameter_ir() -> Value {
    fixture_ir("playable-parameter.ir.json")
}

/// Counts rising zero crossings: on one saw pitch at one velocity it tracks
/// how far the lowpass is open, so it reads a cutoff difference straight off
/// the PCM without the test knowing anything about the filter's implementation.
fn crossings(samples: &[f32]) -> usize {
    samples
        .windows(2)
        .filter(|pair| pair[0] < 0.0 && pair[1] >= 0.0)
        .count()
}

#[test]
fn a_per_event_parameter_binding_is_what_makes_two_identical_notes_differ() {
    // The fixture is two notes of one pattern: same pitch, same velocity, same
    // instrument, same duration. Only the bound cutoff differs, so anything
    // audible between them is the binding and nothing else.
    let output = render_value(&parameter_ir(), "playable-parameter").unwrap();
    let pcm = wav_mono(&output.path);
    // One beat at 120 BPM is 24,000 frames; the notes start at beats 0 and 2.
    let first = &pcm[..24_000];
    let second = &pcm[48_000..72_000];
    assert!(pcm.iter().all(|sample| sample.is_finite()));
    assert!(rms(first) > 1.0e-4 && rms(second) > 1.0e-4);
    assert_ne!(first, second, "the bound cutoff must reach PCM");
    // Oscillator-v2 removes alias-induced extra zero crossings. Measure the
    // wanted upper harmonics directly instead of using crossing count as a
    // proxy for bandwidth. The 0.4 s settled window contains 88 A3 periods.
    let upper_ratio = |samples: &[f32]| {
        let energy = |harmonic: usize| {
            let (mut re, mut im) = (0.0, 0.0);
            for (n, value) in samples[4_800..24_000].iter().enumerate() {
                let angle = std::f64::consts::TAU * 220.0 * harmonic as f64 * n as f64 / 48_000.0;
                re += f64::from(*value) * angle.cos();
                im += f64::from(*value) * angle.sin();
            }
            re * re + im * im
        };
        (10..=30).map(energy).sum::<f64>() / energy(1)
    };
    assert!(
        upper_ratio(second) > 10.0 * upper_ratio(first),
        "the open cutoff must increase wanted 2.2–6.6 kHz energy by at least 10 dB relative to its fundamental"
    );

    // Rebinding to the same value on both events collapses the difference, so
    // the divergence really is the parameter rather than voice slot or order.
    let mut flat = parameter_ir();
    let bound = events_mut(&mut flat)[0]["parameters"].clone();
    events_mut(&mut flat)[1]["parameters"] = bound;
    let flat_pcm = wav_mono(&render_value(&flat, "playable-parameter-flat").unwrap().path);
    assert_eq!(&flat_pcm[..24_000], &flat_pcm[48_000..72_000]);
}

#[test]
fn an_unbound_parameter_falls_back_to_the_declared_default() {
    // Dropping the bindings leaves the instrument's own default, which sits
    // between the two bound values, so the render moves and stays audible.
    let mut defaulted = parameter_ir();
    for event in events_mut(&mut defaulted) {
        event.as_object_mut().unwrap().remove("parameters");
    }
    let pcm = wav_mono(
        &render_value(&defaulted, "playable-parameter-default")
            .unwrap()
            .path,
    );
    let bound = wav_mono(
        &render_value(&parameter_ir(), "playable-parameter-bound")
            .unwrap()
            .path,
    );
    assert!(pcm.iter().any(|sample| sample.abs() > 1.0e-4));
    assert_eq!(
        &pcm[..24_000],
        &pcm[48_000..72_000],
        "one default, two identical notes"
    );
    assert_ne!(&pcm[..24_000], &bound[..24_000]);
    assert!(crossings(&pcm[..24_000]) > crossings(&bound[..24_000]));
}

#[test]
fn parameter_declarations_and_bindings_are_validated_against_each_other() {
    let refuses = |mutate: &dyn Fn(&mut Value), label: &str, code: &str| {
        let mut ir = parameter_ir();
        mutate(&mut ir);
        let error = render_value(&ir, label).unwrap_err();
        assert_eq!(error.code, code, "{label}: {}", error.message);
    };

    refuses(
        &|ir| {
            events_mut(ir)[0]["parameters"]["values"] =
                json!({ "cuttof": { "unit": "hz", "value": 300.0 } })
        },
        "playable-parameter-unknown-name",
        "UNKNOWN_PARAM",
    );
    refuses(
        &|ir| {
            events_mut(ir)[0]["parameters"]["values"]["cutoff"] =
                json!({ "unit": "norm", "value": 0.5 })
        },
        "playable-parameter-wrong-unit",
        "UNIT_MISMATCH",
    );
    refuses(
        &|ir| {
            events_mut(ir)[0]["parameters"]["values"]["cutoff"] =
                json!({ "unit": "hz", "value": 20_000.0 })
        },
        "playable-parameter-out-of-range",
        "INVALID_UNIT_VALUE",
    );
    refuses(
        &|ir| events_mut(ir)[0]["parameters"]["kind"] = json!("parameter-binding-v2"),
        "playable-parameter-wrong-kind",
        "INVALID_IR",
    );
    // Every declared parameter is a real binding now, so a document carrying
    // the deleted `binding` discriminator is refused rather than reinterpreted.
    refuses(
        &|ir| ir["instruments"]["lead"]["parameters"][0]["binding"] = json!("descriptive"),
        "playable-parameter-stale-binding-field",
        "INVALID_IR",
    );
    // The default the control carries has to be the default the instrument
    // declares; the engine re-derives that rather than trusting the compiler.
    refuses(
        &|ir| {
            ir["instruments"]["lead"]["parameters"][0]["default"] =
                json!({ "unit": "hz", "value": 501.0 })
        },
        "playable-parameter-default-drift",
        "INVALID_INSTRUMENT",
    );
    refuses(
        &|ir| ir["instruments"]["lead"]["parameters"][0]["unit"] = json!("norm"),
        "playable-parameter-declared-unit-drift",
        "UNIT_MISMATCH",
    );
    // A parameter the instrument never declared cannot be read by its voice.
    refuses(
        &|ir| ir["instruments"]["lead"]["parameters"] = json!([]),
        "playable-parameter-undeclared",
        "UNKNOWN_PARAM",
    );
    // Nor may a declared parameter go unread: an event could bind it and
    // change no sample, which is the silent no-op this check exists to prevent.
    refuses(
        &|ir| {
            let parameters = ir["instruments"]["lead"]["parameters"]
                .as_array_mut()
                .unwrap();
            parameters.push(json!({
                "name": "resonance",
                "path": "parameters.resonance",
                "unit": "q",
                "default": { "unit": "q", "value": 1.0 },
            }));
        },
        "playable-parameter-unread",
        "INVALID_PARAMETER",
    );
}

/// Rewrites one node parameter and repairs every structural hash the change
/// invalidates, so a mutation is rejected for what it says rather than for
/// leaving the graph unhashed. A node's hash covers its inputs' hashes, so the
/// repair walks the whole graph to a fixpoint rather than one node.
fn replace_node_parameter(ir: &mut Value, graph: &str, kind: &str, key: &str, value: Value) {
    let node_id = ir["dspGraphs"][graph]["nodes"]
        .as_object()
        .unwrap()
        .iter()
        // Target the declared decay slot, not the hat's fixed 3 ms stick envelope.
        .find(|(_, node)| {
            node["type"] == json!(kind) && node["parameters"][key]["kind"] == "control-v1"
        })
        .map(|(id, _)| id.clone())
        .unwrap_or_else(|| panic!("no {kind} node in {graph}"));
    ir["dspGraphs"][graph]["nodes"][&node_id]["parameters"][key] = value;

    let ids = ir["dspGraphs"][graph]["nodes"]
        .as_object()
        .unwrap()
        .keys()
        .cloned()
        .collect::<Vec<_>>();
    for _ in 0..ids.len() {
        for id in &ids {
            let node = ir["dspGraphs"][graph]["nodes"][id].clone();
            let input_hashes: Vec<String> = node["inputs"]
                .as_array()
                .unwrap()
                .iter()
                .map(|input| {
                    ir["dspGraphs"][graph]["nodes"][input.as_str().unwrap()]["structuralHash"]
                        .as_str()
                        .unwrap()
                        .to_owned()
                })
                .collect();
            let mut semantic = json!({
                "type": node["type"],
                "parameters": node["parameters"],
                "inputHashes": input_hashes,
            });
            if let Some(stream) = node.get("randomStreamId") {
                semantic["randomStreamId"] = stream.clone();
            }
            let canonical = serde_json::to_string(&canonical_value(&semantic)).unwrap();
            ir["dspGraphs"][graph]["nodes"][id]["structuralHash"] =
                json!(format!("sha256:{:x}", Sha256::digest(canonical.as_bytes())));
        }
    }
}

#[test]
fn a_rebound_archetype_parameter_reaches_the_rendered_pcm() {
    // Two kick hits from one archetype, differing only in a bound `tune`. The
    // archetype's own slots are controls now, so this is the same binding path
    // an author-declared parameter takes -- and it has to be audible, not just
    // present in the IR.
    let output = render_value(
        &fixture_ir("playable-archetype.ir.json"),
        "playable-archetype",
    )
    .expect("an archetype binding should render");
    let pcm = wav_mono(&output.path);
    // One beat at 120 BPM is 24,000 frames; the hits land on beats 0 and 2.
    let low = &pcm[2_000..20_000];
    let high = &pcm[50_000..68_000];
    assert!(pcm.iter().all(|sample| sample.is_finite()));
    assert!(rms(low) > 1.0e-4 && rms(high) > 1.0e-4);
    assert!(
        crossings(high) > crossings(low) * 2,
        "the higher tune must carry more cycles: {} vs {}",
        crossings(low),
        crossings(high)
    );

    // Binding both hits to one tune collapses the difference, so what separates
    // them is the parameter rather than the voice slot or the bar position.
    let mut flat = fixture_ir("playable-archetype.ir.json");
    let bound = events_mut(&mut flat)[0]["parameters"].clone();
    events_mut(&mut flat)[1]["parameters"] = bound;
    let flat_pcm = wav_mono(&render_value(&flat, "playable-archetype-flat").unwrap().path);
    assert_eq!(&flat_pcm[..24_000], &flat_pcm[48_000..72_000]);
}

#[test]
fn named_archetype_variants_are_resolved_by_the_engine_and_are_audible() {
    let variant = fixture_ir("playable-variant.ir.json");
    let output = render_value(&variant, "playable-variant").expect("variants should render");
    let pcm = wav_mono(&output.path);
    let tight = &pcm[..24_000];
    let boom = &pcm[48_000..72_000];
    assert_ne!(
        tight, boom,
        "two named presets must reach different voice bindings"
    );
    assert!(rms(tight) > 1.0e-4 && rms(boom) > 1.0e-4);

    let mut flat = variant.clone();
    let binding = events_mut(&mut flat)[0]["parameters"].clone();
    events_mut(&mut flat)[1]["parameters"] = binding;
    let flat_pcm = wav_mono(&render_value(&flat, "playable-variant-flat").unwrap().path);
    assert_eq!(&flat_pcm[..24_000], &flat_pcm[48_000..72_000]);

    let mut unknown = variant.clone();
    events_mut(&mut unknown)[0]["parameters"]["variant"] = json!("not-declared");
    assert_eq!(
        render_value(&unknown, "playable-variant-unknown")
            .unwrap_err()
            .code,
        "UNKNOWN_VARIANT_NAME"
    );

    let mut incomplete = variant;
    incomplete["instruments"]["variant-kick"]["variants"][0]["parameters"]["values"]
        .as_object_mut()
        .unwrap()
        .remove("tune");
    assert_eq!(
        render_value(&incomplete, "playable-variant-incomplete")
            .unwrap_err()
            .code,
        "INVALID_INSTRUMENT"
    );
}

#[test]
fn an_instrument_bank_fixture_is_two_real_native_layers() {
    let bank = fixture_ir("playable-bank.ir.json");
    assert_eq!(bank["instruments"].as_object().unwrap().len(), 2);
    assert_eq!(bank["patterns"].as_object().unwrap().len(), 2);
    assert_eq!(
        bank["standalone"]["playable"]["sources"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    let output = render_value(&bank, "playable-bank").expect("instrument bank should render");
    assert!(
        wav_mono(&output.path)
            .iter()
            .any(|sample| sample.abs() > 1.0e-4)
    );
}

#[test]
fn a_slot_resolved_at_noteon_refuses_a_control_that_is_not_voice_constant() {
    // A percussion decay is read once, at the voice's NoteOn. An envelope
    // there would contribute only its value at that instant and silently
    // discard the rest of its motion, so the engine names it and refuses --
    // independently of whatever the TypeScript compiler would have allowed.
    let parameters = json!({
        "points": [
            { "at": { "unit": "ms", "value": 0.0 }, "value": { "unit": "ms", "value": 40.0 } },
            { "at": { "unit": "ms", "value": 100.0 }, "value": { "unit": "ms", "value": 400.0 } },
        ],
        "interpolation": "linear",
    });
    let mut moving = fixture_ir("playable-hat.ir.json");
    replace_node_parameter(
        &mut moving,
        "instrument-hat",
        "voice-envelope",
        "decay",
        json!({
            "kind": "control-v1",
            "control": {
                "type": "curve",
                "unit": "ms",
                "scope": "voice",
                "parameters": parameters.clone(),
                "inputs": [],
                "structuralHash": control_hash("curve", "ms", "voice", parameters, vec![]),
            },
        }),
    );
    let error = render_value(&moving, "playable-decay-not-voice-constant").unwrap_err();
    assert_eq!(error.code, "UNSUPPORTED_ARCHITECTURE_OPTION");
    assert!(
        error.message.contains("curve"),
        "the refusal must name the offending control: {}",
        error.message
    );

    // The same slot still accepts a plain value, so the refusal is about
    // motion during the voice and not about the shape of the parameter. The
    // declaration goes with it: a parameter nothing reads is its own error.
    let mut still = fixture_ir("playable-hat.ir.json");
    replace_node_parameter(
        &mut still,
        "instrument-hat",
        "voice-envelope",
        "decay",
        json!({ "unit": "ms", "value": 90.0 }),
    );
    still["instruments"]["hat"]["parameters"]
        .as_array_mut()
        .unwrap()
        .retain(|parameter| parameter["name"] != json!("decay"));
    // This mutation turns the archetype into a static one-off template; its
    // named presets no longer describe that reduced parameter surface.
    still["instruments"]["hat"]["variants"] = json!([]);
    if let Err(error) = render_value(&still, "playable-decay-static") {
        panic!(
            "a static decay must still render: {} {}",
            error.code, error.message
        );
    }
}

#[test]
fn simultaneous_voices_keep_their_own_parameter_bindings() {
    // Move the second note onto the first so both voices sound at once with
    // different cutoffs. Rendering each note alone and summing must reproduce
    // the pair exactly: if the voices shared one parameter slot -- last write
    // wins, or the allocator's slot rather than the event's binding -- the sum
    // and the pair would part company.
    let overlapped = |keep: Option<usize>| {
        let mut ir = parameter_ir();
        for event in events_mut(&mut ir) {
            event["onset"] = json!({ "numerator": "0", "denominator": "1" });
        }
        {
            let events = events_mut(&mut ir);
            events[1]["occurrenceIndex"] = json!(1);
            if let Some(index) = keep {
                let kept = events[index].clone();
                events.clear();
                events.push(kept);
                events[0]["occurrenceIndex"] = json!(0);
            }
        }
        ir
    };
    let both = wav_mono(
        &render_value(&overlapped(None), "playable-parameter-poly")
            .unwrap()
            .path,
    );
    let low = wav_mono(
        &render_value(&overlapped(Some(0)), "playable-parameter-poly-low")
            .unwrap()
            .path,
    );
    let high = wav_mono(
        &render_value(&overlapped(Some(1)), "playable-parameter-poly-high")
            .unwrap()
            .path,
    );
    assert_ne!(low[..24_000], high[..24_000]);
    for frame in 0..24_000 {
        assert!(
            (both[frame] - (low[frame] + high[frame])).abs() < 1.0e-5,
            "voice {frame} is not the sum of two independently bound voices"
        );
    }
}
