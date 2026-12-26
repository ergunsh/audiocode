//! Sample-accurate evaluation of canonical project- and voice-scoped controls.

use super::gain::require_input;
use super::processor::{Inputs, ProcessContext, Processor};
use crate::audio::buffer::AudioBlock;
use crate::error::{EngineError, Result};
use crate::ir::types::ControlIr;
use crate::value::unit_or_number;
use serde_json::Value;
use std::f64::consts::TAU;
use std::sync::Arc;

/// The values a voice-scoped control is evaluated against. `parameters` is the
/// voice's own resolved parameter bindings, sorted by name; a parameter the
/// event did not rebind is simply absent and the control falls back to the
/// default it carries.
#[derive(Clone, Copy)]
pub(crate) struct VoiceControlState<'a> {
    pub(crate) stochastic: Option<&'a super::stochastic_control::State>,
    pub(crate) frequency: f64,
    pub(crate) velocity: f64,
    pub(crate) start_frame: u64,
    pub(crate) release_frame: Option<u64>,
    pub(crate) parameters: &'a [(Arc<str>, f64)],
}

pub(crate) struct MultiplyControl {
    control: ControlIr,
}

impl MultiplyControl {
    pub(crate) fn new(parameters: &Value) -> Result<Self> {
        let value = parameters
            .get("control")
            .ok_or_else(|| EngineError::new("INVALID_IR", "missing control"))?;
        let control: ControlIr =
            serde_json::from_value(value.get("control").cloned().ok_or_else(|| {
                EngineError::new("INVALID_CONTROL", "control-v1 payload missing")
            })?)
            .map_err(|error| {
                EngineError::new("INVALID_CONTROL", format!("malformed control: {error}"))
            })?;
        Ok(Self { control })
    }
}

impl Processor for MultiplyControl {
    fn prepared_state_bytes_bound(&self) -> Result<usize> {
        Ok(0)
    }

    fn initialize(&mut self, _absolute_frame: usize) -> Result<()> {
        Ok(())
    }
    fn process(
        &mut self,
        ctx: &ProcessContext,
        inputs: Inputs<'_>,
        output: &mut AudioBlock,
    ) -> Result<()> {
        let source = require_input(inputs, 0)?;
        #[cfg(feature = "blood")]
        {
            let values = super::blood::controls(ctx.frames, |frame| {
                evaluate_in(
                    &self.control,
                    ctx.sample_rate,
                    (ctx.absolute_frame + frame) as u64,
                    None,
                    ctx.stochastic,
                )
            })?;
            let factors = &values[..ctx.frames];
            super::blood::multiply(
                &source.left,
                &source.right,
                factors,
                factors,
                &mut output.left[..ctx.frames],
                &mut output.right[..ctx.frames],
            )?;
        }
        #[cfg(not(feature = "blood"))]
        for frame in 0..ctx.frames {
            let value = evaluate_in(
                &self.control,
                ctx.sample_rate,
                (ctx.absolute_frame + frame) as u64,
                None,
                ctx.stochastic,
            )? as f32;
            output.left[frame] = source.left[frame] * value;
            output.right[frame] = source.right[frame] * value;
        }
        Ok(())
    }
}

pub(crate) fn evaluate(
    control: &ControlIr,
    sample_rate: u32,
    absolute_frame: u64,
    voice: Option<VoiceControlState<'_>>,
) -> Result<f64> {
    evaluate_in(
        control,
        sample_rate,
        absolute_frame,
        voice,
        voice.and_then(|v| v.stochastic),
    )
}

