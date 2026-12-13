//! Integration tests calling `audio_engine::render` directly.

mod common;

use audio_engine::{RenderCommand, RenderOutput, render};
use common::{fixture_path, temp_root};
use std::fs;
use std::path::Path;

fn cache_object(root: &Path, render_hash: &str) -> std::path::PathBuf {
    let cache = root.join("cache");
    let schema = fs::read_dir(&cache)
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    assert_eq!(schema.file_name().unwrap(), "schema-2_28");
    let profile = fs::read_dir(&schema)
        .unwrap()
        .find_map(|entry| {
            let path = entry.unwrap().path();
            path.file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("profile-")
                .then_some(path)
        })
        .unwrap();
    profile
        .join("renders")
        .join(render_hash.strip_prefix("sha256:").unwrap())
}

fn render_project(
    ir_fixture: &str,
    target: &str,
    range: serde_json::Value,
    artifact_root: &Path,
) -> RenderOutput {
    let options_path = artifact_root.join(format!("{target}-options.json"));
    let options = serde_json::json!({
        "range": range,
        "quality": "preview",
        "intent": "preview",
        "seed": 0,
        "sampleRate": 48000,
        "encoding": "wav-f32",
        "tail": "truncate",
    });
    fs::write(&options_path, serde_json::to_string(&options).unwrap()).unwrap();
    render(RenderCommand {
        ir_path: fixture_path(ir_fixture),
        target: target.to_owned(),
        project_root: artifact_root.to_path_buf(),
        artifact_root: artifact_root.to_path_buf(),
        options_path,
    })
    .expect("render should succeed")
}

fn render_project_with_intent(
    ir_fixture: &str,
    target: &str,
    range: serde_json::Value,
    intent: &str,
    artifact_root: &Path,
) -> RenderOutput {
    let options_path = artifact_root.join(format!("{target}-{intent}-options.json"));
    let options = serde_json::json!({
        "range": range,
        "quality": if intent == "export" { "final" } else { "preview" },
        "intent": intent,
        "seed": 0,
        "sampleRate": 48000,
        "encoding": "wav-f32",
        "tail": "truncate",
    });
    fs::write(&options_path, serde_json::to_string(&options).unwrap()).unwrap();
    render(RenderCommand {
        ir_path: fixture_path(ir_fixture),
        target: target.to_owned(),
        project_root: artifact_root.to_path_buf(),
        artifact_root: artifact_root.to_path_buf(),
        options_path,
    })
    .expect("render should succeed")
}

#[test]
fn render_is_deterministic_and_manifest_matches_typed_output() {
    let root = temp_root("render-basic");
    let first = render_project(
        "tone-project.ir.json",
        "master",
        serde_json::json!("all"),
        &root,
    );
    assert_eq!(first.target, "master");
    assert!(first.path.exists());
    assert!(first.manifest_path.exists());
    assert_eq!(first.reproducibility, "exact");
    assert!(!first.cached);
    assert_eq!(
        first.cache.misses,
        vec![format!("render:{}", first.render_hash)]
    );
    assert!(first.cache.hits.is_empty());
    assert_eq!(first.measurements.detail, "basic");

    let manifest: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(&first.manifest_path).unwrap()).unwrap();
    assert_eq!(manifest["schemaVersion"], "1.9");
    assert_eq!(manifest["renderIdentityVersion"], "3");
    assert_eq!(manifest["latency"]["frames"], 0);
    assert_eq!(manifest["latency"]["seconds"]["unit"], "seconds");
    assert_eq!(manifest["latency"]["seconds"]["value"].as_f64(), Some(0.0));
    assert_eq!(first.latency.frames, 0);
    assert_eq!(manifest["renderHash"], first.render_hash);
    assert_eq!(manifest["output"]["nativePcmHash"], first.native_pcm_hash);
    assert_eq!(
        manifest["output"]["encodedFileHash"],
        first.encoded_file_hash
    );
    assert_eq!(manifest["engineProfile"]["sampleFormat"], "f32");
    assert_eq!(manifest["engineProfile"]["defaultBlockSize"], 512);
    assert_eq!(
        manifest["engineProfile"]["dspPrimitiveVersions"]["delayEffect"],
        "3"
    );
    assert_eq!(
        manifest["engineProfile"]["dspPrimitiveVersions"]["reverb"],
        "2"
    );
    assert_eq!(
        manifest["engineProfile"]["dspPrimitiveVersions"]["distortion"],
        "3"
    );
    assert_eq!(
        manifest["engineProfile"]["dspPrimitiveVersions"]["convolve"],
        "1"
    );
    assert_eq!(
        manifest["engineProfile"]["dspPrimitiveVersions"]["saturate"],
        "4"
    );
    let object = cache_object(&root, &first.render_hash);
    assert!(object.join("audio.wav").is_file());
    assert!(object.join("native.pcm").is_file());
    assert!(object.join("manifest.json").is_file());

    let expected_wav = fs::read(&first.path).unwrap();
    let expected_manifest = fs::read(&first.manifest_path).unwrap();
    fs::remove_file(&first.path).unwrap();
    fs::remove_file(&first.manifest_path).unwrap();

    let second = render_project(
        "tone-project.ir.json",
        "master",
        serde_json::json!("all"),
        &root,
    );
    assert_eq!(second.render_hash, first.render_hash);
    assert_eq!(second.native_pcm_hash, first.native_pcm_hash);
    assert_eq!(second.encoded_file_hash, first.encoded_file_hash);
    assert!(second.cached);
    assert_eq!(
        second.cache.hits,
        vec![format!("render:{}", first.render_hash)]
    );
    assert!(second.cache.misses.is_empty());
    assert_eq!(fs::read(&second.path).unwrap(), expected_wav);
    assert_eq!(fs::read(&second.manifest_path).unwrap(), expected_manifest);
}

