//! Asset object storage and lookup: content-addressed WAV objects under
//! `<artifact-root>/assets`, the `manifest.lock` logical-name index, and
//! preparing a sample-player node's decoded, transformed, resampled audio.

use super::transforms::apply_transforms;
use crate::artifact::atomic::atomic_write;
use crate::artifact::cache::{CacheContext, DecodedAssetObject, Lookup, read_decoded_asset};
use crate::audio::buffer::{DecodedAudio, decode_planar_pcm, encode_planar_pcm, hash_pcm};
use crate::audio::resample::resample;
use crate::audio::wav::{decode_wav, encode_wav};
use crate::error::{EngineError, Result};
use crate::ir::canonical::{canonical_json, sha256_prefixed};
use crate::ir::types::{AssetIr, GraphIr, Lockfile, NodeIr, ProjectIr};
use crate::value::string_param;
use serde_json::Value;
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

fn object_path(artifact_root: &Path, object_hash: &str) -> Result<PathBuf> {
    let digest = object_hash
        .strip_prefix("sha256:")
        .ok_or_else(|| EngineError::new("INVALID_IR", "asset object hash is malformed"))?;
    Ok(artifact_root.join("assets").join(format!("{digest}.wav")))
}

/// PCM bytes alone do not identify their time/channel interpretation.
/// Two WAVs can have identical planar bytes but different rates or layouts.
pub(crate) fn asset_object_hash(asset: &AssetIr) -> Result<String> {
    geometry_hash(
        &asset.pcm_hash,
        asset.sample_rate,
        asset.channels,
        asset.frames,
    )
}
fn geometry_hash(
    pcm_hash: &str,
    sample_rate: u32,
    channels: usize,
    frames: usize,
) -> Result<String> {
    Ok(sha256_prefixed(
        canonical_json(&serde_json::json!({
            "kind":"asset-pcm-shape-v1", "pcmHash":pcm_hash,
            "sampleRate":sample_rate,"channels":channels,"frames":frames,
        }))?
        .as_bytes(),
    ))
}
fn stored_object_path(root: &Path, asset: &AssetIr) -> Result<PathBuf> {
    let path = object_path(root, &asset_object_hash(asset)?)?;
    // Existing local imports remain readable only after their complete shape
    // and checksum pass the same validation below. New imports use shaped keys.
    if path.exists() {
        Ok(path)
    } else {
        object_path(root, &asset.pcm_hash)
    }
}

fn decoded_manifest(asset: &AssetIr) -> Result<Vec<u8>> {
    let byte_length = asset
        .channels
        .checked_mul(asset.frames)
        .and_then(|samples| samples.checked_mul(4))
        .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "decoded asset is too large"))?;
    Ok(format!(
        "{}\n",
        canonical_json(&serde_json::json!({
            "schemaVersion": "1",
            "kind": "decoded-asset",
            "pcmHash": asset.pcm_hash,
            "channels": asset.channels,
            "sampleRate": asset.sample_rate,
            "frames": asset.frames,
            "byteLength": byte_length,
        }))?
    )
    .into_bytes())
}

fn validate_decoded_object(
    object: &DecodedAssetObject,
    asset: &AssetIr,
) -> std::result::Result<DecodedAudio, String> {
    let validate = || -> Result<DecodedAudio> {
        let audio =
            decode_planar_pcm(&object.pcm, asset.channels, asset.sample_rate, asset.frames)?;
        if hash_pcm(&audio) != asset.pcm_hash || sha256_prefixed(&object.pcm) != asset.pcm_hash {
            return Err(EngineError::new(
                "CACHE_CORRUPT",
                "decoded-asset PCM does not match its locked content hash",
            ));
        }
        if object.manifest != decoded_manifest(asset)? {
            return Err(EngineError::new(
                "CACHE_CORRUPT",
                "decoded-asset manifest does not match its locked shape",
            ));
        }
        Ok(audio)
    };
    validate().map_err(|error| format!("{}: {}", error.code, error.message))
}

