//! Compile canonical voice templates into native per-voice plans. Existing
//! subtractive specializations preserve their arithmetic; ordered graphs admit
//! independent spectral branches, signal multiplication and stereo processing.

#[path = "graph_template.rs"]
mod graph_template;

use super::sample_template::SampleTemplate;
use super::voice::{
    AmpEnvelope, NoiseColor, OscillatorSpec, PitchEnvelopeSpec, SubtractiveSpec, VoiceConstant,
    Waveform,
};
use crate::error::{EngineError, Result};
use crate::ir::control::{assert_voice_constant, is_modulated, parse_modulated};
use crate::ir::types::{GraphIr, InstrumentIr, NodeIr};
use crate::value::{string_param, unit_value};
use serde_json::Value;

pub(crate) enum VoiceTemplate {
    Synth(std::sync::Arc<SubtractiveSpec>),
    Sample(SampleTemplate),
}

impl VoiceTemplate {
    pub(crate) fn nonlinear_latency_frames(&self) -> usize {
        match self {
            Self::Synth(spec) => spec.nonlinear_latency_frames(),
            Self::Sample(_) => 0,
        }
    }
    pub(crate) fn release_seconds(&self) -> f64 {
        match self {
            Self::Synth(spec) => spec.amp_envelope.release_seconds,
            Self::Sample(spec) => spec.release_seconds(),
        }
    }
}

pub(crate) fn compile_voice_template(
    graph: &GraphIr,
    instrument: &InstrumentIr,
) -> Result<VoiceTemplate> {
    // Native validation and session preflight also compile templates. Bound
    // their control expansion before any recursive configuration clones.
    crate::render::preparation::voice_configuration_bytes(graph)?;
    if graph.id != instrument.graph || graph.root != instrument.root {
        return Err(EngineError::new(
            "INVALID_IR",
            "instrument graph/root linkage is invalid",
        ));
    }
    let root = graph
        .nodes
        .get(&graph.root)
        .ok_or_else(|| EngineError::new("INVALID_IR", "voice template root node is missing"))?;
    if root.kind != "voice-gate" || root.inputs.len() != 1 {
        return Err(EngineError::new(
            "INVALID_VOICE_TEMPLATE",
            "voice template root must be a one-input voice-gate",
        ));
    }
    expect_gate_binding(root.parameters.get("velocity"), "velocity")?;
    expect_gate_binding(root.parameters.get("gate"), "gate")?;
    expect_exact_keys(
        &root.parameters,
        &["velocity", "gate", "ampEnvelope", "glide", "mode"],
    )?;
    let one_shot = match root.parameters.get("mode") {
        None => false,
        Some(value) if value.as_str() == Some("one-shot") => true,
        _ => {
            return Err(EngineError::new(
                "INVALID_VOICE_TEMPLATE",
                "synth mode must be one-shot when present",
            ));
        }
    };
    if let Some(source) = graph.nodes.get(&root.inputs[0])
        && source.kind == "voice-sample-player"
    {
        if !source.inputs.is_empty() {
            return Err(EngineError::new(
                "INVALID_VOICE_TEMPLATE",
                "sample voices require a source-only template",
            ));
        }
        if root.parameters.get("glide").is_some() || one_shot {
            return Err(EngineError::new(
                "INVALID_VOICE_TEMPLATE",
                "sample voices do not support glide",
            ));
        }
        let mut spec = SampleTemplate::parse(&source.parameters)?;
        if let Some(value) = root.parameters.get("ampEnvelope") {
            let control = parse_modulated(value, "norm", true)?;
            if control.kind != "adsr" {
                return Err(EngineError::new(
                    "INVALID_VOICE_TEMPLATE",
                    "sample ampEnvelope requires env.adsr",
                ));
            }
            spec.amp_envelope = Some(Box::new(control));
        }
        return Ok(VoiceTemplate::Sample(spec));
    }
    // Retain the arithmetic of already-supported templates. The ordered graph
    // path admits compositional forms the subtractive specialization refuses.
    let specialized = crate::render::preparation::flattened_voice_configuration_bytes(graph)
        .and_then(|_| compile_signal(graph, &root.inputs[0]));
    let mut spec = match specialized {
        Ok(spec) => spec,
        Err(error)
            if matches!(
                error.code,
                "UNSUPPORTED_NODE" | "INVALID_VOICE_TEMPLATE" | "RESOURCE_LIMIT"
            ) =>
        {
            graph_template::compile(graph, &root.inputs[0])?
        }
        Err(error) => return Err(error),
    };
    if spec.oscillators.is_empty() {
        return Err(EngineError::new(
            "INVALID_VOICE_TEMPLATE",
            "voice template emits no signal",
        ));
    }
    // One-shot synths ignore scheduled NoteOff but still honor choke and extent.
    spec.one_shot = one_shot;
    spec.amp_envelope = match root.parameters.get("ampEnvelope") {
        Some(value) => parse_amp_envelope(value)?,
        None => AmpEnvelope::instant(),
    };
    if root.parameters.get("glide").is_some() {
        spec.glide_seconds =
            crate::value::nonnegative_unit(&root.parameters, "glide", "ms")? / 1000.0;
        if spec.glide_seconds > 0.0 && instrument.max_voices != 1 {
            return Err(EngineError::new(
                "INVALID_VOICE_TEMPLATE",
                "glide requires exactly one voice",
            ));
        }
    }
    Ok(VoiceTemplate::Synth(std::sync::Arc::new(spec)))
}