#[test]
fn full_intents_publish_typed_measurements_and_restore_them_from_the_render_cache() {
    let root = temp_root("render-full-measurements");
    let first = render_project_with_intent(
        "tone-project.ir.json",
        "master",
        serde_json::json!("all"),
        "analysis",
        &root,
    );
    assert_eq!(first.measurements.detail, "full");
    let loudness = first.measurements.loudness.as_ref().unwrap();
    assert_eq!(loudness.integrated.status, "ok");
    assert_eq!(loudness.momentary.values.len(), 2);
    assert!(loudness.short_term.values.is_empty());
    assert_eq!(loudness.range.reason, Some("insufficient-duration"));
    let spectrum = first.measurements.spectrum.as_ref().unwrap();
    assert_eq!(spectrum.centroid.status, "ok");
    assert!((spectrum.centroid.value.as_ref().unwrap().value - 440.0).abs() < 1.0);
    assert_eq!(spectrum.bands.len(), 10);
    let tone_band = spectrum
        .bands
        .iter()
        .find(|band| band.band.low.value == 250.0)
        .unwrap();
    assert_eq!(tone_band.energy.status, "ok");
    let stereo = first.measurements.stereo.as_ref().unwrap();
    assert_eq!(stereo.correlation.value, Some(1.0));
    assert_eq!(stereo.width.value.as_ref().unwrap().value, 0.0);
    assert_eq!(stereo.mid_side_balance.reason, Some("zero-variance"));
    let envelope = first.measurements.envelope.as_ref().unwrap();
    assert_eq!(envelope.rms.values.len(), 46);
    assert_eq!(envelope.rms.start.value, 0.0);
    assert_eq!(envelope.rms.window.value, 50.0);
    assert_eq!(envelope.rms.hop.value, 10.0);
    assert!(envelope.attack.is_none());
    assert!(envelope.decay.is_none());
    let transients = first.measurements.transients.as_ref().unwrap();
    assert_eq!(transients.count, 1);
    assert_eq!(transients.density_per_second, 2.0);
    assert_eq!(transients.positions.len(), 1);
    assert_eq!(transients.positions[0].value, 0.0);
    assert_eq!(first.analysis_taps.len(), 1);
    let tap = &first.analysis_taps[0];
    assert_eq!(tap.reference.address.kind, "master");
    assert_eq!(tap.reference.address.id, "master");
    assert_eq!(
        tap.reference.key,
        format!("analysis-tap:{}", tap.reference.tap_hash)
    );
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&tap.measurements_json).unwrap(),
        serde_json::from_str::<serde_json::Value>(
            &serde_json::to_string(&first.measurements).unwrap()
        )
        .unwrap()
    );
    let manifest: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(&first.manifest_path).unwrap()).unwrap();
    assert_eq!(manifest["measurementDetail"], "full");
    assert_eq!(manifest["measurements"]["detail"], "full");
    assert_eq!(
        manifest["measurements"]["profile"]["loudnessStandard"],
        "ITU-R-BS.1770-4"
    );
    assert_eq!(
        manifest["engineProfile"]["analysisVersions"]["loudness"],
        "itu-r-bs.1770-4-ebu-tech-3342-v2"
    );
    assert_eq!(
        manifest["engineProfile"]["analysisVersions"]["spectrum"],
        "radix2-periodic-hann4096-hop2048-power-v2"
    );
    assert_eq!(
        manifest["engineProfile"]["analysisVersions"]["stereo"],
        "whole-buffer-orthonormal-ms-v2"
    );
    assert_eq!(
        manifest["engineProfile"]["analysisVersions"]["envelope"],
        "stereo-rms50ms-hop10ms-crossings-v1"
    );
    assert_eq!(
        manifest["engineProfile"]["analysisVersions"]["transients"],
        "energy-flux10ms-baseline100ms-refractory50ms-v1"
    );
    assert_eq!(
        manifest["engineProfile"]["analysisVersions"]["tapArtifact"],
        "routed-boundary-report-v4"
    );
    assert_eq!(manifest["analysisTaps"][0]["key"], tap.reference.key);
    assert_eq!(manifest["analysisTaps"][0]["address"]["kind"], "master");

    let render_object = cache_object(&root, &first.render_hash);
    let profile = render_object.parent().unwrap().parent().unwrap();
    let tap_object = profile
        .join("analysis-taps")
        .join(tap.reference.tap_hash.strip_prefix("sha256:").unwrap());
    let expected_report = fs::read(tap_object.join("report.json")).unwrap();
    let report: serde_json::Value = serde_json::from_slice(&expected_report).unwrap();
    assert_eq!(report["tapHash"], tap.reference.tap_hash);
    assert_eq!(report["renderHash"], first.render_hash);
    assert_eq!(report["range"]["startFrame"], 0);
    assert_eq!(report["range"]["endFrame"], 24_000);
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(report["measurementsJson"].as_str().unwrap())
            .unwrap(),
        serde_json::from_str::<serde_json::Value>(
            &serde_json::to_string(&first.measurements).unwrap()
        )
        .unwrap()
    );
    fs::write(tap_object.join("report.json"), b"corrupt").unwrap();

    let warm = render_project_with_intent(
        "tone-project.ir.json",
        "master",
        serde_json::json!("all"),
        "analysis",
        &root,
    );
    assert!(warm.cached);
    assert_eq!(warm.analysis_taps.len(), 1);
    assert_eq!(
        warm.analysis_taps[0].reference.tap_hash,
        tap.reference.tap_hash
    );
    assert!(
        warm.cache
            .hits
            .contains(&format!("render:{}", first.render_hash))
    );
    assert!(warm.cache.misses.contains(&tap.reference.key));
    assert!(
        warm.diagnostics
            .iter()
            .any(|item| item["code"] == "CACHE_CORRUPT")
    );
    assert_eq!(
        fs::read(tap_object.join("report.json")).unwrap(),
        expected_report
    );
    assert_eq!(
        serde_json::to_value(&warm.measurements).unwrap(),
        serde_json::to_value(&first.measurements).unwrap()
    );

    let preview = render_project(
        "tone-project.ir.json",
        "master",
        serde_json::json!("all"),
        &root,
    );
    assert_eq!(preview.measurements.detail, "basic");
    assert!(preview.measurements.loudness.is_none());
    assert!(preview.analysis_taps.is_empty());
    assert_ne!(preview.render_hash, first.render_hash);

    let bus = render_project_with_intent(
        "tone-project.ir.json",
        "main",
        serde_json::json!("all"),
        "analysis",
        &root,
    );
    assert_ne!(bus.render_hash, first.render_hash);
    assert_eq!(bus.analysis_taps[0].reference.address.kind, "bus");
    assert_eq!(bus.analysis_taps[0].reference.address.id, "main");
}