pub(crate) fn evaluate_in(
    control: &ControlIr,
    sample_rate: u32,
    absolute_frame: u64,
    voice: Option<VoiceControlState<'_>>,
    stochastic: Option<&super::stochastic_control::State>,
) -> Result<f64> {
    let value = match control.kind.as_str() {
        "constant" => literal(&control.parameters, "value")?,
        "curve" | "pattern-curve" => curve(control, sample_rate, absolute_frame, voice)?,
        "exp" => exp(control, sample_rate, absolute_frame, voice)?,
        "adsr" => adsr(control, sample_rate, absolute_frame, voice)?,
        "rel-note" => voice_value(voice)?.frequency,
        "rel-parameter" => {
            let state = voice_value(voice)?;
            let name = control
                .parameters
                .get("name")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    EngineError::new("INVALID_CONTROL", "rel-parameter name is missing")
                })?;
            match state.parameters.iter().find(|(bound, _)| &**bound == name) {
                Some((_, value)) => *value,
                None => literal(&control.parameters, "default")?,
            }
        }
        "rel-velocity" => voice_value(voice)?.velocity,
        "rel-gate" => match voice_value(voice)?.release_frame {
            Some(frame) if absolute_frame >= frame => 0.0,
            _ => 1.0,
        },
        "transpose" => {
            let input = evaluate_in(
                &control.inputs[0],
                sample_rate,
                absolute_frame,
                voice,
                stochastic,
            )?;
            let semitones = match control.inputs.get(1) {
                // A modulated offset is always in octaves; the fixed form keeps
                // its own unit tag.
                Some(offset) => {
                    evaluate_in(offset, sample_rate, absolute_frame, voice, stochastic)? * 12.0
                }
                None => {
                    let offset = control.parameters.get("offset").ok_or_else(|| {
                        EngineError::new("INVALID_CONTROL", "transpose offset missing")
                    })?;
                    let raw = offset.get("value").and_then(Value::as_f64).ok_or_else(|| {
                        EngineError::new("INVALID_CONTROL", "transpose offset value missing")
                    })?;
                    match offset.get("unit").and_then(Value::as_str) {
                        Some("octaves") => raw * 12.0,
                        Some("semitones") => raw,
                        Some("cents") => raw / 100.0,
                        _ => {
                            return Err(EngineError::new(
                                "UNIT_MISMATCH",
                                "transpose offset unit is invalid",
                            ));
                        }
                    }
                }
            };
            input * 2.0_f64.powf(semitones / 12.0)
        }
        "plus" => {
            evaluate_in(
                &control.inputs[0],
                sample_rate,
                absolute_frame,
                voice,
                stochastic,
            )? + evaluate_in(
                &control.inputs[1],
                sample_rate,
                absolute_frame,
                voice,
                stochastic,
            )?
        }
        "minus" => {
            evaluate_in(
                &control.inputs[0],
                sample_rate,
                absolute_frame,
                voice,
                stochastic,
            )? - evaluate_in(
                &control.inputs[1],
                sample_rate,
                absolute_frame,
                voice,
                stochastic,
            )?
        }
        "times" => {
            evaluate_in(
                &control.inputs[0],
                sample_rate,
                absolute_frame,
                voice,
                stochastic,
            )? * literal(&control.parameters, "value")?
        }
        "clamp" => evaluate_in(
            &control.inputs[0],
            sample_rate,
            absolute_frame,
            voice,
            stochastic,
        )?
        .clamp(
            literal(&control.parameters, "lo")?,
            literal(&control.parameters, "hi")?,
        ),
        "map" => map(control, sample_rate, absolute_frame, voice, stochastic)?,
        "lfo" => lfo(control, sample_rate, absolute_frame, voice)?,
        "lfo-rate" => {
            let state = stochastic.ok_or_else(|| {
                EngineError::new(
                    "UNBOUND_CONTROL_STATE",
                    "variable LFO requires prepared phase state",
                )
            })?;
            lfo_at_phase(
                control,
                state.phase(control, sample_rate, absolute_frame, voice)?,
            )?
        }
        "random-unipolar" | "random-bipolar" | "sample-hold" | "random-walk" => {
            let state = stochastic.ok_or_else(|| {
                EngineError::new(
                    "UNBOUND_SEEDED_CONTROL",
                    "stochastic control requires prepared scope state",
                )
            })?;
            let position = if matches!(control.kind.as_str(), "random-unipolar" | "random-bipolar")
            {
                0.0
            } else {
                stochastic_position(control, sample_rate, absolute_frame, voice)?
            };
            state.sample(control, position.floor() as u64, position.fract())?
        }
        other => {
            return Err(EngineError::new(
                "INVALID_CONTROL",
                format!("unsupported control type: {other}"),
            ));
        }
    };
    if value.is_finite() {
        Ok(value)
    } else {
        Err(EngineError::new(
            "INVALID_CONTROL",
            format!("{} produced a non-finite value", control.kind),
        ))
    }
}