fn compile_signal(graph: &GraphIr, id: &str) -> Result<SubtractiveSpec> {
    let node = graph.nodes.get(id).ok_or_else(|| {
        EngineError::new(
            "INVALID_IR",
            format!("voice template refers to missing node: {id}"),
        )
    })?;
    match node.kind.as_str() {
        "oscillator" => compile_oscillator(node),
        "noise" => compile_noise(node),
        "mix" => {
            if node.inputs.is_empty() {
                return Err(EngineError::new(
                    "INVALID_VOICE_TEMPLATE",
                    "mix needs at least one input",
                ));
            }
            expect_exact_keys(&node.parameters, &[])?;
            let mut result = empty_spec();
            for input in &node.inputs {
                result = merge(result, compile_signal(graph, input)?)?;
            }
            Ok(result)
        }
        "gain" => {
            if node.inputs.len() != 1 {
                return Err(EngineError::new(
                    "INVALID_VOICE_TEMPLATE",
                    "gain needs one input",
                ));
            }
            expect_exact_keys(&node.parameters, &["amount"])?;
            let mut result = compile_signal(graph, &node.inputs[0])?;
            let amount = node
                .parameters
                .get("amount")
                .ok_or_else(|| EngineError::new("INVALID_VOICE_TEMPLATE", "gain amount missing"))?;
            if is_modulated(amount) {
                let control = parse_modulated(amount, "db-gain", true)?;
                for oscillator in &mut result.oscillators {
                    oscillator.gain_controls.push(control.clone());
                }
            } else {
                let amplitude =
                    10.0_f32.powf(unit_value(&node.parameters, "amount", "db-gain")? as f32 / 20.0);
                for oscillator in &mut result.oscillators {
                    oscillator.level *= amplitude;
                }
            }
            Ok(result)
        }
        "multiply-control" => {
            if node.inputs.len() != 1 {
                return Err(EngineError::new(
                    "INVALID_VOICE_TEMPLATE",
                    "multiply-control needs one input",
                ));
            }
            expect_exact_keys(&node.parameters, &["control"])?;
            let value = node.parameters.get("control").ok_or_else(|| {
                EngineError::new("INVALID_CONTROL", "multiply control is missing")
            })?;
            let control = parse_modulated(value, "norm", true)?;
            let mut result = compile_signal(graph, &node.inputs[0])?;
            for oscillator in &mut result.oscillators {
                oscillator.level_controls.push(control.clone());
            }
            Ok(result)
        }
        "multiply-scalar" => {
            if node.inputs.len() != 1 {
                return Err(EngineError::new(
                    "INVALID_VOICE_TEMPLATE",
                    "multiply-scalar needs one input",
                ));
            }
            expect_exact_keys(&node.parameters, &["value"])?;
            let amount = node
                .parameters
                .get("value")
                .and_then(Value::as_f64)
                .ok_or_else(|| {
                    EngineError::new("INVALID_VOICE_TEMPLATE", "multiply-scalar must be numeric")
                })? as f32;
            if !amount.is_finite() {
                return Err(EngineError::new(
                    "INVALID_VOICE_TEMPLATE",
                    "multiply-scalar must be finite",
                ));
            }
            let mut result = compile_signal(graph, &node.inputs[0])?;
            for oscillator in &mut result.oscillators {
                oscillator.level *= amount;
            }
            Ok(result)
        }
        "voice-envelope" => {
            if node.inputs.len() != 1 {
                return Err(EngineError::new(
                    "INVALID_VOICE_TEMPLATE",
                    "voice-envelope needs one input",
                ));
            }
            expect_exact_keys(&node.parameters, &["decay"])?;
            let decay = node.parameters.get("decay").ok_or_else(|| {
                EngineError::new("INVALID_VOICE_TEMPLATE", "voice-envelope decay is missing")
            })?;
            let decay = voice_constant(decay, "ms", "a voice envelope decay")?;
            if matches!(&decay, VoiceConstant::Static(value) if !value.is_finite() || *value <= 0.0)
            {
                return Err(EngineError::new(
                    "INVALID_VOICE_TEMPLATE",
                    "voice-envelope decay must be positive",
                ));
            }
            let mut result = compile_signal(graph, &node.inputs[0])?;
            for oscillator in &mut result.oscillators {
                oscillator.decay_ms = Some(decay.clone());
            }
            Ok(result)
        }
        "saturate" => {
            if node.inputs.len() != 1 {
                return Err(EngineError::new(
                    "INVALID_VOICE_TEMPLATE",
                    "saturate needs one input",
                ));
            }
            expect_exact_keys(&node.parameters, &["amount", "kind"])?;
            if string_param(&node.parameters, "kind")? != "soft" {
                return Err(EngineError::new(
                    "UNSUPPORTED_NODE",
                    "only soft saturation is supported in voice templates",
                ));
            }
            let amount = node.parameters.get("amount").ok_or_else(|| {
                EngineError::new("INVALID_VOICE_TEMPLATE", "saturate amount is missing")
            })?;
            let amount = voice_constant(amount, "norm", "a saturation amount")?;
            if matches!(&amount, VoiceConstant::Static(value) if !(0.0..=1.0).contains(value)) {
                return Err(EngineError::new(
                    "INVALID_VOICE_TEMPLATE",
                    "saturate amount must be within 0..=1",
                ));
            }
            let mut result = compile_signal(graph, &node.inputs[0])?;
            if result.saturation.replace(amount).is_some() {
                return Err(EngineError::new(
                    "INVALID_VOICE_TEMPLATE",
                    "voice template has more than one saturate",
                ));
            }
            Ok(result)
        }
        "impulse" => compile_impulse(node),
        "svf12" => {
            if node.inputs.len() != 1 {
                return Err(EngineError::new(
                    "INVALID_VOICE_TEMPLATE",
                    "svf12 needs one input",
                ));
            }
            expect_exact_keys(&node.parameters, &["mode", "cutoff", "q"])?;
            if string_param(&node.parameters, "mode")? != "lowpass" {
                return Err(EngineError::new(
                    "UNSUPPORTED_NODE",
                    "Milestone 3 voice templates support only lowpass svf12",
                ));
            }
            let mut result = compile_signal(graph, &node.inputs[0])?;
            if result.lowpass_hz.is_some() || result.lowpass_control.is_some() {
                return Err(EngineError::new(
                    "INVALID_VOICE_TEMPLATE",
                    "voice template has more than one filter",
                ));
            }
            let cutoff = node.parameters.get("cutoff").ok_or_else(|| {
                EngineError::new("INVALID_VOICE_TEMPLATE", "filter cutoff missing")
            })?;
            if is_modulated(cutoff) {
                result.lowpass_control = Some(parse_modulated(cutoff, "hz", true)?);
            } else {
                result.lowpass_hz = Some(unit_value(&node.parameters, "cutoff", "hz")? as f32);
            }
            let q = node
                .parameters
                .get("q")
                .ok_or_else(|| EngineError::new("INVALID_VOICE_TEMPLATE", "filter q missing"))?;
            if is_modulated(q) {
                result.lowpass_q_control = Some(parse_modulated(q, "q", true)?);
            } else {
                result.lowpass_q = Some(unit_value(&node.parameters, "q", "q")? as f32);
            }
            Ok(result)
        }
        other => Err(EngineError::new(
            "UNSUPPORTED_NODE",
            format!("unsupported node in voice template: {other}"),
        )),
    }
}

