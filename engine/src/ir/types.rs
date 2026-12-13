//! Serde types for the canonical project IR (schema 2.27). These are plain
//! data: no filesystem access, no validation logic, no DSP behavior.

use super::route_control::RouteValue;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ProjectIr {
    pub(crate) schema_version: String,
    pub(crate) engine_profile: EngineProfileRequest,
    #[serde(default)]
    pub(crate) assets: BTreeMap<String, AssetIr>,
    #[serde(default)]
    pub(crate) materializations: BTreeMap<String, MaterializationIr>,
    pub(crate) dsp_graphs: BTreeMap<String, GraphIr>,
    #[serde(default)]
    pub(crate) instruments: BTreeMap<String, InstrumentIr>,
    #[serde(default)]
    pub(crate) patterns: BTreeMap<String, PatternIr>,
    #[serde(default)]
    pub(crate) sections: BTreeMap<String, SectionIr>,
    #[serde(default)]
    pub(crate) clips: BTreeMap<String, ClipIr>,
    #[serde(default)]
    pub(crate) arrangements: BTreeMap<String, ArrangementIr>,
    #[serde(default)]
    pub(crate) effects: BTreeMap<String, EffectIr>,
    #[serde(rename = "tempoMap")]
    pub(crate) _tempo_map: Value,
    #[serde(rename = "meterMap")]
    pub(crate) _meter_map: Value,
    #[serde(default)]
    pub(crate) buses: BTreeMap<String, BusIr>,
    #[serde(default)]
    pub(crate) masters: BTreeMap<String, MasterIr>,
    pub(crate) roots: RootsIr,
    #[serde(default)]
    pub(crate) aliases: BTreeMap<String, String>,
    pub(crate) standalone: StandaloneIr,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct EngineProfileRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) resampler_version: Option<String>,
    pub(crate) engine_version: String,
    pub(crate) compiler_version: String,
    pub(crate) canonicalizer_version: String,
    pub(crate) default_registry_version: String,
    pub(crate) sample_format: String,
    pub(crate) default_block_size: usize,
    pub(crate) native_channel_layout: String,
    pub(crate) dsp_primitive_versions: BTreeMap<String, String>,
    #[serde(default)]
    pub(crate) control_versions: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AssetIr {
    pub logical_name: String,
    pub source_hash: String,
    pub pcm_hash: String,
    pub channels: usize,
    pub sample_rate: u32,
    pub frames: usize,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct MaterializationIr {
    pub(crate) id: String,
    pub(crate) kind: String,
    pub(crate) instrument: Value,
    pub(crate) graph: String,
    pub(crate) root: String,
    pub(crate) note_hz: Value,
    pub(crate) velocity: Value,
    pub(crate) parameters: Value,
    pub(crate) duration_ms: f64,
    pub(crate) tail_ms: f64,
    pub(crate) seed: Value,
    pub(crate) structural_hash: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct GraphIr {
    pub(crate) id: String,
    pub(crate) root: String,
    pub(crate) nodes: BTreeMap<String, NodeIr>,
    #[serde(default)]
    pub(crate) aliases: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct NodeIr {
    pub(crate) id: String,
    #[serde(rename = "type")]
    pub(crate) kind: String,
    pub(crate) parameters: Value,
    pub(crate) inputs: Vec<String>,
    pub(crate) structural_hash: String,
    pub(crate) explicit_id: Option<String>,
    pub(crate) purity: String,
    pub(crate) random_stream_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(try_from = "ControlWire")]
pub(crate) struct ControlIr {
    pub(crate) kind: String,
    pub(crate) unit: String,
    pub(crate) scope: String,
    pub(crate) parameters: Value,
    pub(crate) inputs: Vec<ControlIr>,
    pub(crate) structural_hash: String,
    pub(crate) clock: Option<std::sync::Arc<super::clock::MusicalClock>>,
    pub(crate) musical_curve: Option<std::sync::Arc<super::clock::MusicalCurve>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ControlWire {
    #[serde(rename = "type")]
    kind: String,
    unit: String,
    scope: String,
    parameters: Value,
    #[serde(default)]
    inputs: Vec<ControlIr>,
    structural_hash: String,
}
impl TryFrom<ControlWire> for ControlIr {
    type Error = String;
    fn try_from(wire: ControlWire) -> std::result::Result<Self, Self::Error> {
        let clock = wire
            .parameters
            .get("clock")
            .map(super::clock::MusicalClock::from_value)
            .transpose()
            .map_err(|e| format!("{}: {}", e.code, e.message))?
            .map(std::sync::Arc::new);
        let musical_curve = if wire.kind == "pattern-curve" {
            clock
                .as_ref()
                .map(|clock| super::clock::MusicalCurve::new(clock, &wire.parameters))
                .transpose()
                .map_err(|e| format!("{}: {}", e.code, e.message))?
                .map(std::sync::Arc::new)
        } else {
            None
        };
        Ok(Self {
            kind: wire.kind,
            unit: wire.unit,
            scope: wire.scope,
            parameters: wire.parameters,
            inputs: wire.inputs,
            structural_hash: wire.structural_hash,
            clock,
            musical_curve,
        })
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct BusIr {
    pub(crate) id: String,
    pub(crate) inputs: Vec<BusInputIr>,
    pub(crate) chain: Vec<String>,
    pub(crate) gain_db: RouteValue,
    pub(crate) pan: RouteValue,
    pub(crate) duck: NullableDuckIr,
    pub(crate) width: NullableWidthIr,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub(crate) enum NullableWidthIr {
    Value(WidthIr),
    Null(()),
}

impl NullableWidthIr {
    pub(crate) fn as_ref(&self) -> Option<&WidthIr> {
        match self {
            Self::Value(value) => Some(value),
            Self::Null(()) => None,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct WidthIr {
    pub(crate) amount: RouteValue,
    pub(crate) mono_below_hz: NullableFrequencyIr,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub(crate) enum NullableFrequencyIr {
    Value(f64),
    Null(()),
}

impl NullableFrequencyIr {
    pub(crate) fn as_option(&self) -> Option<f64> {
        match self {
            Self::Value(value) => Some(*value),
            Self::Null(()) => None,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub(crate) enum NullableDuckIr {
    Value(DuckIr),
    Null(()),
}

impl NullableDuckIr {
    pub(crate) fn as_ref(&self) -> Option<&DuckIr> {
        match self {
            Self::Value(value) => Some(value),
            Self::Null(()) => None,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DuckIr {
    pub(crate) source: DuckSourceIr,
    pub(crate) amount_db: f64,
    pub(crate) attack_ms: f64,
    pub(crate) release_ms: f64,
    pub(crate) hold_ms: f64,
    pub(crate) detector: String,
    pub(crate) band: NullableDuckBandIr,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum DuckSourceIr {
    Bus { bus: String },
    PlacedPattern { patterns: Vec<String> },
    GhostPattern { sources: Vec<SectionSourceIr> },
}

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub(crate) enum NullableDuckBandIr {
    Value(DuckBandIr),
    Null(()),
}

impl NullableDuckBandIr {
    pub(crate) fn as_ref(&self) -> Option<&DuckBandIr> {
        match self {
            Self::Value(value) => Some(value),
            Self::Null(()) => None,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DuckBandIr {
    pub(crate) low_hz: f64,
    pub(crate) high_hz: f64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum BusInputIr {
    Arrangement {
        arrangement: String,
    },
    Bus {
        bus: String,
    },
    Send {
        source: String,
        level_db: RouteValue,
        pre_fader: bool,
    },
    Clip {
        clip: String,
    },
    Graph {
        graph: String,
        root: String,
    },
    Playable {
        patterns: Vec<String>,
    },
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct MasterIr {
    pub(crate) id: String,
    pub(crate) input: String,
    pub(crate) chain: Vec<String>,
    pub(crate) ceiling_dbtp: Option<f64>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(
    tag = "type",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum EffectIr {
    Eq {
        id: String,
        bands: Vec<EqBandIr>,
        structural_hash: String,
    },
    Compressor(Box<CompressorEffectIr>),
    Limiter(Box<LimiterEffectIr>),
    Delay(Box<DelayEffectIr>),
    Reverb(Box<ReverbEffectIr>),
    Distortion(Box<DistortionEffectIr>),
    #[serde(rename = "wasm-v1")]
    Wasm(Box<WasmEffectIr>),
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CompressorEffectIr {
    pub(crate) id: String,
    pub(crate) threshold: Value,
    pub(crate) ratio: Value,
    pub(crate) attack: Value,
    pub(crate) release: Value,
    pub(crate) knee: Value,
    pub(crate) makeup: Value,
    pub(crate) detector: String,
    pub(crate) lookahead: Value,
    pub(crate) structural_hash: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct LimiterEffectIr {
    pub(crate) id: String,
    pub(crate) ceiling: Value,
    pub(crate) release: Value,
    pub(crate) lookahead: Value,
    pub(crate) structural_hash: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DelayEffectIr {
    pub(crate) id: String,
    pub(crate) time: Value,
    pub(crate) feedback: Value,
    pub(crate) damping: Value,
    pub(crate) stereo: String,
    pub(crate) mix: Value,
    pub(crate) max_tail: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) clock: Option<Value>,
    pub(crate) structural_hash: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ReverbEffectIr {
    pub(crate) id: String,
    pub(crate) size: Value,
    pub(crate) decay: Value,
    pub(crate) damping: Value,
    pub(crate) predelay: Value,
    pub(crate) mix: Value,
    pub(crate) max_tail: Value,
    pub(crate) structural_hash: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DistortionEffectIr {
    pub(crate) id: String,
    pub(crate) drive: Value,
    pub(crate) kind: String,
    pub(crate) mix: Value,
    pub(crate) structural_hash: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct WasmEffectIr {
    pub(crate) id: String,
    pub(crate) wasm: String,
    pub(crate) parameters: Vec<WasmParameterIr>,
    pub(crate) max_tail: Value,
    pub(crate) structural_hash: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct WasmParameterIr {
    pub(crate) key: String,
    pub(crate) unit: String,
    pub(crate) min: Value,
    pub(crate) max: Value,
    pub(crate) value: Value,
}

impl EffectIr {
    pub(crate) fn id(&self) -> &str {
        match self {
            Self::Eq { id, .. } => id,
            Self::Compressor(effect) => &effect.id,
            Self::Limiter(effect) => &effect.id,
            Self::Delay(effect) => &effect.id,
            Self::Reverb(effect) => &effect.id,
            Self::Distortion(effect) => &effect.id,
            Self::Wasm(effect) => &effect.id,
        }
    }

    pub(crate) fn structural_hash(&self) -> &str {
        match self {
            Self::Eq {
                structural_hash, ..
            } => structural_hash,
            Self::Compressor(effect) => &effect.structural_hash,
            Self::Limiter(effect) => &effect.structural_hash,
            Self::Delay(effect) => &effect.structural_hash,
            Self::Reverb(effect) => &effect.structural_hash,
            Self::Distortion(effect) => &effect.structural_hash,
            Self::Wasm(effect) => &effect.structural_hash,
        }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "kebab-case", deny_unknown_fields)]
pub(crate) enum EqBandIr {
    Peak {
        frequency: Value,
        gain: Value,
        q: Value,
    },
    LowShelf {
        frequency: Value,
        gain: Value,
    },
    HighShelf {
        frequency: Value,
        gain: Value,
    },
    Highpass {
        frequency: Value,
        q: Value,
    },
    Lowpass {
        frequency: Value,
        q: Value,
    },
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct RootsIr {
    pub(crate) arrangement: String,
    pub(crate) master: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct StandaloneIr {
    pub(crate) source_kind: String,
    pub(crate) duration_seconds: Option<f64>,
    pub(crate) materialization: Option<String>,
    pub(crate) playable: Option<PlayableStandaloneIr>,
    pub(crate) arrangement: Option<ArrangementStandaloneIr>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ArrangementStandaloneIr {
    pub(crate) duration_beats: BeatRationalIr,
    pub(crate) tail_seconds: f64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PlayableStandaloneIr {
    /// One entry per layer, canonically ordered by pattern ID. Layers are
    /// summed into the master bus and each owns an independent voice pool.
    pub(crate) sources: Vec<PlayableSourceIr>,
    /// The maximum note end across every layer.
    pub(crate) duration_beats: BeatRationalIr,
    /// Amplitude tail after the last NoteOff: the longest layer release. The
    /// render duration adds this so a release is not truncated.
    pub(crate) tail_seconds: f64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PlayableSourceIr {
    pub(crate) pattern: String,
    pub(crate) instrument: String,
    /// This layer's level in dB, applied to its summed voices.
    pub(crate) gain_db: f64,
    /// This layer's declared musical extent. It is at least the layer's last
    /// note end, and for a pattern layer it is the whole cycle span, so a loop
    /// whose final slot is a rest still tiles.
    pub(crate) duration_beats: BeatRationalIr,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SectionIr {
    pub(crate) id: String,
    pub(crate) length_beats: BeatRationalIr,
    pub(crate) sources: Vec<SectionSourceIr>,
    pub(crate) clips: Vec<String>,
    #[serde(default, deserialize_with = "super::arrangement::optional_transition")]
    pub(crate) transition_in: Option<super::arrangement::TransitionIr>,
    #[serde(default, deserialize_with = "super::arrangement::optional_transition")]
    pub(crate) transition_out: Option<super::arrangement::TransitionIr>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ClipIr {
    pub(crate) id: String,
    pub(crate) source_kind: String,
    pub(crate) asset: Value,
    pub(crate) materialization: Value,
    pub(crate) graph: String,
    pub(crate) root: String,
    pub(crate) timeline_start: BeatRationalIr,
    pub(crate) timeline_duration: BeatRationalIr,
    pub(crate) coordinate_scope: String,
    pub(crate) gain_db: f64,
    #[serde(default)]
    pub(crate) adaptation: Option<crate::audio::clip_adaptation::ClipAdaptation>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SectionSourceIr {
    #[serde(flatten)]
    pub(crate) source: PlayableSourceIr,
    pub(crate) cycle_beats: BeatRationalIr,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct BeatRationalIr {
    pub(crate) numerator: String,
    pub(crate) denominator: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct InstrumentIr {
    pub(crate) id: String,
    pub(crate) graph: String,
    pub(crate) root: String,
    pub(crate) max_voices: usize,
    pub(crate) steal: String,
    pub(crate) choke_group: Option<String>,
    pub(crate) random_stream_id: Option<String>,
    pub(crate) articulations: Vec<String>,
    pub(crate) parameters: Vec<InstrumentParameterIr>,
    pub(crate) variants: Vec<InstrumentVariantIr>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct InstrumentVariantIr {
    pub(crate) name: String,
    pub(crate) parameters: EventParameterBindingIr,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct InstrumentParameterIr {
    pub(crate) name: String,
    pub(crate) path: String,
    pub(crate) unit: Option<String>,
    pub(crate) default: Value,
    pub(crate) min: Option<Value>,
    pub(crate) max: Option<Value>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PatternIr {
    pub(crate) id: String,
    pub(crate) kind: String,
    pub(crate) instrument: String,
    pub(crate) events: Vec<PatternEventIr>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PatternEventIr {
    pub(crate) id: String,
    pub(crate) onset: BeatRationalIr,
    pub(crate) pitch: PitchIr,
    pub(crate) duration: BeatRationalIr,
    pub(crate) velocity: f32,
    pub(crate) gate: f64,
    pub(crate) articulation: Option<String>,
    pub(crate) occurrence_index: usize,
    #[serde(default)]
    pub(crate) sample_index: Option<usize>,
    /// Parameter values this event rebinds, absent when it rebinds none.
    #[serde(default)]
    pub(crate) parameters: Option<EventParameterBindingIr>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct EventParameterBindingIr {
    pub(crate) kind: String,
    /// Named instrument preset applied before the explicit values below.
    #[serde(default)]
    pub(crate) variant: Option<String>,
    /// Declared parameter name to the value this event binds it to. A
    /// `BTreeMap` keeps iteration ordered, so the values a voice receives do
    /// not depend on the order they were parsed in.
    pub(crate) values: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PitchIr {
    pub(crate) midi: i16,
    pub(crate) frequency_hz: f32,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ArrangementIr {
    pub(crate) id: String,
    pub(crate) items: Vec<ArrangementItemIr>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub(crate) enum ArrangementItemIr {
    Section {
        #[serde(rename = "instanceId")]
        instance_id: String,
        section: String,
        #[serde(rename = "repeatIndex")]
        repeat_index: usize,
        #[serde(rename = "localOverrides", default)]
        local_overrides: Vec<SectionOverrideIr>,
        #[serde(
            rename = "transitionIn",
            default,
            deserialize_with = "super::arrangement::optional_transition"
        )]
        transition_in: Option<super::arrangement::TransitionIr>,
        #[serde(
            rename = "transitionOut",
            default,
            deserialize_with = "super::arrangement::optional_transition"
        )]
        transition_out: Option<super::arrangement::TransitionIr>,
    },
    Clip {
        #[serde(rename = "instanceId")]
        instance_id: String,
        clip: String,
    },
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SectionOverrideIr {
    pub(crate) replacement_section: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Lockfile {
    pub(crate) schema_version: String,
    pub(crate) samples: BTreeMap<String, AssetIr>,
}