fn voice_value(voice: Option<VoiceControlState<'_>>) -> Result<VoiceControlState<'_>> {
    voice.ok_or_else(|| {
        EngineError::new(
            "UNBOUND_VOICE_CONTROL",
            "voice control evaluated without a voice",
        )
    })
}

fn elapsed(
    control: &ControlIr,
    sample_rate: u32,
    frame: u64,
    voice: Option<VoiceControlState<'_>>,
) -> Result<f64> {
    let origin = if control.scope == "voice" {
        voice_value(voice)?.start_frame
    } else {
        0
    };
    Ok(frame.saturating_sub(origin) as f64 / f64::from(sample_rate))
}

fn literal(parameters: &Value, key: &str) -> Result<f64> {
    parameters
        .get(key)
        .and_then(unit_or_number)
        .filter(|value| value.is_finite())
        .ok_or_else(|| {
            EngineError::new(
                "INVALID_CONTROL",
                format!("missing or invalid control literal: {key}"),
            )
        })
}

pub(crate) fn interpolation(from: f64, to: f64, fraction: f64, curve: &str) -> f64 {
    if curve == "exponential" && from > 0.0 && to > 0.0 {
        from * (to / from).powf(fraction)
    } else {
        from + (to - from) * fraction
    }
}

fn curve(
    control: &ControlIr,
    sample_rate: u32,
    frame: u64,
    voice: Option<VoiceControlState<'_>>,
) -> Result<f64> {
    if let Some(curve) = &control.musical_curve {
        let sample = if let Some(rate) = control.parameters.get("rateHz").and_then(Value::as_f64) {
            (frame as f64 * rate / f64::from(sample_rate)).floor() / rate * f64::from(sample_rate)
        } else {
            frame as f64
        };
        return curve.at(
            sample,
            sample_rate,
            control.parameters["interpolation"] == "linear",
        );
    }
    let seconds = elapsed(control, sample_rate, frame, voice)?;
    let time_ms = if let Some(rate) = control.parameters.get("rateHz").and_then(Value::as_f64) {
        (frame as f64 * rate / f64::from(sample_rate)).floor() / rate * 1000.0
    } else {
        seconds * 1000.0
    };
    let points = control
        .parameters
        .get("points")
        .and_then(Value::as_array)
        .ok_or_else(|| EngineError::new("INVALID_CONTROL", "curve points missing"))?;
    let mode = control
        .parameters
        .get("interpolation")
        .and_then(Value::as_str)
        .unwrap_or("linear");
    let first = points
        .first()
        .ok_or_else(|| EngineError::new("INVALID_CONTROL", "curve points empty"))?;
    // Half-open step segments; retain the previous linear endpoint arithmetic.
    // A binary search bounds evaluation cost for long pattern event tables.
    // Fixed field access borrows keys; JSON-pointer traversal allocates decoded
    // token strings, which must not happen inside sample evaluation.
    let index = 1 + points[1..].partition_point(|point| {
        let end = point
            .get("at")
            .and_then(|at| at.get("value"))
            .and_then(Value::as_f64)
            .unwrap_or(f64::INFINITY);
        if mode == "step" {
            end <= time_ms
        } else {
            end < time_ms
        }
    });
    let previous = points.get(index - 1).unwrap_or(first);
    let a = literal(previous, "value")?;
    let Some(next) = points.get(index) else {
        return Ok(a);
    };
    if mode == "step" {
        return Ok(a);
    }
    let start = previous
        .get("at")
        .and_then(|at| at.get("value"))
        .and_then(Value::as_f64)
        .ok_or_else(|| EngineError::new("INVALID_CONTROL", "curve time missing"))?;
    let end = next
        .get("at")
        .and_then(|at| at.get("value"))
        .and_then(Value::as_f64)
        .ok_or_else(|| EngineError::new("INVALID_CONTROL", "curve time missing"))?;
    let fraction = if end == start {
        1.0
    } else {
        ((time_ms - start) / (end - start)).clamp(0.0, 1.0)
    };
    Ok(interpolation(a, literal(next, "value")?, fraction, mode))
}

fn exp(
    control: &ControlIr,
    sample_rate: u32,
    frame: u64,
    voice: Option<VoiceControlState<'_>>,
) -> Result<f64> {
    let duration = literal(&control.parameters, "time")?;
    let fraction = if duration == 0.0 {
        1.0
    } else {
        (elapsed(control, sample_rate, frame, voice)? * 1000.0 / duration).clamp(0.0, 1.0)
    };
    Ok(interpolation(
        literal(&control.parameters, "from")?,
        literal(&control.parameters, "to")?,
        fraction,
        "exponential",
    ))
}

pub(crate) fn adsr_shape(time: f64, attack: f64, decay: f64, sustain: f64, curve: &str) -> f64 {
    if time < attack {
        let p = (time / attack).clamp(0.0, 1.0);
        if curve == "exponential" { p * p } else { p }
    } else if time < attack + decay {
        interpolation(
            1.0,
            sustain,
            ((time - attack) / decay).clamp(0.0, 1.0),
            curve,
        )
    } else {
        sustain
    }
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct Adsr {
    pub(crate) attack_seconds: f64,
    pub(crate) decay_seconds: f64,
    pub(crate) sustain: f64,
    pub(crate) release_seconds: f64,
    pub(crate) exponential: bool,
}

impl Adsr {
    pub(crate) const fn instant() -> Self {
        Self {
            attack_seconds: 0.0,
            decay_seconds: 0.0,
            sustain: 1.0,
            release_seconds: 0.0,
            exponential: false,
        }
    }

    pub(crate) fn validate(&self) -> Result<()> {
        for (name, value) in [
            ("attack_seconds", self.attack_seconds),
            ("decay_seconds", self.decay_seconds),
            ("release_seconds", self.release_seconds),
        ] {
            if !value.is_finite() || value < 0.0 {
                return Err(EngineError::new(
                    "INVALID_INSTRUMENT",
                    format!("{name} must be finite and non-negative"),
                ));
            }
        }
        if !self.sustain.is_finite() || !(0.0..=1.0).contains(&self.sustain) {
            return Err(EngineError::new(
                "INVALID_INSTRUMENT",
                "sustain must be finite and within 0..=1",
            ));
        }
        Ok(())
    }

    /// Resolve immutable literals once when preparing a voice template. The
    /// control evaluator below uses the same arithmetic for an arbitrary graph.
    pub(crate) fn from_control(control: &ControlIr) -> Result<Self> {
        Ok(Self {
            attack_seconds: literal(&control.parameters, "attack")? / 1000.0,
            decay_seconds: literal(&control.parameters, "decay")? / 1000.0,
            sustain: literal(&control.parameters, "sustain")?,
            release_seconds: literal(&control.parameters, "release")? / 1000.0,
            exponential: control
                .parameters
                .get("curve")
                .and_then(Value::as_str)
                .unwrap_or("exponential")
                == "exponential",
        })
    }

    fn curve(self) -> &'static str {
        if self.exponential {
            "exponential"
        } else {
            "linear"
        }
    }

    pub(crate) fn level(self, time: f64) -> f64 {
        adsr_shape(
            time,
            self.attack_seconds,
            self.decay_seconds,
            self.sustain,
            self.curve(),
        )
    }

    pub(crate) fn value_at(
        self,
        sample_rate: u32,
        frame: u64,
        start_frame: u64,
        release_frame: Option<u64>,
    ) -> f64 {
        let time = frame.saturating_sub(start_frame) as f64 / f64::from(sample_rate);
        if let Some(release_frame) = release_frame.filter(|&release_frame| frame >= release_frame) {
            let release_time =
                release_frame.saturating_sub(start_frame) as f64 / f64::from(sample_rate);
            let level = self.level(release_time);
            let fraction = if self.release_seconds == 0.0 {
                1.0
            } else {
                ((time - release_time) / self.release_seconds).clamp(0.0, 1.0)
            };
            interpolation(level, 0.0, fraction, self.curve())
        } else {
            self.level(time)
        }
    }
}

fn adsr(
    control: &ControlIr,
    sample_rate: u32,
    frame: u64,
    voice: Option<VoiceControlState<'_>>,
) -> Result<f64> {
    let voice = voice_value(voice)?;
    Ok(Adsr::from_control(control)?.value_at(
        sample_rate,
        frame,
        voice.start_frame,
        voice.release_frame,
    ))
}

fn pair(parameters: &Value, key: &str) -> Result<[f64; 2]> {
    let values = parameters
        .get(key)
        .and_then(Value::as_array)
        .filter(|values| values.len() == 2)
        .ok_or_else(|| EngineError::new("INVALID_CONTROL", format!("{key} range missing")))?;
    Ok([
        unit_or_number(&values[0])
            .ok_or_else(|| EngineError::new("INVALID_CONTROL", "range value missing"))?,
        unit_or_number(&values[1])
            .ok_or_else(|| EngineError::new("INVALID_CONTROL", "range value missing"))?,
    ])
}

fn map(
    control: &ControlIr,
    sample_rate: u32,
    frame: u64,
    voice: Option<VoiceControlState<'_>>,
    stochastic: Option<&super::stochastic_control::State>,
) -> Result<f64> {
    let [a, b] = pair(&control.parameters, "input")?;
    let [x, y] = pair(&control.parameters, "output")?;
    let denominator = b - a;
    let fraction = if denominator == 0.0 {
        0.0
    } else {
        (evaluate_in(&control.inputs[0], sample_rate, frame, voice, stochastic)? - a) / denominator
    };
    Ok(interpolation(
        x,
        y,
        fraction,
        control
            .parameters
            .get("curve")
            .and_then(Value::as_str)
            .unwrap_or("linear"),
    ))
}

pub(crate) fn stochastic_position(
    control: &ControlIr,
    sample_rate: u32,
    frame: u64,
    voice: Option<VoiceControlState<'_>>,
) -> Result<f64> {
    let value = if let Some(clock) = &control.clock {
        let bars = control.parameters["rate"]["unit"] == "bars";
        let origin = if control.scope == "voice" {
            voice_value(voice)?.start_frame
        } else {
            0
        };
        (clock.coordinate(frame.max(origin), sample_rate, bars)
            - clock.coordinate(origin, sample_rate, bars))
            / literal(&control.parameters, "rate")?
    } else {
        if control.parameters["rate"]["unit"] != "hz" {
            return Err(EngineError::new(
                "INVALID_CONTROL",
                "musical stochastic rate requires a mapped clock",
            ));
        }
        elapsed(control, sample_rate, frame, voice)? * literal(&control.parameters, "rate")?
    };
    if !value.is_finite() || !(0.0..9_007_199_254_740_992.0).contains(&value) {
        return Err(EngineError::new(
            "RESOURCE_LIMIT",
            "stochastic interval is outside its exact counter range",
        ));
    }
    Ok(value)
}

fn lfo(
    control: &ControlIr,
    sample_rate: u32,
    frame: u64,
    voice: Option<VoiceControlState<'_>>,
) -> Result<f64> {
    let phase = if let Some(clock) = &control.clock {
        let bars = control
            .parameters
            .get("rate")
            .and_then(|rate| rate.get("unit"))
            .and_then(Value::as_str)
            == Some("bars");
        let origin = if control.scope == "voice" {
            voice_value(voice)?.start_frame
        } else {
            0
        };
        ((clock.coordinate(frame.max(origin), sample_rate, bars)
            - clock.coordinate(origin, sample_rate, bars))
            / literal(&control.parameters, "rate")?)
        .rem_euclid(1.0)
    } else {
        (elapsed(control, sample_rate, frame, voice)? * literal(&control.parameters, "rate")?)
            .fract()
    };
    lfo_at_phase(control, phase)
}

fn lfo_at_phase(control: &ControlIr, phase: f64) -> Result<f64> {
    Ok(
        match control
            .parameters
            .get("shape")
            .and_then(Value::as_str)
            .unwrap_or("sine")
        {
            "sine" => (TAU * phase).sin(),
            "triangle" => 1.0 - 4.0 * (phase - 0.5).abs(),
            "saw" => 2.0 * phase - 1.0,
            "square" => {
                if phase < literal(&control.parameters, "width").unwrap_or(0.5) {
                    1.0
                } else {
                    -1.0
                }
            }
            _ => return Err(EngineError::new("INVALID_CONTROL", "unsupported lfo shape")),
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ir::control::control_json;
    use serde_json::json;

    const RATE: u32 = 48_000;

    #[test]
    fn stochastic_values_compose_through_mappings_and_use_exact_step_boundaries() {
        let random = control_json(
            "sample-hold",
            "bipolar",
            "project",
            json!({
                "algorithm":"stochastic-control-v1","randomStreamId":"cutoff","seed":null,
                "rate":{"unit":"hz","value":2},"interpolation":"step"
            }),
            vec![],
        );
        let tree = control(control_json(
            "map",
            "hz",
            "project",
            json!({
                "input":[{"unit":"bipolar","value":-1},{"unit":"bipolar","value":1}],
                "output":[{"unit":"hz","value":200},{"unit":"hz","value":800}],"curve":"linear"
            }),
            vec![random],
        ));
        let plan = super::super::stochastic_control::Plan::prepare([&tree]).unwrap();
        let state = super::super::stochastic_control::State::new(plan, 23).unwrap();
        let seed = super::super::stochastic::stream_seed(23, None, "cutoff", None);
        for rate in [44100, 48000, 96000] {
            for frame in [
                u64::from(rate) / 2,
                0,
                u64::from(rate) / 2 - 1,
                u64::from(rate),
                1,
            ] {
                let interval = frame * 2 / u64::from(rate);
                let random = super::super::stochastic::bipolar(seed, interval);
                let expected = 200.0 + (random + 1.0) / 2.0 * 600.0;
                assert_eq!(
                    evaluate_in(&tree, rate, frame, None, Some(&state)).unwrap(),
                    expected
                );
            }
        }
        assert_eq!(
            evaluate(&tree, 48000, 0, None).unwrap_err().code,
            "UNBOUND_SEEDED_CONTROL"
        );
    }

    #[test]
    fn stochastic_musical_periods_follow_mapped_clocks_and_fractional_note_origins() {
        let clock = json!({"tempoMap":{"points":[
            {"atBeats":0,"bpm":{"unit":"bpm","value":600},"curve":"step"},
            {"atBeats":4,"bpm":{"unit":"bpm","value":300},"curve":"step"}
        ]},"meterMap":{"points":[
            {"atBeats":0,"numerator":4,"denominator":4},
            {"atBeats":8,"numerator":3,"denominator":4}
        ]}});
        for rate in [44100, 48000, 96000] {
            let mut voice = held_voice();
            voice.start_frame = u64::from(rate);
            for (scope, unit, period, phase) in [
                ("project", "beats", 2.0, 4.5_f64),
                ("voice", "beats", 2.0, 1.0),
                ("project", "bars", 1.0, 7.0 / 3.0),
                ("voice", "bars", 1.0, 7.0 / 12.0),
            ] {
                let tree = control(control_json(
                    "sample-hold",
                    "bipolar",
                    scope,
                    json!({
                        "algorithm":"stochastic-control-v1","randomStreamId":"mapped","seed":null,
                        "rate":{"unit":unit,"value":period},"interpolation":"linear","clock":clock
                    }),
                    vec![],
                ));
                let plan = super::super::stochastic_control::Plan::prepare([&tree]).unwrap();
                let mut state = super::super::stochastic_control::State::new(plan, 17).unwrap();
                state.bind_note("musical-note", voice.start_frame).unwrap();
                let seed = super::super::stochastic::stream_seed(
                    17,
                    None,
                    "mapped",
                    (scope == "voice").then_some("musical-note"),
                );
                let expected = super::super::stochastic::sample_hold(
                    seed,
                    phase.floor() as u64,
                    phase.fract(),
                    super::super::stochastic::Interpolation::Linear,
                )
                .unwrap();
                let actual = evaluate_in(
                    &tree,
                    rate,
                    u64::from(rate) * 7 / 5,
                    Some(voice),
                    Some(&state),
                )
                .unwrap();
                assert!(
                    (actual - expected).abs() < 2e-14,
                    "{scope}/{unit}/{rate}: {actual} versus {expected}"
                );
            }
        }
    }

    #[test]
    fn musical_lfos_follow_tempo_meter_and_voice_origin_without_mutable_phase() {
        let clock = json!({"tempoMap":{"points":[
            {"atBeats":0,"bpm":{"unit":"bpm","value":600},"curve":"step"},
            {"atBeats":4,"bpm":{"unit":"bpm","value":300},"curve":"step"}
        ]},"meterMap":{"points":[
            {"atBeats":0,"numerator":4,"denominator":4},
            {"atBeats":8,"numerator":3,"denominator":4}
        ]}});
        for rate in [44_100, 48_000, 96_000] {
            let mut voice = held_voice();
            voice.start_frame = u64::from(rate);
            for (scope, unit, period, expected) in [
                ("project", "bars", 1.0, -1.0 / 3.0),
                ("voice", "bars", 1.0, 1.0 / 6.0),
                ("voice", "beats", 4.0, 0.0),
            ] {
                let lfo = control(control_json(
                    "lfo",
                    "bipolar",
                    scope,
                    json!({"shape":"saw","rate":{"unit":unit,"value":period},"clock":clock}),
                    vec![],
                ));
                let frame = u64::from(rate) * 7 / 5;
                let actual = evaluate(&lfo, rate, frame, Some(voice)).unwrap();
                assert!(
                    (actual - expected).abs() < 2e-14,
                    "{scope}/{unit}/{rate}: {actual}"
                );
                assert_eq!(
                    evaluate(&lfo, rate, voice.start_frame, Some(voice)).unwrap(),
                    if scope == "voice" { -1.0 } else { 0.5 }
                );
                assert_eq!(evaluate(&lfo, rate, frame, Some(voice)).unwrap(), actual);
            }
        }
    }

    fn control(value: Value) -> ControlIr {
        serde_json::from_value(value).unwrap()
    }

    fn constant(unit: &str, scope: &str, value: f64) -> Value {
        control_json(
            "constant",
            unit,
            scope,
            json!({ "value": { "unit": unit, "value": value } }),
            vec![],
        )
    }

    /// A voice that started 1000 frames into the render and is still held.
    fn held_voice() -> VoiceControlState<'static> {
        VoiceControlState {
            stochastic: None,
            frequency: 220.0,
            velocity: 0.5,
            start_frame: 1_000,
            release_frame: None,
            parameters: &[],
        }
    }

    fn value_at(tree: Value, frame: u64, voice: Option<VoiceControlState<'_>>) -> f64 {
        evaluate(&control(tree), RATE, frame, voice).unwrap()
    }

    #[test]
    fn step_breakpoints_are_half_open_at_every_output_rate() {
        for rate in [44_100, 48_000, 96_000] {
            let tree = control(control_json(
                "curve",
                "norm",
                "project",
                json!({
                    "points": [{"at":{"unit":"ms","value":0},"value":{"unit":"norm","value":0.1}},
                        {"at":{"unit":"ms","value":83},"value":{"unit":"norm","value":0.6}}],
                    "interpolation":"step"
                }),
                vec![],
            ));
            let first_new = (0.083 * f64::from(rate)).ceil() as u64;
            assert_eq!(evaluate(&tree, rate, first_new - 1, None).unwrap(), 0.1);
            assert_eq!(evaluate(&tree, rate, first_new, None).unwrap(), 0.6);
            assert_eq!(evaluate(&tree, rate, first_new + 1, None).unwrap(), 0.6);
        }
    }

    #[test]
    fn exact_control_rate_ticks_do_not_slip_by_a_sample() {
        let tree = control(control_json(
            "pattern-curve",
            "scalar",
            "project",
            json!({
                "points":[{"at":{"unit":"ms","value":4000},"value":0},
                    {"at":{"unit":"ms","value":5000},"value":1}],
                "interpolation":"linear","rateHz":30
            }),
            vec![],
        ));
        for rate in [44_100, 48_000, 96_000] {
            let tick = u64::from(rate) * 41 / 10;
            assert!((evaluate(&tree, rate, tick, None).unwrap() - 0.1).abs() < 1e-14);
            assert!((evaluate(&tree, rate, tick - 1, None).unwrap() - 2.0 / 30.0).abs() < 1e-14);
        }
    }

    #[test]
    fn pattern_rate_uses_a_global_grid_and_holds_edges() {
        let tree = control(control_json(
            "pattern-curve",
            "scalar",
            "project",
            json!({
                "points":[{"at":{"unit":"ms","value":100},"value":0.2},
                    {"at":{"unit":"ms","value":1100},"value":0.8}],
                "interpolation":"linear","rateHz":13.7
            }),
            vec![],
        ));
        crate::ir::control::validate_control(&tree, false).unwrap();
        for rate in [44_100, 48_000, 96_000] {
            for frame in [0, 1, rate / 10, rate / 2, rate, rate * 2] {
                let seconds = (f64::from(frame) / f64::from(rate) * 13.7).floor() / 13.7;
                let expected = 0.2 + 0.6 * (seconds - 0.1).clamp(0.0, 1.0);
                assert!(
                    (evaluate(&tree, rate, u64::from(frame), None).unwrap() - expected).abs()
                        < 1e-15
                );
            }
        }
    }

    #[test]
    fn arithmetic_composes_over_its_inputs() {
        let sum = control_json(
            "plus",
            "hz",
            "project",
            json!({}),
            vec![
                constant("hz", "project", 400.0),
                constant("hz", "project", 40.0),
            ],
        );
        assert_eq!(value_at(sum.clone(), 0, None), 440.0);

        let scaled = control_json("times", "hz", "project", json!({ "value": 0.5 }), vec![sum]);
        assert_eq!(value_at(scaled.clone(), 0, None), 220.0);

        let clamped = control_json(
            "clamp",
            "hz",
            "project",
            json!({ "lo": { "unit": "hz", "value": 300.0 }, "hi": { "unit": "hz", "value": 800.0 } }),
            vec![scaled],
        );
        assert_eq!(value_at(clamped, 0, None), 300.0);
    }

    #[test]
    fn relative_controls_read_the_voice_they_are_evaluated_for() {
        let voice = VoiceControlState {
            release_frame: Some(2_000),
            ..held_voice()
        };
        assert_eq!(
            value_at(
                control_json("rel-note", "hz", "voice", json!({}), vec![]),
                1_500,
                Some(voice)
            ),
            220.0
        );
        assert_eq!(
            value_at(
                control_json("rel-velocity", "norm", "voice", json!({}), vec![]),
                1_500,
                Some(voice)
            ),
            0.5
        );
        // The gate closes exactly on the release frame, not a sample later.
        let gate = control_json("rel-gate", "norm", "voice", json!({}), vec![]);
        assert_eq!(value_at(gate.clone(), 1_999, Some(voice)), 1.0);
        assert_eq!(value_at(gate, 2_000, Some(voice)), 0.0);
    }

    #[test]
    fn a_parameter_read_prefers_the_voice_binding_over_the_declared_default() {
        let read = control_json(
            "rel-parameter",
            "hz",
            "voice",
            json!({ "name": "cutoff", "default": { "unit": "hz", "value": 500.0 } }),
            vec![],
        );
        // No binding for this voice: the default the control carries stands.
        assert_eq!(value_at(read.clone(), 1_000, Some(held_voice())), 500.0);

        let bound: [(Arc<str>, f64); 2] = [("attack".into(), 12.0), ("cutoff".into(), 2_400.0)];
        let voice = VoiceControlState {
            parameters: &bound,
            ..held_voice()
        };
        assert_eq!(value_at(read.clone(), 1_000, Some(voice)), 2_400.0);
        // The binding is a plain value, so it composes like any other control.
        let doubled = control_json("times", "hz", "voice", json!({ "value": 2.0 }), vec![read]);
        assert_eq!(value_at(doubled, 1_000, Some(voice)), 4_800.0);
    }

    #[test]
    fn a_voice_control_without_a_voice_is_an_unbound_error() {
        let error = evaluate(
            &control(control_json("rel-note", "hz", "voice", json!({}), vec![])),
            RATE,
            0,
            None,
        )
        .unwrap_err();
        assert_eq!(error.code, "UNBOUND_VOICE_CONTROL");
    }

    #[test]
    fn transpose_converts_every_offset_unit_to_one_ratio() {
        for (unit, value, ratio) in [
            ("octaves", 1.0, 2.0),
            ("semitones", 12.0, 2.0),
            ("cents", 1200.0, 2.0),
            ("semitones", -12.0, 0.5),
        ] {
            let transposed = control_json(
                "transpose",
                "hz",
                "project",
                json!({ "offset": { "unit": unit, "value": value } }),
                vec![constant("hz", "project", 440.0)],
            );
            assert!(
                (value_at(transposed, 0, None) - 440.0 * ratio).abs() < 1e-9,
                "{unit} {value}"
            );
        }
    }

    #[test]
    fn an_adsr_runs_attack_decay_sustain_then_release_from_the_voice_origin() {
        let envelope = control_json(
            "adsr",
            "norm",
            "voice",
            json!({
                "attack": { "unit": "ms", "value": 10.0 },
                "decay": { "unit": "ms", "value": 10.0 },
                "sustain": { "unit": "norm", "value": 0.5 },
                "release": { "unit": "ms", "value": 10.0 },
                "curve": "linear",
            }),
            vec![],
        );
        let voice = held_voice();
        let ms = |count: f64| voice.start_frame + (count * f64::from(RATE) / 1000.0) as u64;
        // Timing is measured from the voice's start frame, not the render's.
        assert_eq!(
            value_at(envelope.clone(), voice.start_frame, Some(voice)),
            0.0
        );
        assert!((value_at(envelope.clone(), ms(5.0), Some(voice)) - 0.5).abs() < 1e-6);
        assert!((value_at(envelope.clone(), ms(10.0), Some(voice)) - 1.0).abs() < 1e-6);
        assert!((value_at(envelope.clone(), ms(15.0), Some(voice)) - 0.75).abs() < 1e-6);
        assert!((value_at(envelope.clone(), ms(40.0), Some(voice)) - 0.5).abs() < 1e-6);

        let released = VoiceControlState {
            release_frame: Some(ms(40.0)),
            ..voice
        };
        assert!((value_at(envelope.clone(), ms(45.0), Some(released)) - 0.25).abs() < 1e-6);
        assert!(value_at(envelope, ms(50.0), Some(released)).abs() < 1e-6);
    }

    #[test]
    fn a_project_lfo_runs_from_the_render_origin_and_a_voice_lfo_from_its_note() {
        let shape = |scope: &str| {
            control_json(
                "lfo",
                "bipolar",
                scope,
                json!({ "shape": "saw", "rate": { "unit": "hz", "value": 1.0 } }),
                vec![],
            )
        };
        // One cycle is exactly RATE frames, so a quarter cycle is -0.5 on a saw.
        assert_eq!(value_at(shape("project"), RATE as u64 / 4, None), -0.5);
        let voice = held_voice();
        assert_eq!(
            value_at(shape("voice"), voice.start_frame, Some(voice)),
            -1.0
        );
        assert_eq!(
            value_at(
                shape("voice"),
                voice.start_frame + RATE as u64 / 4,
                Some(voice)
            ),
            -0.5
        );
    }

    #[test]
    fn every_lfo_shape_holds_its_phase_convention_over_one_cycle() {
        // Phase 0 is the scope origin (§6.2 of the API reference). The value
        // each shape takes there is this profile's convention and is pinned
        // here: sine crosses zero rising, saw and triangle both start at their
        // minimum and ramp up, and square starts in its high half.
        for (shape, expected) in [
            ("sine", [0.0, 1.0, 0.0, -1.0]),
            ("triangle", [-1.0, 0.0, 1.0, 0.0]),
            ("saw", [-1.0, -0.5, 0.0, 0.5]),
            ("square", [1.0, 1.0, -1.0, -1.0]),
        ] {
            let lfo = control_json(
                "lfo",
                "bipolar",
                "project",
                json!({ "shape": shape, "rate": { "unit": "hz", "value": 1.0 } }),
                vec![],
            );
            for (quarter, want) in expected.iter().enumerate() {
                let frame = quarter as u64 * u64::from(RATE) / 4;
                let got = value_at(lfo.clone(), frame, None);
                assert!(
                    (got - want).abs() < 1e-6,
                    "{shape} at quarter {quarter}: {got}"
                );
            }
        }
    }

    #[test]
    fn map_rescales_its_input_linearly_and_exponentially() {
        let source = constant("bipolar", "project", 0.0);
        let ranges = json!({
            "input": [{ "unit": "bipolar", "value": -1.0 }, { "unit": "bipolar", "value": 1.0 }],
            "output": [{ "unit": "hz", "value": 100.0 }, { "unit": "hz", "value": 10000.0 }],
        });
        let mut linear = ranges.clone();
        linear["curve"] = json!("linear");
        let mut exponential = ranges;
        exponential["curve"] = json!("exponential");
        // The midpoint is arithmetic for linear and geometric for exponential.
        let mapped = |parameters: Value| {
            value_at(
                control_json("map", "hz", "project", parameters, vec![source.clone()]),
                0,
                None,
            )
        };
        assert!((mapped(linear) - 5_050.0).abs() < 1e-6);
        assert!((mapped(exponential) - 1_000.0).abs() < 1e-6);
    }

    #[test]
    fn a_curve_holds_its_endpoints_and_interpolates_between_points() {
        let points = json!({
            "points": [
                { "at": { "unit": "ms", "value": 0.0 }, "value": { "unit": "norm", "value": 0.0 } },
                { "at": { "unit": "ms", "value": 10.0 }, "value": { "unit": "norm", "value": 1.0 } },
            ],
            "interpolation": "linear",
        });
        let curve = control_json("curve", "norm", "project", points, vec![]);
        assert_eq!(value_at(curve.clone(), 0, None), 0.0);
        assert!((value_at(curve.clone(), (RATE / 200) as u64, None) - 0.5).abs() < 1e-6);
        // Past the last point the curve holds rather than extrapolating.
        assert_eq!(value_at(curve, RATE as u64, None), 1.0);
    }

    #[test]
    fn a_step_curve_never_interpolates_between_its_points() {
        let points = json!({
            "points": [
                { "at": { "unit": "ms", "value": 0.0 }, "value": { "unit": "norm", "value": 0.25 } },
                { "at": { "unit": "ms", "value": 10.0 }, "value": { "unit": "norm", "value": 0.75 } },
            ],
            "interpolation": "step",
        });
        let curve = control_json("curve", "norm", "project", points, vec![]);
        assert_eq!(value_at(curve.clone(), (RATE / 200) as u64, None), 0.25);
        assert_eq!(value_at(curve, RATE as u64, None), 0.75);
    }

    #[test]
    fn an_exp_segment_decays_from_its_start_value_and_holds_its_target() {
        let segment = control_json(
            "exp",
            "norm",
            "voice",
            json!({
                "from": { "unit": "norm", "value": 1.0 },
                "to": { "unit": "norm", "value": 0.25 },
                "time": { "unit": "ms", "value": 10.0 },
            }),
            vec![],
        );
        let voice = held_voice();
        assert_eq!(
            value_at(segment.clone(), voice.start_frame, Some(voice)),
            1.0
        );
        // Exponential interpolation puts the geometric mean at the midpoint.
        assert!(
            (value_at(
                segment.clone(),
                voice.start_frame + (RATE / 200) as u64,
                Some(voice)
            ) - 0.5)
                .abs()
                < 1e-6
        );
        assert!(
            (value_at(segment, voice.start_frame + RATE as u64, Some(voice)) - 0.25).abs() < 1e-6
        );
    }

    #[test]
    fn a_non_finite_result_is_refused_rather_than_rendered() {
        // 0 Hz cannot come from the SDK, but the evaluator must not hand a
        // non-finite value to a DSP node whatever reaches it.
        let divergent = control_json(
            "times",
            "hz",
            "project",
            json!({ "value": f64::MAX }),
            vec![constant("hz", "project", f64::MAX)],
        );
        let error = evaluate(&control(divergent), RATE, 0, None).unwrap_err();
        assert_eq!(error.code, "INVALID_CONTROL");
    }
}