#[test]
fn corrupt_render_objects_are_quarantined_and_rebuilt() {
    let root = temp_root("render-corruption");
    let first = render_project(
        "tone-project.ir.json",
        "master",
        serde_json::json!("all"),
        &root,
    );
    let object = cache_object(&root, &first.render_hash);
    fs::write(object.join("audio.wav"), b"not a wav").unwrap();
    let repaired_wav = render_project(
        "tone-project.ir.json",
        "master",
        serde_json::json!("all"),
        &root,
    );
    assert!(!repaired_wav.cached);
    assert_eq!(repaired_wav.native_pcm_hash, first.native_pcm_hash);
    assert!(repaired_wav.diagnostics.iter().any(|diagnostic| {
        diagnostic["code"] == "CACHE_CORRUPT"
            && diagnostic["details"]["cacheKey"] == format!("render:{}", first.render_hash)
    }));

    fs::write(object.join("manifest.json"), b"{}").unwrap();
    let repaired_manifest = render_project(
        "tone-project.ir.json",
        "master",
        serde_json::json!("all"),
        &root,
    );
    assert!(!repaired_manifest.cached);
    assert_eq!(repaired_manifest.encoded_file_hash, first.encoded_file_hash);

    let warm = render_project(
        "tone-project.ir.json",
        "master",
        serde_json::json!("all"),
        &root,
    );
    assert!(warm.cached);
    let profile = object.parent().unwrap().parent().unwrap();
    let quarantined = fs::read_dir(profile.join("quarantine")).unwrap().count();
    assert_eq!(
        quarantined, 4,
        "each quarantined object has a provenance sidecar"
    );
}