fn compile_oscillator(node: &NodeIr) -> Result<SubtractiveSpec> {
    if !node.inputs.is_empty() {
        return Err(EngineError::new(
            "INVALID_VOICE_TEMPLATE",
            "oscillator has inputs",
        ));
    }
    expect_exact_keys(
        &node.parameters,
        &[
            "wave",
            "frequency",
            "antialias",
            "width",
            "voicePitchEnvelope",
        ],
    )?;
    if node
        .parameters
        .get("antialias")
        .and_then(Value::as_bool)
        .is_none()
    {
        return Err(EngineError::new(
            "INVALID_VOICE_TEMPLATE",
            "oscillator antialias must be boolean",
        ));
    }
    let wave = match string_param(&node.parameters, "wave")? {
        "sine" => Waveform::Sine,
        "saw" => Waveform::Saw,
        "square" => Waveform::Square,
        "triangle" => Waveform::Triangle,
        _ => {
            return Err(EngineError::new(
                "INVALID_VOICE_TEMPLATE",
                "unknown template oscillator wave",
            ));
        }
    };
    let mut oscillator = OscillatorSpec::new(wave);
    oscillator.antialias = node.parameters["antialias"]
        .as_bool()
        .expect("validated above");
    let frequency = node
        .parameters
        .get("frequency")
        .ok_or_else(|| EngineError::new("INVALID_VOICE_TEMPLATE", "oscillator lacks frequency"))?;
    if is_modulated(frequency) {
        oscillator.frequency_control = Some(parse_modulated(frequency, "hz", true)?);
    } else {
        oscillator.frequency_hz = Some(unit_value(&node.parameters, "frequency", "hz")? as f32);
    }
    if let Some(envelope) = node.parameters.get("voicePitchEnvelope") {
        oscillator.pitch_envelope = Some(parse_pitch_envelope(envelope)?);
    }
    if let Some(width) = node.parameters.get("width") {
        if is_modulated(width) {
            oscillator.width_control = Some(parse_modulated(width, "norm", true)?);
        } else {
            let parameters = serde_json::json!({ "width": width });
            oscillator.width = unit_value(&parameters, "width", "norm")?;
        }
    }
    Ok(SubtractiveSpec {
        graph: None,
        oscillators: vec![oscillator],
        amp_envelope: AmpEnvelope::instant(),
        glide_seconds: 0.0,
        one_shot: false,
        lowpass_hz: None,
        lowpass_q: None,
        lowpass_control: None,
        lowpass_q_control: None,
        saturation: None,
    })
}