/// Resolves decoded content for planning without publishing or repairing the
/// decoded-object cache. The returned boolean is true only for a structurally
/// and semantically verified cache hit.
pub(crate) fn load_asset_read_only(
    artifact_root: &Path,
    schema: &str,
    profile_hash: &str,
    asset: &AssetIr,
) -> Result<(DecodedAudio, bool)> {
    if let Lookup::Hit(object) = read_decoded_asset(
        artifact_root,
        schema,
        profile_hash,
        &asset_object_hash(asset)?,
    )? && let Ok(audio) = validate_decoded_object(&object, asset)
    {
        return Ok((audio, true));
    }
    let path = stored_object_path(artifact_root, asset)?;
    let audio = decode_wav(&fs::read(&path).map_err(|_| {
        EngineError::new(
            "MISSING_SAMPLE",
            format!("asset object missing for {}", asset.logical_name),
        )
    })?)?;
    if hash_pcm(&audio) != asset.pcm_hash
        || audio.frames() != asset.frames
        || audio.channels != asset.channels
        || audio.sample_rate != asset.sample_rate
    {
        return Err(EngineError::new(
            "CACHE_CORRUPT",
            format!("asset object failed verification: {}", asset.logical_name),
        ));
    }
    Ok((audio, false))
}

pub(crate) fn load_asset(cache: &mut CacheContext<'_>, asset: &AssetIr) -> Result<DecodedAudio> {
    if cache.decoded_assets_read_only {
        let (audio, hit) = load_asset_read_only(
            cache.artifact_root(),
            cache.schema(),
            cache.profile_hash(),
            asset,
        )?;
        let key = format!("decoded-asset:{}", asset_object_hash(asset)?);
        if hit {
            cache.report.hit(key);
        } else {
            cache.report.miss(key);
        }
        return Ok(audio);
    }
    let guard = cache.decoded_asset_guard(&asset_object_hash(asset)?)?;
    let key = guard.cache_key();
    match guard.lookup()? {
        Lookup::Hit(object) => match validate_decoded_object(&object, asset) {
            Ok(audio) => {
                cache.report.hit(key);
                return Ok(audio);
            }
            Err(reason) => {
                let quarantine = guard.quarantine(&reason)?;
                cache.report.corrupt(&key, reason, &quarantine);
            }
        },
        Lookup::Corrupt(reason) => {
            let quarantine = guard.quarantine(&reason)?;
            cache.report.corrupt(&key, reason, &quarantine);
        }
        Lookup::Miss => cache.report.miss(key),
    }

    let path = stored_object_path(cache.artifact_root(), asset)?;
    let audio = decode_wav(&fs::read(&path).map_err(|_| {
        EngineError::new(
            "MISSING_SAMPLE",
            format!("asset object missing for {}", asset.logical_name),
        )
    })?)?;
    if hash_pcm(&audio) != asset.pcm_hash
        || audio.frames() != asset.frames
        || audio.channels != asset.channels
        || audio.sample_rate != asset.sample_rate
    {
        return Err(EngineError::new(
            "CACHE_CORRUPT",
            format!("asset object failed verification: {}", asset.logical_name),
        ));
    }
    guard.publish(&DecodedAssetObject {
        pcm: encode_planar_pcm(&audio),
        manifest: decoded_manifest(asset)?,
    })?;
    Ok(audio)
}

/// Loads and applies the given sample-transform list, without resampling.
/// Used where only the decoded content (e.g. its frame count) is needed.
pub(crate) fn load_and_transform(
    cache: &mut CacheContext<'_>,
    asset: &AssetIr,
    transforms: &Value,
) -> Result<DecodedAudio> {
    let mut audio = load_asset(cache, asset)?;
    apply_transforms(&mut audio, transforms)?;
    Ok(audio)
}

/// The duration, in seconds, of the buffer graph's single sample-player
/// root node after its transforms are applied.
pub(crate) fn buffer_duration_seconds(
    cache: &mut CacheContext<'_>,
    project: &ProjectIr,
    graph: &GraphIr,
) -> Result<f64> {
    let asset = project
        .assets
        .values()
        .next()
        .ok_or_else(|| EngineError::new("MISSING_SAMPLE", "buffer project has no asset"))?;
    let root = graph
        .nodes
        .get(&graph.root)
        .ok_or_else(|| EngineError::new("INVALID_IR", "sample graph root missing"))?;
    let audio = load_and_transform(
        cache,
        asset,
        root.parameters
            .get("transforms")
            .unwrap_or(&Value::Array(vec![])),
    )?;
    Ok(audio.frames() as f64 / f64::from(audio.sample_rate))
}