#[test]
fn abandoned_same_key_temporary_is_removed_before_a_warm_lookup() {
    let root = temp_root("render-interrupted");
    let first = render_project(
        "tone-project.ir.json",
        "master",
        serde_json::json!("all"),
        &root,
    );
    let object = cache_object(&root, &first.render_hash);
    let digest = first.render_hash.strip_prefix("sha256:").unwrap();
    let abandoned = object
        .parent()
        .unwrap()
        .join(format!(".{digest}.tmp-interrupted"));
    fs::create_dir(&abandoned).unwrap();
    fs::write(abandoned.join("partial"), b"partial").unwrap();
    let warm = render_project(
        "tone-project.ir.json",
        "master",
        serde_json::json!("all"),
        &root,
    );
    assert!(warm.cached);
    assert!(!abandoned.exists());
}

#[cfg(unix)]
#[test]
fn a_symlinked_cache_namespace_cannot_redirect_publication() {
    use std::os::unix::fs::symlink;

    let root = temp_root("render-cache-symlink");
    let outside = temp_root("render-cache-symlink-outside");
    symlink(&outside, root.join("cache")).unwrap();
    let options_path = root.join("options.json");
    fs::write(
        &options_path,
        serde_json::to_string(&serde_json::json!({
            "range": "all",
            "quality": "preview",
            "intent": "preview",
            "seed": 0,
            "sampleRate": 48000,
            "encoding": "wav-f32",
            "tail": "truncate",
        }))
        .unwrap(),
    )
    .unwrap();
    let error = render(audio_engine::RenderCommand {
        ir_path: fixture_path("tone-project.ir.json"),
        target: "master".into(),
        project_root: root.clone(),
        artifact_root: root,
        options_path,
    })
    .unwrap_err();
    assert_eq!(error.code, "CACHE_CORRUPT");
    assert_eq!(fs::read_dir(outside).unwrap().count(), 0);
}

fn wav_channel(bytes: &[u8]) -> Vec<f32> {
    let channels = u16::from_le_bytes(bytes[22..24].try_into().unwrap()) as usize;
    let mut offset = 12;
    loop {
        let id = &bytes[offset..offset + 4];
        let size = u32::from_le_bytes(bytes[offset + 4..offset + 8].try_into().unwrap()) as usize;
        let start = offset + 8;
        if id == b"data" {
            let frames = size / (channels * 4);
            let mut out = Vec::with_capacity(frames);
            for frame in 0..frames {
                let sample_offset = start + frame * channels * 4;
                out.push(f32::from_le_bytes(
                    bytes[sample_offset..sample_offset + 4].try_into().unwrap(),
                ));
            }
            return out;
        }
        offset = start + size + (size % 2);
    }
}

