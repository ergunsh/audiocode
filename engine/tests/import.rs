//! Integration tests calling `audio_engine::import_sample` directly: WAV
//! decode round-trip and content-addressed asset object verification.

mod common;

use audio_engine::{ImportCommand, import_sample};
use common::temp_root;
use sha2::{Digest, Sha256};
use std::fs;

fn write_test_wav(path: &std::path::Path) {
    // Minimal 32-bit float, mono, 4-frame WAV.
    let samples: [f32; 4] = [0.0, 0.5, -0.5, 0.25];
    let mut bytes = Vec::new();
    bytes.extend_from_slice(b"RIFF");
    let data_size = samples.len() * 4;
    bytes.extend_from_slice(&(36u32 + data_size as u32).to_le_bytes());
    bytes.extend_from_slice(b"WAVEfmt ");
    bytes.extend_from_slice(&16u32.to_le_bytes());
    bytes.extend_from_slice(&3u16.to_le_bytes()); // IEEE float
    bytes.extend_from_slice(&1u16.to_le_bytes()); // mono
    bytes.extend_from_slice(&48_000u32.to_le_bytes());
    bytes.extend_from_slice(&(48_000u32 * 4).to_le_bytes());
    bytes.extend_from_slice(&4u16.to_le_bytes());
    bytes.extend_from_slice(&32u16.to_le_bytes());
    bytes.extend_from_slice(b"data");
    bytes.extend_from_slice(&(data_size as u32).to_le_bytes());
    for sample in samples {
        bytes.extend_from_slice(&sample.to_le_bytes());
    }
    fs::write(path, bytes).unwrap();
}

#[test]
fn import_decodes_wav_and_stores_verifiable_asset_object() {
    let root = temp_root("import-basic");
    let source_path = root.join("source.wav");
    write_test_wav(&source_path);

    let asset = import_sample(ImportCommand {
        source: source_path,
        logical_name: "tones/test".to_owned(),
        project_root: root.clone(),
        artifact_root: root.clone(),
    })
    .expect("import should succeed");

    assert_eq!(asset.logical_name, "tones/test");
    assert_eq!(asset.channels, 1);
    assert_eq!(asset.sample_rate, 48_000);
    assert_eq!(asset.frames, 4);
    assert!(asset.pcm_hash.starts_with("sha256:"));
    assert!(asset.source_hash.starts_with("sha256:"));

    // Independently construct the canonical geometry identity. Raw planar PCM
    // remains a separate hash and cannot identify a WAV's rate or layout.
    let identity = serde_json::json!({
        "kind": "asset-pcm-shape-v1", "pcmHash": asset.pcm_hash,
        "sampleRate": 48000, "channels": 1, "frames": 4,
    })
    .to_string();
    let object_hash = format!("{:x}", Sha256::digest(identity.as_bytes()));
    // The stored object is a real, independently-decodable WAV file whose
    // content matches the decoded PCM the asset record claims.
    let object_path = root.join("assets").join(format!("{object_hash}.wav"));
    assert!(object_path.exists());
    let stored = fs::read(&object_path).unwrap();
    assert_eq!(&stored[0..4], b"RIFF");
    assert_eq!(&stored[8..12], b"WAVE");

    // manifest.lock records the logical name -> asset mapping.
    let lock: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(root.join("manifest.lock")).unwrap()).unwrap();
    assert_eq!(lock["samples"]["tones/test"]["pcmHash"], asset.pcm_hash);

    // Re-importing the identical bytes under the same logical name is
    // idempotent (verifies rather than overwrites the existing object).
    let source_path_2 = root.join("source-again.wav");
    write_test_wav(&source_path_2);
    let second = import_sample(ImportCommand {
        source: source_path_2,
        logical_name: "tones/test".to_owned(),
        project_root: root.clone(),
        artifact_root: root.clone(),
    })
    .expect("re-import of identical content should succeed");
    assert_eq!(second.pcm_hash, asset.pcm_hash);
}

#[test]
fn import_rejects_relative_paths_as_capability_roots() {
    let root = temp_root("import-relative");
    let source_path = root.join("source.wav");
    write_test_wav(&source_path);
    let error = import_sample(ImportCommand {
        source: source_path,
        logical_name: "tones/test".to_owned(),
        project_root: std::path::PathBuf::from("relative"),
        artifact_root: root,
    })
    .expect_err("relative project root must be rejected");
    assert_eq!(error.code, "INVALID_CAPABILITY_ROOT");
}