fn compile_noise(node: &NodeIr) -> Result<SubtractiveSpec> {
    if !node.inputs.is_empty() {
        return Err(EngineError::new(
            "INVALID_VOICE_TEMPLATE",
            "noise has inputs",
        ));
    }
    expect_exact_keys(&node.parameters, &["kind"])?;
    let color = match string_param(&node.parameters, "kind")? {
        "white" => NoiseColor::White,
        "pink" => NoiseColor::Pink,
        "brown" => NoiseColor::Brown,
        "blue" => NoiseColor::Blue,
        "metallic" => NoiseColor::Metallic,
        _ => {
            return Err(EngineError::new(
                "INVALID_VOICE_TEMPLATE",
                "unknown template noise kind",
            ));
        }
    };
    let mut oscillator = OscillatorSpec::new(Waveform::Noise);
    oscillator.frequency_hz = Some(1.0);
    oscillator.noise_color = color;
    Ok(SubtractiveSpec {
        graph: None,
        oscillators: vec![oscillator],
        amp_envelope: AmpEnvelope::instant(),
        glide_seconds: 0.0,
        one_shot: false,
        lowpass_hz: None,
        lowpass_q: None,
        lowpass_control: None,
        lowpass_q_control: None,
        saturation: None,
    })
}

fn empty_spec() -> SubtractiveSpec {
    SubtractiveSpec {
        graph: None,
        oscillators: Vec::new(),
        amp_envelope: AmpEnvelope::instant(),
        glide_seconds: 0.0,
        one_shot: false,
        lowpass_hz: None,
        lowpass_q: None,
        lowpass_control: None,
        lowpass_q_control: None,
        saturation: None,
    }
}