/// Renders a delay graph (stateful across 512-frame block boundaries) in
/// full and covers a range that spans multiple blocks partway through, then
/// checks the partial PCM equals the corresponding full-render slice
/// exactly. This exercises the same "deterministic regardless of block
/// partitioning" guarantee a configurable-block-size test would, without
/// adding a runtime knob the production block size (fixed at 512 frames)
/// doesn't otherwise need.
#[test]
fn partial_range_render_equals_full_render_slice_across_block_boundaries() {
    let root = temp_root("render-partial");
    let full = render_project(
        "delay-project.ir.json",
        "out",
        serde_json::json!("all"),
        &root,
    );
    let partial = render_project(
        "delay-project.ir.json",
        "out",
        serde_json::json!({ "kind": "time-range", "start": { "unit": "seconds", "value": 0.05 }, "end": { "unit": "seconds", "value": 0.12 } }),
        &root,
    );
    let full_pcm = wav_channel(&fs::read(&full.path).unwrap());
    let partial_pcm = wav_channel(&fs::read(&partial.path).unwrap());
    let start = (0.05_f64 * 48_000.0).round() as usize;
    assert_eq!(partial_pcm.len(), (0.07_f64 * 48_000.0).round() as usize);
    assert_eq!(partial_pcm, full_pcm[start..start + partial_pcm.len()]);
}

/// A per-event parameter binding must survive being rendered from somewhere
/// other than the start. The range chosen here begins inside the first note and
/// crosses into the second, so it spans the frame where one binding gives way
/// to another as well as several 512-frame block boundaries.
#[test]
fn a_partial_range_replays_per_event_parameter_bindings_exactly() {
    let root = temp_root("render-partial-parameter");
    let full = render_project(
        "playable-parameter.ir.json",
        "master",
        serde_json::json!("all"),
        &root,
    );
    let partial = render_project(
        "playable-parameter.ir.json",
        "master",
        serde_json::json!({ "kind": "time-range", "start": { "unit": "seconds", "value": 0.37 }, "end": { "unit": "seconds", "value": 1.4 } }),
        &root,
    );
    let full_pcm = wav_channel(&fs::read(&full.path).unwrap());
    let partial_pcm = wav_channel(&fs::read(&partial.path).unwrap());
    let start = (0.37_f64 * 48_000.0).round() as usize;
    assert_eq!(partial_pcm.len(), (1.03_f64 * 48_000.0).round() as usize);
    assert_eq!(partial_pcm, full_pcm[start..start + partial_pcm.len()]);
}

#[test]
fn silent_render_reports_unavailable_measurements() {
    let root = temp_root("render-silent");
    let result = render_project(
        "silent-project.ir.json",
        "master",
        serde_json::json!("all"),
        &root,
    );
    let measurements = &result.measurements;
    assert_eq!(measurements.peak.sample.status, "unavailable");
    assert!(measurements.peak.sample.value.is_none());
    assert_eq!(measurements.peak.true_peak.status, "unavailable");
    assert_eq!(measurements.crest_factor.status, "unavailable");
    assert_eq!(measurements.clipping.samples, 0);
    assert!(measurements.clipping.first_at.is_none());

    let manifest: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(&result.manifest_path).unwrap()).unwrap();
    assert!(manifest["measurements"]["peak"]["sample"]["value"].is_null());
    assert_eq!(
        manifest["measurements"]["peak"]["sample"]["status"],
        "unavailable"
    );
    assert_eq!(
        manifest["measurements"]["peak"]["sample"]["reason"],
        "silence"
    );

    let full = render_project_with_intent(
        "silent-project.ir.json",
        "master",
        serde_json::json!("all"),
        "analysis",
        &root,
    );
    let loudness = full.measurements.loudness.as_ref().unwrap();
    assert_eq!(loudness.integrated.reason, Some("silence"));
    assert_eq!(loudness.range.reason, Some("silence"));
    assert!(loudness.momentary.values.iter().all(Option::is_none));
    let spectrum = full.measurements.spectrum.as_ref().unwrap();
    assert_eq!(spectrum.centroid.reason, Some("silence"));
    assert!(
        spectrum
            .bands
            .iter()
            .all(|band| band.energy.reason == Some("silence"))
    );
    let stereo = full.measurements.stereo.as_ref().unwrap();
    assert_eq!(stereo.correlation.reason, Some("silence"));
    assert_eq!(stereo.width.reason, Some("silence"));
    assert_eq!(stereo.mid_side_balance.reason, Some("silence"));
    let envelope = full.measurements.envelope.as_ref().unwrap();
    assert_eq!(envelope.rms.values.len(), 6);
    assert!(envelope.rms.values.iter().all(|value| *value == Some(0.0)));
    assert!(envelope.attack.is_none());
    assert!(envelope.decay.is_none());
    let transients = full.measurements.transients.as_ref().unwrap();
    assert_eq!(transients.count, 0);
    assert_eq!(transients.density_per_second, 0.0);
    assert!(transients.positions.is_empty());
    assert!(serde_json::to_string(&full.measurements).is_ok());
}