pub(crate) fn buffer_duration_seconds_read_only(
    artifact_root: &Path,
    schema: &str,
    profile_hash: &str,
    project: &ProjectIr,
    graph: &GraphIr,
) -> Result<(f64, bool)> {
    let asset = project
        .assets
        .values()
        .next()
        .ok_or_else(|| EngineError::new("MISSING_SAMPLE", "buffer project has no asset"))?;
    let root = graph
        .nodes
        .get(&graph.root)
        .ok_or_else(|| EngineError::new("INVALID_IR", "sample graph root missing"))?;
    let (mut audio, hit) = load_asset_read_only(artifact_root, schema, profile_hash, asset)?;
    apply_transforms(
        &mut audio,
        root.parameters
            .get("transforms")
            .unwrap_or(&Value::Array(vec![])),
    )?;
    Ok((audio.frames() as f64 / f64::from(audio.sample_rate), hit))
}

pub(crate) fn prepare_buffer_reference_read_only(
    artifact_root: &Path,
    schema: &str,
    profile_hash: &str,
    project: &ProjectIr,
    reference: &Value,
    sample_rate: u32,
) -> Result<(DecodedAudio, bool)> {
    let name = string_param(reference, "logicalName")?;
    let asset = project
        .assets
        .get(name)
        .ok_or_else(|| EngineError::new("MISSING_SAMPLE", format!("missing asset: {name}")))?;
    let (mut audio, hit) = load_asset_read_only(artifact_root, schema, profile_hash, asset)?;
    apply_transforms(
        &mut audio,
        reference.get("transforms").unwrap_or(&Value::Array(vec![])),
    )?;
    if audio.sample_rate != sample_rate {
        audio = resample(&audio, sample_rate)?;
    }
    Ok((audio, hit))
}

/// Decoded, transformed, and (if needed) resampled audio for a
/// `sample-player` node, ready to hand to `dsp::sample_player::SamplePlayer`.
pub(crate) fn prepare_sample_player(
    cache: &mut CacheContext<'_>,
    project: &ProjectIr,
    node: &NodeIr,
    sample_rate: u32,
) -> Result<Arc<DecodedAudio>> {
    let reference = &node.parameters;
    let name = string_param(reference, "logicalName")?;
    let asset = project
        .assets
        .get(name)
        .ok_or_else(|| EngineError::new("MISSING_SAMPLE", format!("missing asset: {name}")))?;
    // Same native-rate identity as sample voices. Converted graph playback
    // has a distinct identity; graph/voice consumers at the source rate share
    // the very same immutable PCM allocation.
    let source_key = sha256_prefixed(
        canonical_json(&serde_json::json!({
            "sampleSource":"buffer-v1", "pcmHash":asset.pcm_hash,
            "sampleRate":asset.sample_rate, "channels":asset.channels,
            "frames":asset.frames, "transforms":reference["transforms"],
        }))?
        .as_bytes(),
    );
    let key = if sample_rate == asset.sample_rate {
        source_key
    } else {
        sha256_prefixed(
            canonical_json(&serde_json::json!({
                "graphBufferRate":"v1", "source":source_key, "sampleRate":sample_rate,
            }))?
            .as_bytes(),
        )
    };
    if let Some(audio) = cache.playback.audio(&key) {
        return Ok(audio);
    }
    if sample_rate == 0 || asset.sample_rate == 0 {
        return Err(EngineError::new(
            "INVALID_ASSET",
            "sample rates must be nonzero",
        ));
    }
    // Slice/trim cannot enlarge the source. Reserve the untrimmed upper bound
    // before decoding. Conversion additionally reserves its simultaneous
    // source/output PCM, then releases scratch capacity on completion.
    let frames = if sample_rate == asset.sample_rate || asset.frames == 0 {
        asset.frames
    } else {
        let converted = (asset.frames as u128 * u128::from(sample_rate))
            .div_ceil(u128::from(asset.sample_rate));
        usize::try_from(converted)
            .ok()
            .and_then(|frames| frames.checked_add(asset.frames))
            .ok_or_else(|| {
                EngineError::new("RESOURCE_LIMIT", "shared graph sample extent is too large")
            })?
    };
    let reservation = cache.playback.reserve_audio(key, frames, asset.channels)?;
    match prepare_buffer_reference(cache, project, reference, sample_rate) {
        Ok(audio) => cache.playback.finish_audio(reservation, audio),
        Err(error) => {
            cache.playback.cancel_audio(reservation);
            Err(error)
        }
    }
}