fn compile_impulse(node: &NodeIr) -> Result<SubtractiveSpec> {
    if !node.inputs.is_empty() {
        return Err(EngineError::new(
            "INVALID_VOICE_TEMPLATE",
            "impulse has inputs",
        ));
    }
    expect_exact_keys(&node.parameters, &[])?;
    let mut oscillator = OscillatorSpec::new(Waveform::Impulse);
    oscillator.frequency_hz = Some(1.0);
    Ok(SubtractiveSpec {
        graph: None,
        oscillators: vec![oscillator],
        amp_envelope: AmpEnvelope::instant(),
        glide_seconds: 0.0,
        one_shot: false,
        lowpass_hz: None,
        lowpass_q: None,
        lowpass_control: None,
        lowpass_q_control: None,
        saturation: None,
    })
}

fn parse_amp_envelope(value: &Value) -> Result<AmpEnvelope> {
    let control = parse_modulated(value, "norm", true)?;
    if control.kind != "adsr" {
        return Err(EngineError::new(
            "INVALID_VOICE_TEMPLATE",
            "ampEnvelope currently requires env.adsr",
        ));
    }
    let field = |name: &str| -> Result<f64> {
        control
            .parameters
            .get(name)
            .and_then(crate::value::unit_or_number)
            .ok_or_else(|| {
                EngineError::new(
                    "INVALID_VOICE_TEMPLATE",
                    format!("ampEnvelope {name} must be numeric"),
                )
            })
    };
    let envelope = AmpEnvelope {
        attack_seconds: field("attack")? / 1000.0,
        decay_seconds: field("decay")? / 1000.0,
        sustain: field("sustain")?,
        exponential: control
            .parameters
            .get("curve")
            .and_then(Value::as_str)
            .unwrap_or("exponential")
            == "exponential",
        release_seconds: field("release")? / 1000.0,
    };
    // `AmpEnvelope::validate` owns the range rules; calling it here means a
    // malformed envelope is rejected at build time, not at first render.
    envelope.validate()?;
    Ok(envelope)
}

/// Reads one slot that is fixed for the whole of a voice: a plain unit value,
/// or a voice-constant control the renderer resolves once at NoteOn. A control
/// that is not voice-constant is refused by name here, on the engine's own
/// authority, rather than accepted and silently sampled once.
fn voice_constant(value: &Value, unit: &str, what: &str) -> Result<VoiceConstant> {
    if is_modulated(value) {
        let control = parse_modulated(value, unit, true)?;
        assert_voice_constant(&control, what)?;
        return Ok(VoiceConstant::Control(control));
    }
    let wrapper = serde_json::json!({ "value": value });
    Ok(VoiceConstant::Static(unit_value(&wrapper, "value", unit)?))
}

