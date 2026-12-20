//! Typed render manifest and the engine profile advertised inside it.

use crate::VERSION;
use crate::analysis::measurements::{ANALYSIS_VERSIONS, AnalysisVersions, Measurements};
use crate::analysis::tap::AnalysisTapReference;
use crate::audio::buffer::BLOCK_SIZE;
use crate::error::Result;
use crate::ir::types::{AssetIr, GraphIr};
use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::sync::OnceLock;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DspPrimitiveVersions {
    pub(crate) oscillator: &'static str,
    pub(crate) noise: &'static str,
    pub(crate) gain: &'static str,
    pub(crate) mix: &'static str,
    pub(crate) pan: &'static str,
    pub(crate) svf12: &'static str,
    pub(crate) eq: &'static str,
    pub(crate) compressor: &'static str,
    pub(crate) limiter: &'static str,
    pub(crate) delay: &'static str,
    pub(crate) delay_effect: &'static str,
    pub(crate) reverb: &'static str,
    pub(crate) distortion: &'static str,
    pub(crate) convolve: &'static str,
    pub(crate) saturate: &'static str,
    pub(crate) clip: &'static str,
    pub(crate) sample_player: &'static str,
    pub(crate) materialization_player: &'static str,
    pub(crate) section_transition: &'static str,
    pub(crate) clip_adaptation: &'static str,
    pub(crate) impulse: &'static str,
    pub(crate) voice_envelope: &'static str,
    pub(crate) voice_gate: &'static str,
}