/// Resolves one canonical `{ logicalName, transforms }` buffer reference for
/// any DSP primitive that consumes immutable sample data.
pub(crate) fn prepare_buffer_reference(
    cache: &mut CacheContext<'_>,
    project: &ProjectIr,
    reference: &Value,
    sample_rate: u32,
) -> Result<DecodedAudio> {
    let name = string_param(reference, "logicalName")?;
    let asset = project
        .assets
        .get(name)
        .ok_or_else(|| EngineError::new("MISSING_SAMPLE", format!("missing asset: {name}")))?;
    let mut audio = load_and_transform(
        cache,
        asset,
        reference.get("transforms").unwrap_or(&Value::Array(vec![])),
    )?;
    if audio.sample_rate != sample_rate {
        audio = resample(&audio, sample_rate)?;
    }
    Ok(audio)
}

pub(crate) fn validate_logical_name(name: &str) -> Result<()> {
    if name.is_empty()
        || name.len() > 255
        || name.starts_with('/')
        || name
            .split('/')
            .any(|part| part.is_empty() || part == "." || part == "..")
        || !name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._-/".contains(&byte))
    {
        return Err(EngineError::new(
            "MISSING_SAMPLE",
            format!("invalid logical sample name: {name}"),
        ));
    }
    Ok(())
}

/// Writes the decoded asset's canonical WAV object if absent, verifying an
/// existing object matches rather than silently overwriting it.
pub(crate) fn store_object(
    artifact_root: &Path,
    pcm_hash: &str,
    audio: &DecodedAudio,
) -> Result<()> {
    let path = object_path(
        artifact_root,
        &geometry_hash(pcm_hash, audio.sample_rate, audio.channels, audio.frames())?,
    )?;
    let encoded = encode_wav(audio, "wav-f32")?;
    if path.exists() {
        if fs::read(&path)? != encoded {
            return Err(EngineError::new(
                "CACHE_CORRUPT",
                "existing asset object does not match decoded PCM",
            ));
        }
    } else {
        atomic_write(&path, &encoded)?;
    }
    Ok(())
}