fn parse_pitch_envelope(value: &Value) -> Result<PitchEnvelopeSpec> {
    let object = value.as_object().ok_or_else(|| {
        EngineError::new(
            "INVALID_VOICE_TEMPLATE",
            "voicePitchEnvelope must be object",
        )
    })?;
    if object.get("kind").and_then(Value::as_str) == Some("voice-pitch-components-v1") {
        if object.len() != 3 || !object.contains_key("from") || !object.contains_key("components") {
            return Err(EngineError::new(
                "INVALID_VOICE_TEMPLATE",
                "compound pitch fields are invalid",
            ));
        }
        let from = voice_constant(&object["from"], "octaves", "compound pitch depth")?;
        if matches!(&from, VoiceConstant::Static(value) if !value.is_finite() || !(-8.0..=8.0).contains(value))
        {
            return Err(EngineError::new(
                "INVALID_VOICE_TEMPLATE",
                "compound pitch depth is out of bounds",
            ));
        }
        let values = object["components"]
            .as_array()
            .filter(|rows| !rows.is_empty() && rows.len() <= 3)
            .ok_or_else(|| {
                EngineError::new(
                    "INVALID_VOICE_TEMPLATE",
                    "compound pitch requires one to three components",
                )
            })?;
        let mut components = Vec::with_capacity(values.len());
        for value in values {
            let row = value
                .as_object()
                .filter(|row| {
                    row.len() == 2 && row.contains_key("weight") && row.contains_key("time")
                })
                .ok_or_else(|| {
                    EngineError::new(
                        "INVALID_VOICE_TEMPLATE",
                        "compound pitch component fields are invalid",
                    )
                })?;
            let weight = voice_constant(&row["weight"], "norm", "compound pitch weight")?;
            let time = voice_constant(&row["time"], "ms", "compound pitch time")?;
            if matches!(&weight, VoiceConstant::Static(value) if !value.is_finite() || !(0.0..=1.0).contains(value))
                || matches!(&time, VoiceConstant::Static(value) if !value.is_finite() || *value <= 0.0)
            {
                return Err(EngineError::new(
                    "INVALID_VOICE_TEMPLATE",
                    "compound pitch component is out of bounds",
                ));
            }
            components.push((weight, time));
        }
        if components
            .iter()
            .all(|(weight, _)| matches!(weight, VoiceConstant::Static(value) if *value == 0.0))
        {
            return Err(EngineError::new(
                "INVALID_VOICE_TEMPLATE",
                "compound pitch weights must have positive sum",
            ));
        }
        let static_sum: f64 = components
            .iter()
            .map(|(weight, _)| match weight {
                VoiceConstant::Static(value) => *value,
                _ => 0.0,
            })
            .sum();
        if static_sum > 1.0 + 1e-12 {
            return Err(EngineError::new(
                "INVALID_VOICE_TEMPLATE",
                "compound pitch weights exceed one",
            ));
        }
        return Ok(PitchEnvelopeSpec {
            from_octaves: from,
            time_ms: None,
            components,
        });
    }
    if object.get("kind").and_then(Value::as_str) != Some("voice-pitch-envelope-v1")
        || object.len() != 3
    {
        return Err(EngineError::new(
            "INVALID_VOICE_TEMPLATE",
            "voicePitchEnvelope kind is invalid",
        ));
    }
    let from = object.get("from").ok_or_else(|| {
        EngineError::new(
            "INVALID_VOICE_TEMPLATE",
            "voicePitchEnvelope from is missing",
        )
    })?;
    let time = object.get("time").ok_or_else(|| {
        EngineError::new(
            "INVALID_VOICE_TEMPLATE",
            "voicePitchEnvelope time is missing",
        )
    })?;
    let time = voice_constant(time, "ms", "a voice pitch envelope time")?;
    if matches!(&time, VoiceConstant::Static(value) if !value.is_finite() || *value <= 0.0) {
        return Err(EngineError::new(
            "INVALID_VOICE_TEMPLATE",
            "voicePitchEnvelope time must be positive",
        ));
    }
    Ok(PitchEnvelopeSpec {
        from_octaves: voice_constant(from, "octaves", "a voice pitch envelope depth")?,
        time_ms: Some(time),
        components: Vec::new(),
    })
}

fn merge(mut left: SubtractiveSpec, right: SubtractiveSpec) -> Result<SubtractiveSpec> {
    if left.lowpass_hz.is_some()
        || right.lowpass_hz.is_some()
        || left.lowpass_control.is_some()
        || right.lowpass_control.is_some()
    {
        return Err(EngineError::new(
            "INVALID_VOICE_TEMPLATE",
            "filter must follow a complete mixed source",
        ));
    }
    left.oscillators.extend(right.oscillators);
    Ok(left)
}

fn expect_exact_keys(value: &Value, allowed: &[&str]) -> Result<()> {
    let object = value.as_object().ok_or_else(|| {
        EngineError::new(
            "INVALID_VOICE_TEMPLATE",
            "node parameters must be an object",
        )
    })?;
    if object.keys().any(|key| !allowed.contains(&key.as_str())) {
        return Err(EngineError::new(
            "UNKNOWN_PARAM",
            "voice template node has unknown parameter",
        ));
    }
    Ok(())
}