const DSP_PRIMITIVE_VERSIONS: DspPrimitiveVersions = DspPrimitiveVersions {
    oscillator: "2",
    noise: "1",
    gain: "1",
    mix: "1",
    pan: "1",
    svf12: "1",
    eq: "2",
    compressor: "3",
    limiter: "1",
    delay: "1",
    delay_effect: "3",
    reverb: "2",
    distortion: "3",
    convolve: "1",
    saturate: "4",
    clip: "3",
    sample_player: "3",
    materialization_player: "4",
    clip_adaptation: "1",
    section_transition: "2",
    impulse: "1",
    voice_envelope: "2",
    voice_gate: "5",
};

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct EngineProfile {
    resampler_version: &'static str,
    engine_version: &'static str,
    engine_build_hash: String,
    compiler_version: &'static str,
    canonicalizer_version: &'static str,
    default_registry_version: &'static str,
    target_triple: String,
    target_features: [&'static str; 0],
    rust_toolchain: &'static str,
    sample_format: &'static str,
    floating_point_mode: &'static str,
    dsp_primitive_versions: DspPrimitiveVersions,
    analysis_versions: AnalysisVersions,
    default_block_size: usize,
    native_channel_layout: &'static str,
}

fn build_hash(
    cache: &OnceLock<String>,
    open: impl FnOnce() -> std::io::Result<fs::File>,
) -> Result<String> {
    use sha2::{Digest, Sha256};
    if let Some(hash) = cache.get() {
        return Ok(hash.clone());
    }
    let mut hash = Sha256::new();
    std::io::copy(&mut open()?, &mut hash)?;
    Ok(cache
        .get_or_init(|| format!("sha256:{:x}", hash.finalize()))
        .clone())
}

// Live candidate opens run in the same process. Its code stays fixed
// even if an install or rebuild replaces the executable on disk.
static BUILD_HASH: OnceLock<String> = OnceLock::new();

/// Overlap the first executable digest with independent IR validation. The
/// usual engine_profile() call still handles errors and retries synchronously
/// if the helper thread couldn't start or the first file read failed.
pub(crate) fn with_engine_profile<T>(load: impl FnOnce() -> Result<T>) -> Result<T> {
    if BUILD_HASH.get().is_some() {
        return load();
    }
    std::thread::scope(|scope| {
        let _ = std::thread::Builder::new()
            .name("audio-profile".into())
            .spawn_scoped(scope, engine_profile);
        load()
    })
}

pub(crate) fn engine_profile() -> Result<EngineProfile> {
    let build_hash = build_hash(&BUILD_HASH, || fs::File::open(env::current_exe()?))?;
    Ok(EngineProfile {
        resampler_version: crate::audio::resample::RESAMPLER_VERSION,
        engine_version: VERSION,
        engine_build_hash: build_hash,
        compiler_version: crate::COMPILER_VERSION,
        canonicalizer_version: "1",
        default_registry_version: "3",
        target_triple: env::consts::ARCH.to_owned() + "-" + env::consts::OS,
        target_features: [],
        rust_toolchain: option_env!("RUSTC_VERSION").unwrap_or("rust-1.91"),
        sample_format: "f32",
        floating_point_mode: "rust-ieee754-default",
        dsp_primitive_versions: DSP_PRIMITIVE_VERSIONS,
        analysis_versions: ANALYSIS_VERSIONS,
        default_block_size: BLOCK_SIZE,
        native_channel_layout: "stereo",
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ManifestNode {
    pub(crate) explicit_id: Option<String>,
    pub(crate) structural_hash: String,
    pub(crate) purity: String,
    pub(crate) random_stream_id: Option<String>,
}

pub(crate) fn manifest_nodes(graph: &GraphIr) -> BTreeMap<String, ManifestNode> {
    graph
        .nodes
        .iter()
        .map(|(id, node)| {
            (
                id.clone(),
                ManifestNode {
                    explicit_id: node.explicit_id.clone(),
                    structural_hash: node.structural_hash.clone(),
                    purity: node.purity.clone(),
                    random_stream_id: node.random_stream_id.clone(),
                },
            )
        })
        .collect()
}

#[derive(Serialize)]
pub(crate) struct SecondsValue {
    unit: &'static str,
    value: f64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RangeManifest {
    pub(crate) start_frame: u64,
    pub(crate) end_frame: u64,
    pub(crate) start_seconds: SecondsValue,
    pub(crate) end_seconds: SecondsValue,
}

impl RangeManifest {
    pub(crate) fn new(
        start_frame: u64,
        end_frame: u64,
        start_seconds: f64,
        end_seconds: f64,
    ) -> Self {
        Self {
            start_frame,
            end_frame,
            start_seconds: SecondsValue {
                unit: "seconds",
                value: start_seconds,
            },
            end_seconds: SecondsValue {
                unit: "seconds",
                value: end_seconds,
            },
        }
    }
}

#[derive(Debug, Serialize, Clone)]
pub struct MsValue {
    pub unit: &'static str,
    pub value: f64,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct TemporalAccuracy {
    pub kind: &'static str,
    pub processed_from: MsValue,
    pub requested_preroll: MsValue,
    pub effective_preroll: MsValue,
}

pub(crate) fn temporal_accuracy(
    start_seconds: f64,
    processed_from_seconds: f64,
) -> TemporalAccuracy {
    TemporalAccuracy {
        kind: "exact",
        processed_from: MsValue {
            unit: "ms",
            value: processed_from_seconds * 1000.0,
        },
        requested_preroll: MsValue {
            unit: "ms",
            value: start_seconds * 1000.0,
        },
        effective_preroll: MsValue {
            unit: "ms",
            value: (start_seconds - processed_from_seconds) * 1000.0,
        },
    }
}

#[derive(Debug, Serialize, Clone)]
pub struct LatencySecondsValue {
    pub unit: &'static str,
    pub value: f64,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct LatencyManifest {
    pub frames: u64,
    pub seconds: LatencySecondsValue,
}

impl LatencyManifest {
    pub(crate) fn new(frames: usize, sample_rate: u32) -> Self {
        Self {
            frames: frames as u64,
            seconds: LatencySecondsValue {
                unit: "seconds",
                value: frames as f64 / f64::from(sample_rate),
            },
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OutputManifest {
    pub(crate) encoding: String,
    pub(crate) channels: u32,
    pub(crate) native_pcm_hash: String,
    pub(crate) encoded_file_hash: String,
    pub(crate) stems: BTreeMap<String, Value>,
}

impl OutputManifest {
    pub(crate) fn new(
        encoding: String,
        native_pcm_hash: String,
        encoded_file_hash: String,
    ) -> Self {
        Self {
            encoding,
            channels: 2,
            native_pcm_hash,
            encoded_file_hash,
            stems: BTreeMap::new(),
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RenderManifest {
    pub(crate) schema_version: &'static str,
    pub(crate) render_identity_version: &'static str,
    pub(crate) project_hash: String,
    pub(crate) render_hash: String,
    pub(crate) checkpoint: Option<String>,
    pub(crate) target: String,
    pub(crate) latency: LatencyManifest,
    pub(crate) range: RangeManifest,
    pub(crate) sample_rate: u32,
    pub(crate) seed: i64,
    pub(crate) quality: String,
    pub(crate) intent: String,
    pub(crate) measurement_detail: &'static str,
    pub(crate) tail: Value,
    pub(crate) stems: Vec<Value>,
    pub(crate) state_accuracy: &'static str,
    pub(crate) preroll: &'static str,
    pub(crate) engine_profile: EngineProfile,
    pub(crate) nodes: BTreeMap<String, ManifestNode>,
    pub(crate) assets: BTreeMap<String, AssetIr>,
    pub(crate) measurements: Measurements,
    pub(crate) analysis_taps: Vec<AnalysisTapReference>,
    pub(crate) temporal_accuracy: TemporalAccuracy,
    pub(crate) output: OutputManifest,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn successful_build_identity_is_pinned_across_candidate_opens() {
        let cache = OnceLock::new();
        assert!(build_hash(&cache, || Err(std::io::ErrorKind::NotFound.into())).is_err());
        let fixture = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/arrangement-effect-controls.ir.json"
        );
        let expected = crate::ir::canonical::sha256_prefixed(&fs::read(fixture).unwrap());
        assert_eq!(
            build_hash(&cache, || fs::File::open(fixture)).unwrap(),
            expected
        );
        assert_eq!(
            build_hash(&cache, || panic!("reopened the executable")).unwrap(),
            expected
        );
    }

    #[test]
    fn advertised_primitives_match_the_sdk_effect_control_fixture() {
        let authored: Value = serde_json::from_str(include_str!(
            "../../tests/fixtures/arrangement-effect-controls.ir.json"
        ))
        .unwrap();
        let advertised = serde_json::to_value(engine_profile().unwrap()).unwrap();
        for (name, version) in authored["engineProfile"]["dspPrimitiveVersions"]
            .as_object()
            .unwrap()
        {
            assert_eq!(
                &advertised["dspPrimitiveVersions"][name], version,
                "native render profile must advertise the SDK-requested {name} version"
            );
        }
    }
}