pub(crate) fn update_lockfile(
    artifact_root: &Path,
    logical_name: &str,
    asset: AssetIr,
) -> Result<()> {
    let lock_path = artifact_root.join("manifest.lock");
    let mut lock = if lock_path.exists() {
        serde_json::from_slice::<Lockfile>(&fs::read(&lock_path)?)?
    } else {
        Lockfile {
            schema_version: "1".to_owned(),
            samples: BTreeMap::new(),
        }
    };
    lock.samples.insert(logical_name.to_owned(), asset);
    let lock_value = serde_json::to_value(&lock)?;
    atomic_write(
        &lock_path,
        format!("{}\n", canonical_json(&lock_value)?).as_bytes(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Arc, Barrier};

    static ROOT_COUNTER: AtomicU64 = AtomicU64::new(0);
    const PROFILE_HASH: &str =
        "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    fn fixture(label: &str) -> (PathBuf, AssetIr, DecodedAudio) {
        let root = std::env::temp_dir().join(format!(
            "audio-engine-decoded-cache-{label}-{}-{}",
            std::process::id(),
            ROOT_COUNTER.fetch_add(1, Ordering::Relaxed),
        ));
        fs::create_dir_all(&root).unwrap();
        let audio = DecodedAudio {
            channels: 2,
            sample_rate: 48_000,
            data: vec![vec![0.0, 0.25, -0.5, 0.75], vec![0.1, -0.2, 0.3, -0.4]],
        };
        let asset = AssetIr {
            logical_name: "tones/original".into(),
            source_hash: "sha256:source".into(),
            pcm_hash: hash_pcm(&audio),
            channels: audio.channels,
            sample_rate: audio.sample_rate,
            frames: audio.frames(),
        };
        store_object(&root, &asset.pcm_hash, &audio).unwrap();
        (root, asset, audio)
    }

    fn context(root: &Path) -> CacheContext<'_> {
        CacheContext::new(root, "2.20", PROFILE_HASH)
    }

    fn decoded_object(root: &Path, pcm_hash: &str) -> PathBuf {
        root.join("cache/schema-2_20/profile-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/assets")
            .join(pcm_hash.strip_prefix("sha256:").unwrap())
    }

    #[test]
    fn interactive_decode_verifies_sources_without_publishing_or_repairing_cache() {
        let (root, asset, expected) = fixture("interactive");
        let mut cache = context(&root);
        cache.decoded_assets_read_only = true;
        assert_eq!(load_asset(&mut cache, &asset).unwrap().data, expected.data);
        assert!(
            !root.join("cache").exists(),
            "cold audition must not publish decoded PCM"
        );
        // Ordinary rendering still publishes, and Interactive verifies a hit.
        load_asset(&mut context(&root), &asset).unwrap();
        let object = decoded_object(&root, &asset_object_hash(&asset).unwrap());
        assert_eq!(load_asset(&mut cache, &asset).unwrap().data, expected.data);
        fs::write(object.join("native.pcm"), b"corrupt").unwrap();
        assert_eq!(load_asset(&mut cache, &asset).unwrap().data, expected.data);
        assert_eq!(fs::read(object.join("native.pcm")).unwrap(), b"corrupt");
        // An invalid source cannot be accepted just because an audition is fast.
        fs::write(stored_object_path(&root, &asset).unwrap(), b"invalid WAV").unwrap();
        assert!(load_asset(&mut cache, &asset).is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn cold_decode_publishes_and_an_alias_hits_the_same_pcm_object() {
        let (root, asset, expected) = fixture("cold-warm");
        let key = format!("decoded-asset:{}", asset_object_hash(&asset).unwrap());
        let mut cold = context(&root);
        assert_eq!(load_asset(&mut cold, &asset).unwrap().data, expected.data);
        assert_eq!(cold.report.misses(), vec![key.clone()]);
        assert!(cold.report.hits().is_empty());

        let object = decoded_object(&root, &asset_object_hash(&asset).unwrap());
        let object_hash = asset_object_hash(&asset).unwrap();
        let digest = object_hash.strip_prefix("sha256:").unwrap();
        let abandoned = object
            .parent()
            .unwrap()
            .join(format!(".{digest}.tmp-interrupted"));
        fs::create_dir(&abandoned).unwrap();
        fs::write(abandoned.join("partial"), b"partial").unwrap();
        fs::remove_file(stored_object_path(&root, &asset).unwrap()).unwrap();
        assert_eq!(
            fs::read_dir(&object)
                .unwrap()
                .map(|entry| entry.unwrap().file_name())
                .collect::<BTreeSet<_>>()
                .len(),
            2
        );
        let mut alias = asset.clone();
        alias.logical_name = "another/logical/name".into();
        alias.source_hash = "sha256:another-source".into();
        let mut warm = context(&root);
        assert_eq!(load_asset(&mut warm, &alias).unwrap().data, expected.data);
        assert!(!abandoned.exists());
        assert_eq!(warm.report.hits(), vec![key]);
        assert!(warm.report.misses().is_empty());
    }

    #[test]
    fn equal_pcm_with_different_rates_or_layouts_has_independent_objects() {
        let (root, original, stereo) = fixture("geometry");
        let mut changed_rate = stereo.clone();
        changed_rate.sample_rate = 44_100;
        let mono = DecodedAudio {
            sample_rate: stereo.sample_rate,
            channels: 1,
            data: vec![stereo.data.iter().flatten().copied().collect()],
        };
        let sources = [stereo, changed_rate, mono];
        let mut keys = BTreeSet::new();
        let mut assets = Vec::new();
        for audio in &sources {
            assert_eq!(hash_pcm(audio), original.pcm_hash);
            let asset = AssetIr {
                sample_rate: audio.sample_rate,
                channels: audio.channels,
                frames: audio.frames(),
                ..original.clone()
            };
            store_object(&root, &asset.pcm_hash, audio).unwrap();
            keys.insert(asset_object_hash(&asset).unwrap());
            let mut cold = context(&root);
            let decoded = load_asset(&mut cold, &asset).unwrap();
            assert_eq!(decoded.data, audio.data);
            assert_eq!(decoded.sample_rate, audio.sample_rate);
            assert_eq!(cold.report.misses().len(), 1);
            assert!(cold.report.diagnostics().is_empty());
            assets.push(asset);
        }
        assert_eq!(keys.len(), 3);
        assert_eq!(fs::read_dir(root.join("assets")).unwrap().count(), 3);
        for (asset, expected) in assets.iter().zip(&sources).rev() {
            let mut warm = context(&root);
            let decoded = load_asset(&mut warm, asset).unwrap();
            assert_eq!(decoded.data, expected.data);
            assert_eq!(decoded.sample_rate, expected.sample_rate);
            assert_eq!(warm.report.hits().len(), 1);
            assert!(warm.report.diagnostics().is_empty());
            let (read_only, hit) =
                load_asset_read_only(&root, "2.20", PROFILE_HASH, asset).unwrap();
            assert!(hit);
            assert_eq!(read_only.sample_rate, expected.sample_rate);
            assert_eq!(read_only.data, expected.data);
        }
    }

    #[test]
    fn corrupt_pcm_and_metadata_are_quarantined_then_rebuilt_from_source() {
        let (root, asset, expected) = fixture("corrupt");
        let mut cold = context(&root);
        load_asset(&mut cold, &asset).unwrap();
        let object = decoded_object(&root, &asset_object_hash(&asset).unwrap());

        fs::write(object.join("native.pcm"), b"broken").unwrap();
        let mut pcm_repair = context(&root);
        assert_eq!(
            load_asset(&mut pcm_repair, &asset).unwrap().data,
            expected.data
        );
        assert_eq!(pcm_repair.report.diagnostics()[0]["code"], "CACHE_CORRUPT");

        fs::write(object.join("manifest.json"), b"{}").unwrap();
        let mut manifest_repair = context(&root);
        assert_eq!(
            load_asset(&mut manifest_repair, &asset).unwrap().data,
            expected.data
        );
        assert_eq!(
            manifest_repair.report.diagnostics()[0]["code"],
            "CACHE_CORRUPT"
        );
        let quarantine = object
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .join("quarantine");
        assert_eq!(fs::read_dir(quarantine).unwrap().count(), 4);
    }

    #[test]
    fn corrupt_decoded_object_cannot_repair_a_missing_source_object() {
        let (root, asset, _) = fixture("missing-source");
        let mut cold = context(&root);
        load_asset(&mut cold, &asset).unwrap();
        let object = decoded_object(&root, &asset_object_hash(&asset).unwrap());
        fs::write(object.join("native.pcm"), b"broken").unwrap();
        fs::remove_file(stored_object_path(&root, &asset).unwrap()).unwrap();

        let mut repair = context(&root);
        let error = match load_asset(&mut repair, &asset) {
            Ok(_) => panic!("corrupt decoded bytes must not replace a missing source"),
            Err(error) => error,
        };
        assert_eq!(error.code, "MISSING_SAMPLE");
        assert_eq!(
            repair.report.misses(),
            vec![format!(
                "decoded-asset:{}",
                asset_object_hash(&asset).unwrap()
            )]
        );
        assert_eq!(repair.report.diagnostics()[0]["code"], "CACHE_CORRUPT");
        assert!(!object.exists());
    }

    #[test]
    fn concurrent_decoders_converge_on_one_publication() {
        let (root, asset, expected) = fixture("race");
        let barrier = Arc::new(Barrier::new(4));
        let reports = std::thread::scope(|scope| {
            let mut handles = Vec::new();
            for _ in 0..4 {
                let barrier = Arc::clone(&barrier);
                let root = &root;
                let asset = &asset;
                let expected = &expected;
                handles.push(scope.spawn(move || {
                    barrier.wait();
                    let mut cache = context(root);
                    let audio = load_asset(&mut cache, asset).unwrap();
                    assert_eq!(audio.data, expected.data);
                    (cache.report.hits(), cache.report.misses())
                }));
            }
            handles
                .into_iter()
                .map(|handle| handle.join().unwrap())
                .collect::<Vec<_>>()
        });
        assert_eq!(
            reports
                .iter()
                .filter(|(_, misses)| !misses.is_empty())
                .count(),
            1
        );
        assert_eq!(
            reports.iter().filter(|(hits, _)| !hits.is_empty()).count(),
            3
        );
    }
}