fn expect_gate_binding(value: Option<&Value>, source: &str) -> Result<()> {
    let control = parse_modulated(
        value.ok_or_else(|| {
            EngineError::new("INVALID_VOICE_BINDING", "voice-gate binding missing")
        })?,
        "norm",
        true,
    )?;
    let expected = if source == "velocity" {
        "rel-velocity"
    } else {
        "rel-gate"
    };
    if control.kind != expected {
        return Err(EngineError::new(
            "INVALID_VOICE_BINDING",
            "invalid voice-gate control",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod expression_tests {
    use super::*;
    use crate::ir::types::ProjectIr;
    use serde_json::json;

    #[test]
    fn compound_pitch_rejects_invalid_components_and_mode() {
        let project: ProjectIr = serde_json::from_str(include_str!(
            "../../tests/fixtures/playable-archetype.ir.json"
        ))
        .unwrap();
        let instrument = project.instruments.values().next().unwrap();
        let graph = &project.dsp_graphs[&instrument.graph];
        let envelope = graph
            .nodes
            .values()
            .find_map(|node| node.parameters.get("voicePitchEnvelope"))
            .unwrap();
        assert!(parse_pitch_envelope(envelope).is_ok());
        for bad in [
            json!([]),
            json!([{}, {}, {}, {}]),
            json!([{ "weight": {"unit":"norm","value":0}, "time":{"unit":"ms","value":1}}]),
            json!([{ "weight":{"unit":"norm","value":1}, "time":{"unit":"ms","value":0}}]),
            json!([{ "weight":{"unit":"norm","value":2}, "time":{"unit":"ms","value":1}}]),
            json!([
                { "weight":{"unit":"norm","value":0.75}, "time":{"unit":"ms","value":1}},
                { "weight":{"unit":"norm","value":0.75}, "time":{"unit":"ms","value":1}}
            ]),
        ] {
            let mut value = envelope.clone();
            value["components"] = bad;
            assert!(parse_pitch_envelope(&value).is_err());
        }
        let mut value = envelope.clone();
        value["from"] = json!({"unit":"octaves","value":9});
        assert!(parse_pitch_envelope(&value).is_err());
        for mode in [json!(false), json!("loop"), json!(null)] {
            let mut bad = graph.clone();
            bad.nodes.get_mut(&instrument.root).unwrap().parameters["mode"] = mode;
            assert!(compile_voice_template(&bad, instrument).is_err());
        }
    }

    #[test]
    fn voice_expression_admission_checks_glide_units_polyphony_and_curve() {
        // Generated from an ordinary SDK program, never a hand-authored IR.
        let project: ProjectIr = serde_json::from_str(include_str!(
            "../../tests/fixtures/voice-expression-project.ir.json"
        ))
        .unwrap();
        let instrument = project.instruments.values().next().unwrap();
        let graph = &project.dsp_graphs[&instrument.graph];
        assert!(compile_voice_template(graph, instrument).is_ok());
        for value in [
            json!({"unit":"ms","value":-1}),
            json!({"unit":"hz","value":1}),
            json!(null),
            json!(3),
        ] {
            let mut forged = graph.clone();
            forged.nodes.get_mut(&instrument.root).unwrap().parameters["glide"] = value;
            assert!(compile_voice_template(&forged, instrument).is_err());
        }
        let mut poly = instrument.clone();
        poly.max_voices = 2;
        assert!(compile_voice_template(graph, &poly).is_err());
        for value in [json!("bezier"), json!(null), json!(123)] {
            let mut forged = graph.clone();
            forged.nodes.get_mut(&instrument.root).unwrap().parameters["ampEnvelope"]["control"]
                ["parameters"]["curve"] = value;
            assert!(compile_voice_template(&forged, instrument).is_err());
        }
        for curve in ["linear", "exponential"] {
            let mut forged = graph.clone();
            let value = &mut forged.nodes.get_mut(&instrument.root).unwrap().parameters["ampEnvelope"]
                ["control"];
            value["parameters"]["curve"] = json!(curve);
            *value = crate::ir::control::control_json(
                "adsr",
                "norm",
                "voice",
                value["parameters"].clone(),
                vec![],
            );
            let VoiceTemplate::Synth(spec) = compile_voice_template(&forged, instrument).unwrap()
            else {
                panic!("synth")
            };
            assert_eq!(spec.amp_envelope.exponential, curve == "exponential");
        }
    }
}
