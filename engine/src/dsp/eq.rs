//! Zero-latency mix EQ. Static bands retain RBJ arithmetic; moving bands use
//! trapezoidal state-variable integrators with independent stereo histories.

use crate::audio::buffer::DecodedAudio;
use crate::dsp::processor::EffectProcessor;
use crate::error::{EngineError, Result};
use crate::ir::effect_control::{EffectParameter, EffectUnit};
use crate::ir::types::{EffectIr, EqBandIr};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::f64::consts::PI;

const CHECKPOINT_FIXED_BYTES_BOUND: usize = 4 * 1024;
const CHECKPOINT_BAND_BYTES_BOUND: usize = 256;

#[cfg(test)]
use std::sync::Mutex;

#[cfg(test)]
thread_local! {
    pub(crate) static EXECUTED_FRAMES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
pub(crate) static EXECUTED_FRAMES_TEST_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Copy)]
struct Coefficients {
    b0: f64,
    b1: f64,
    b2: f64,
    a1: f64,
    a2: f64,
}

#[derive(Clone, Default)]
struct State {
    z1: f64,
    z2: f64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct StateCheckpoint {
    z1_bits: String,
    z2_bits: String,
}

impl State {
    fn checkpoint(&self) -> StateCheckpoint {
        StateCheckpoint {
            z1_bits: self.z1.to_bits().to_string(),
            z2_bits: self.z2.to_bits().to_string(),
        }
    }

    fn restore(checkpoint: StateCheckpoint) -> Result<Self> {
        let parse = |bits: &str| {
            let parsed = bits.parse::<u64>().map_err(|_| {
                EngineError::new(
                    "INVALID_CHECKPOINT",
                    "EQ checkpoint accumulator bits are malformed",
                )
            })?;
            if parsed.to_string() != bits {
                return Err(EngineError::new(
                    "INVALID_CHECKPOINT",
                    "EQ checkpoint accumulator bits are not canonical",
                ));
            }
            Ok(f64::from_bits(parsed))
        };
        let state = Self {
            z1: parse(&checkpoint.z1_bits)?,
            z2: parse(&checkpoint.z2_bits)?,
        };
        if !state.z1.is_finite() || !state.z2.is_finite() {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "EQ checkpoint state must be finite",
            ));
        }
        Ok(state)
    }
}

struct BandProcessor {
    coefficients: Option<Coefficients>,
    moving: Option<MovingBand>,
    left: State,
    right: State,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BandCheckpoint {
    band_index: usize,
    left: StateCheckpoint,
    right: StateCheckpoint,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    mode: Option<String>,
}

struct MovingBand {
    shape: &'static str,
    frequency: EffectParameter,
    gain: Option<EffectParameter>,
    q: Option<EffectParameter>,
    cached: Option<([f64; 3], SvfCoefficients)>,
}

#[derive(Clone, Copy)]
struct SvfCoefficients {
    a1: f64,
    a2: f64,
    a3: f64,
    m0: f64,
    m1: f64,
    m2: f64,
}

impl MovingBand {
    fn prepare(band: &EqBandIr) -> Result<Self> {
        let (shape, frequency, gain, q) = match band {
            EqBandIr::Peak { frequency, gain, q } => ("peak", frequency, Some(gain), Some(q)),
            EqBandIr::LowShelf { frequency, gain } => ("low-shelf", frequency, Some(gain), None),
            EqBandIr::HighShelf { frequency, gain } => ("high-shelf", frequency, Some(gain), None),
            EqBandIr::Lowpass { frequency, q } => ("lowpass", frequency, None, Some(q)),
            EqBandIr::Highpass { frequency, q } => ("highpass", frequency, None, Some(q)),
        };
        Ok(Self {
            shape,
            frequency: EffectParameter::prepare(frequency, EffectUnit::Frequency)?,
            gain: gain
                .map(|v| EffectParameter::prepare(v, EffectUnit::Gain))
                .transpose()?,
            q: q.map(|v| EffectParameter::prepare(v, EffectUnit::Q))
                .transpose()?,
            cached: None,
        })
    }

    fn is_static(&self) -> bool {
        self.frequency.static_value().is_some()
            && self
                .gain
                .as_ref()
                .is_none_or(|p| p.static_value().is_some())
            && self.q.as_ref().is_none_or(|p| p.static_value().is_some())
    }

    fn at(&mut self, sample_rate: u32, frame: usize) -> Result<SvfCoefficients> {
        let frequency = self.frequency.at(sample_rate, frame)?;
        let gain = self
            .gain
            .as_ref()
            .map(|p| p.at(sample_rate, frame))
            .transpose()?
            .unwrap_or(0.0);
        let q = self
            .q
            .as_ref()
            .map(|p| p.at(sample_rate, frame))
            .transpose()?
            .unwrap_or(std::f64::consts::FRAC_1_SQRT_2);
        let values = [frequency, gain, q];
        if let Some((cached, coefficients)) = self.cached
            && cached == values
        {
            return Ok(coefficients);
        }
        // Trapezoidal two-integrator SVF (Cytomic/Simper). Only coefficients
        // move; the integrator pair remains in the same energy coordinates.
        let mut g = (PI * frequency.clamp(1.0, f64::from(sample_rate) * 0.499)
            / f64::from(sample_rate))
        .tan();
        let a = 10.0_f64.powf(gain / 40.0);
        let mut k = 1.0 / q;
        let (m0, m1, m2) = match self.shape {
            "lowpass" => (0.0, 0.0, 1.0),
            "highpass" => (1.0, -k, -1.0),
            "peak" => {
                k /= a;
                (1.0, k * (a * a - 1.0), 0.0)
            }
            "low-shelf" => {
                g /= a.sqrt();
                k = std::f64::consts::SQRT_2;
                (1.0, k * (a - 1.0), a * a - 1.0)
            }
            "high-shelf" => {
                g *= a.sqrt();
                k = std::f64::consts::SQRT_2;
                (a * a, k * (1.0 - a) * a, 1.0 - a * a)
            }
            _ => unreachable!("validated EQ shape"),
        };
        let a1 = 1.0 / (1.0 + g * (g + k));
        let coefficients = SvfCoefficients {
            a1,
            a2: g * a1,
            a3: g * g * a1,
            m0,
            m1,
            m2,
        };
        if [
            coefficients.a1,
            coefficients.a2,
            coefficients.a3,
            m0,
            m1,
            m2,
        ]
        .iter()
        .any(|v| !v.is_finite())
        {
            return Err(EngineError::new(
                "INVALID_UNIT_VALUE",
                "moving EQ parameters produce invalid coefficients",
            ));
        }
        self.cached = Some((values, coefficients));
        Ok(coefficients)
    }
}

impl SvfCoefficients {
    fn process(self, sample: f32, state: &mut State) -> Result<f32> {
        let input = f64::from(sample);
        let v3 = input - state.z2;
        let v1 = self.a1 * state.z1 + self.a2 * v3;
        let v2 = state.z2 + self.a2 * state.z1 + self.a3 * v3;
        state.z1 = 2.0 * v1 - state.z1;
        state.z2 = 2.0 * v2 - state.z2;
        let output = (self.m0 * input + self.m1 * v1 + self.m2 * v2) as f32;
        if !output.is_finite() || !state.z1.is_finite() || !state.z2.is_finite() {
            return Err(EngineError::new(
                "INVALID_UNIT_VALUE",
                "moving EQ state or output became non-finite",
            ));
        }
        Ok(output)
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CheckpointState {
    kind: String,
    version: String,
    bands: Vec<BandCheckpoint>,
}

pub(crate) struct EqEffectProcessor {
    bands: Vec<BandProcessor>,
}

fn unit(value: &Value, expected: &str) -> Result<f64> {
    if value.get("kind").is_some() {
        let unit = match expected {
            "hz" => EffectUnit::Frequency,
            "db-gain" => EffectUnit::Gain,
            "q" => EffectUnit::Q,
            _ => unreachable!("EQ unit"),
        };
        return EffectParameter::prepare(value, unit)?
            .static_value()
            .ok_or_else(|| {
                EngineError::new(
                    "INVALID_CONTROL",
                    "moving EQ requires its state-variable processor",
                )
            });
    }
    if value.get("unit").and_then(Value::as_str) != Some(expected) {
        return Err(EngineError::new(
            "UNIT_MISMATCH",
            format!("EQ value requires {expected}"),
        ));
    }
    value
        .get("value")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
        .ok_or_else(|| EngineError::new("INVALID_UNIT_VALUE", "EQ value must be finite"))
}

fn normalize(b0: f64, b1: f64, b2: f64, a0: f64, a1: f64, a2: f64) -> Result<Coefficients> {
    let values = [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
    if values.iter().any(|value| !value.is_finite()) {
        return Err(EngineError::new(
            "INVALID_UNIT_VALUE",
            "EQ parameters produce invalid coefficients",
        ));
    }
    Ok(Coefficients {
        b0: values[0],
        b1: values[1],
        b2: values[2],
        a1: values[3],
        a2: values[4],
    })
}

fn coefficients(band: &EqBandIr, sample_rate: u32) -> Result<Coefficients> {
    let (frequency, gain_db, q, shape) = match band {
        EqBandIr::Peak { frequency, gain, q } => (
            frequency,
            Some(unit(gain, "db-gain")?),
            Some(unit(q, "q")?),
            "peak",
        ),
        EqBandIr::LowShelf { frequency, gain } => {
            (frequency, Some(unit(gain, "db-gain")?), None, "low-shelf")
        }
        EqBandIr::HighShelf { frequency, gain } => {
            (frequency, Some(unit(gain, "db-gain")?), None, "high-shelf")
        }
        EqBandIr::Highpass { frequency, q } => (frequency, None, Some(unit(q, "q")?), "highpass"),
        EqBandIr::Lowpass { frequency, q } => (frequency, None, Some(unit(q, "q")?), "lowpass"),
    };
    let frequency = unit(frequency, "hz")?.clamp(1.0, f64::from(sample_rate) * 0.499);
    let w0 = 2.0 * PI * frequency / f64::from(sample_rate);
    let (sin, cos) = w0.sin_cos();
    match shape {
        "peak" => {
            let a = 10.0_f64.powf(gain_db.expect("peak gain") / 40.0);
            let alpha = sin / (2.0 * q.expect("peak Q"));
            normalize(
                1.0 + alpha * a,
                -2.0 * cos,
                1.0 - alpha * a,
                1.0 + alpha / a,
                -2.0 * cos,
                1.0 - alpha / a,
            )
        }
        "low-shelf" | "high-shelf" => {
            let a = 10.0_f64.powf(gain_db.expect("shelf gain") / 40.0);
            let alpha = sin / 2.0 * 2.0_f64.sqrt();
            let beta = 2.0 * a.sqrt() * alpha;
            if shape == "low-shelf" {
                normalize(
                    a * ((a + 1.0) - (a - 1.0) * cos + beta),
                    2.0 * a * ((a - 1.0) - (a + 1.0) * cos),
                    a * ((a + 1.0) - (a - 1.0) * cos - beta),
                    (a + 1.0) + (a - 1.0) * cos + beta,
                    -2.0 * ((a - 1.0) + (a + 1.0) * cos),
                    (a + 1.0) + (a - 1.0) * cos - beta,
                )
            } else {
                normalize(
                    a * ((a + 1.0) + (a - 1.0) * cos + beta),
                    -2.0 * a * ((a - 1.0) + (a + 1.0) * cos),
                    a * ((a + 1.0) + (a - 1.0) * cos - beta),
                    (a + 1.0) - (a - 1.0) * cos + beta,
                    2.0 * ((a - 1.0) - (a + 1.0) * cos),
                    (a + 1.0) - (a - 1.0) * cos - beta,
                )
            }
        }
        "lowpass" | "highpass" => {
            let alpha = sin / (2.0 * q.expect("pass-filter Q"));
            if shape == "lowpass" {
                normalize(
                    (1.0 - cos) / 2.0,
                    1.0 - cos,
                    (1.0 - cos) / 2.0,
                    1.0 + alpha,
                    -2.0 * cos,
                    1.0 - alpha,
                )
            } else {
                normalize(
                    (1.0 + cos) / 2.0,
                    -(1.0 + cos),
                    (1.0 + cos) / 2.0,
                    1.0 + alpha,
                    -2.0 * cos,
                    1.0 - alpha,
                )
            }
        }
        _ => unreachable!(),
    }
}

fn process_channel(
    samples: &mut [f32],
    coefficients: Coefficients,
    state: &mut State,
) -> Result<()> {
    for sample in samples {
        let input = f64::from(*sample);
        let output = coefficients.b0 * input + state.z1;
        state.z1 = coefficients.b1 * input - coefficients.a1 * output + state.z2;
        state.z2 = coefficients.b2 * input - coefficients.a2 * output;
        if !output.is_finite() {
            return Err(EngineError::new(
                "INVALID_UNIT_VALUE",
                "EQ output became non-finite",
            ));
        }
        *sample = output as f32;
    }
    Ok(())
}

impl EqEffectProcessor {
    pub(crate) fn new(effect: &EffectIr, sample_rate: u32) -> Result<Self> {
        let EffectIr::Eq { bands, .. } = effect else {
            return Err(EngineError::new("INVALID_IR", "effect is not an EQ"));
        };
        Ok(Self {
            bands: bands
                .iter()
                .map(|band| {
                    let moving = MovingBand::prepare(band)?;
                    let is_static = moving.is_static();
                    Ok(BandProcessor {
                        coefficients: is_static
                            .then(|| coefficients(band, sample_rate))
                            .transpose()?,
                        moving: (!is_static).then_some(moving),
                        left: State::default(),
                        right: State::default(),
                    })
                })
                .collect::<Result<Vec<_>>>()?,
        })
    }
}

pub(crate) fn checkpoint_state_bytes_bound(effect: &EffectIr) -> Result<usize> {
    let controls = super::prepared_control::parameters_bytes(&serde_json::to_value(effect)?)?;
    let EffectIr::Eq { bands, .. } = effect else {
        return Err(EngineError::new("INVALID_IR", "effect is not an EQ"));
    };
    bands
        .len()
        .checked_mul(CHECKPOINT_BAND_BYTES_BOUND)
        .and_then(|bytes| bytes.checked_add(CHECKPOINT_FIXED_BYTES_BOUND))
        .and_then(|bytes| bytes.checked_add(controls))
        .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "EQ checkpoint is too large"))
}

impl EffectProcessor for EqEffectProcessor {
    fn bind_seed(&mut self, seed: i64) -> Result<()> {
        for m in self.bands.iter_mut().filter_map(|b| b.moving.as_mut()) {
            m.frequency.bind_seed(seed)?;
            if let Some(p) = &mut m.gain {
                p.bind_seed(seed)?;
            }
            if let Some(p) = &mut m.q {
                p.bind_seed(seed)?;
            }
        }
        Ok(())
    }

    fn initialize(&mut self, _absolute_frame: usize) -> Result<()> {
        for control in self
            .bands
            .iter_mut()
            .filter_map(|b| b.moving.as_mut())
            .flat_map(|m| {
                [
                    m.frequency.control_mut(),
                    m.gain.as_mut().and_then(EffectParameter::control_mut),
                    m.q.as_mut().and_then(EffectParameter::control_mut),
                ]
            })
            .flatten()
        {
            control.initialize()?;
        }
        for band in &mut self.bands {
            band.left = State::default();
            band.right = State::default();
            if let Some(moving) = &mut band.moving {
                moving.cached = None;
            }
        }
        Ok(())
    }
    fn kind(&self) -> &'static str {
        "eq-effect"
    }

    fn process_range(&mut self, audio: &mut DecodedAudio, start: usize, end: usize) -> Result<()> {
        self.process_range_at(audio, start, end, 0, 0)
    }

    fn process_range_at(
        &mut self,
        audio: &mut DecodedAudio,
        start: usize,
        end: usize,
        physical_origin: usize,
        upstream_latency: usize,
    ) -> Result<()> {
        if audio.channels != 2
            || audio.data.len() != 2
            || audio.data[0].len() != audio.data[1].len()
        {
            return Err(EngineError::new(
                "INVALID_IR",
                "EQ requires aligned stereo audio",
            ));
        }
        if start > end || end > audio.frames() {
            return Err(EngineError::new(
                "INVALID_IR",
                "EQ range is outside the audio extent",
            ));
        }
        #[cfg(test)]
        EXECUTED_FRAMES.set(EXECUTED_FRAMES.get() + end - start);
        for band in &mut self.bands {
            if let Some(coefficients) = band.coefficients {
                process_channel(&mut audio.data[0][start..end], coefficients, &mut band.left)?;
                process_channel(
                    &mut audio.data[1][start..end],
                    coefficients,
                    &mut band.right,
                )?;
            } else if let Some(moving) = band.moving.as_mut() {
                for frame in start..end {
                    let logical = physical_origin
                        .saturating_add(frame)
                        .saturating_sub(upstream_latency);
                    let coefficients = moving.at(audio.sample_rate, logical)?;
                    audio.data[0][frame] =
                        coefficients.process(audio.data[0][frame], &mut band.left)?;
                    audio.data[1][frame] =
                        coefficients.process(audio.data[1][frame], &mut band.right)?;
                }
            }
        }
        Ok(())
    }

    fn checkpoint(&self) -> Value {
        super::prepared_control::checkpoint(
            json!({
                "kind": "eq-effect",
                "version": if self.bands.iter().any(|band| band.moving.is_some()) {"2"} else {"1"},
                "bands": self.bands.iter().enumerate().map(|(band_index, band)| BandCheckpoint {
                    band_index,
                    left: band.left.checkpoint(),
                    right: band.right.checkpoint(),
                    mode: band.moving.as_ref().map(|_| "tpt-svf".into()),
                }).collect::<Vec<_>>(),
            }),
            self.bands
                .iter()
                .filter_map(|b| b.moving.as_ref())
                .flat_map(|m| {
                    [
                        m.frequency.control(),
                        m.gain.as_ref().and_then(EffectParameter::control),
                        m.q.as_ref().and_then(EffectParameter::control),
                    ]
                }),
        )
    }

    fn restore_checkpoint(&mut self, value: &Value) -> Result<()> {
        let value = super::prepared_control::restore(
            value,
            self.bands
                .iter_mut()
                .filter_map(|b| b.moving.as_mut())
                .flat_map(|m| {
                    [
                        m.frequency.control_mut(),
                        m.gain.as_mut().and_then(EffectParameter::control_mut),
                        m.q.as_mut().and_then(EffectParameter::control_mut),
                    ]
                }),
        )?;
        let value = &value;
        let state: CheckpointState = serde_json::from_value(value.clone()).map_err(|_| {
            EngineError::new("INVALID_CHECKPOINT", "EQ checkpoint state is malformed")
        })?;
        let version = if self.bands.iter().any(|band| band.moving.is_some()) {
            "2"
        } else {
            "1"
        };
        if state.kind != "eq-effect" || state.version != version {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "EQ checkpoint kind or version is incompatible",
            ));
        }
        if state.bands.len() != self.bands.len()
            || state
                .bands
                .iter()
                .enumerate()
                .any(|(index, band)| band.band_index != index)
        {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "EQ checkpoint band extent or order is incompatible",
            ));
        }
        let restored = self
            .bands
            .iter()
            .zip(state.bands)
            .map(|(processor, state)| {
                let mode = processor.moving.as_ref().map(|_| "tpt-svf");
                if state.mode.as_deref() != mode {
                    return Err(EngineError::new(
                        "INVALID_CHECKPOINT",
                        "EQ checkpoint band recurrence is incompatible",
                    ));
                }
                Ok((State::restore(state.left)?, State::restore(state.right)?))
            })
            .collect::<Result<Vec<_>>>()?;
        for (processor, (left, right)) in self.bands.iter_mut().zip(restored) {
            processor.left = left;
            processor.right = right;
        }
        Ok(())
    }
}

#[cfg(test)]
pub(crate) fn process(audio: &mut DecodedAudio, effect: &EffectIr) -> Result<()> {
    process_at(0, audio, effect, 0, 0)
}

pub(crate) fn process_at(
    seed: i64,
    audio: &mut DecodedAudio,
    effect: &EffectIr,
    physical_origin: usize,
    upstream_latency: usize,
) -> Result<()> {
    let mut processor = EqEffectProcessor::new(effect, audio.sample_rate)?;
    processor.bind_seed(seed)?;
    processor.process_range_at(audio, 0, audio.frames(), physical_origin, upstream_latency)
}

pub(crate) fn band_limit_processor(
    low_hz: f64,
    high_hz: f64,
    sample_rate: u32,
) -> Result<EqEffectProcessor> {
    let q = serde_json::json!({ "unit": "q", "value": std::f64::consts::FRAC_1_SQRT_2 });
    let effect = EffectIr::Eq {
        id: "duck-band".into(),
        bands: vec![
            EqBandIr::Highpass {
                frequency: serde_json::json!({ "unit": "hz", "value": low_hz }),
                q: q.clone(),
            },
            EqBandIr::Lowpass {
                frequency: serde_json::json!({ "unit": "hz", "value": high_hz }),
                q,
            },
        ],
        structural_hash: "duck-band-internal".into(),
    };
    EqEffectProcessor::new(&effect, sample_rate)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn moving_eq_retains_integrators_across_clocked_chunks_and_typed_checkpoints() {
        let _counter = EXECUTED_FRAMES_TEST_LOCK.lock().unwrap();
        let frequency = json!({"kind":"control-v1", "control":crate::ir::control::control_json(
            "curve", "hz", "project", json!({"interpolation":"step", "points":[
                {"at":{"unit":"ms","value":0}, "value":{"unit":"hz","value":120}},
                {"at":{"unit":"ms","value":83}, "value":{"unit":"hz","value":6500}}
            ]}), vec![])
        });
        let effect = EffectIr::Eq {
            id: "motion".into(),
            structural_hash: "test".into(),
            bands: vec![
                band("low-shelf", 700.0, Some(2.0)),
                EqBandIr::Lowpass {
                    frequency,
                    q: json!({"unit":"q","value":3.0}),
                },
            ],
        };
        let mut source = sine(433.0);
        let upstream = 800;
        for channel in &mut source.data {
            channel[..upstream].fill(0.0);
            channel.truncate(8000);
        }
        let frames = source.frames();
        let mut complete = source.clone();
        let mut state = EqEffectProcessor::new(&effect, 48_000).unwrap();
        state
            .process_range_at(&mut complete, 0, frames, 0, upstream)
            .unwrap();
        assert_eq!(state.checkpoint()["version"], "2");
        let mut partitioned = EqEffectProcessor::new(&effect, 48_000).unwrap();
        let mut offset = 0;
        while offset < frames {
            let size = (113 + offset % 401).min(frames - offset);
            let mut block = DecodedAudio {
                channels: 2,
                sample_rate: 48_000,
                data: source
                    .data
                    .iter()
                    .map(|channel| channel[offset..offset + size].to_vec())
                    .collect(),
            };
            partitioned
                .process_range_at(&mut block, 0, size, offset, upstream)
                .unwrap();
            for channel in 0..2 {
                assert_eq!(
                    block.data[channel],
                    complete.data[channel][offset..offset + size]
                );
            }
            let checkpoint = partitioned.checkpoint();
            partitioned = EqEffectProcessor::new(&effect, 48_000).unwrap();
            partitioned.restore_checkpoint(&checkpoint).unwrap();
            let mut forged = checkpoint.clone();
            forged["bands"][1]["mode"] = json!("rbj");
            assert!(partitioned.restore_checkpoint(&forged).is_err());
            assert_eq!(
                partitioned.checkpoint(),
                checkpoint,
                "failed restore must not mutate earlier bands"
            );
            offset += size;
        }
    }

    #[test]
    fn moving_eq_stationary_response_matches_independent_rbj_recurrence() {
        for rate in [44_100, 48_000, 96_000] {
            for shape in ["peak", "low-shelf", "high-shelf", "highpass", "lowpass"] {
                for frequency in [30.0, 1200.0, 18_000.0] {
                    for gain in [-18.0, 0.0, 18.0] {
                        let spec = band(
                            shape,
                            frequency,
                            matches!(shape, "peak" | "low-shelf" | "high-shelf").then_some(gain),
                        );
                        let mut moving = MovingBand::prepare(&spec).unwrap();
                        let svf = moving.at(rate, 0).unwrap();
                        let mut reference = (0..4096)
                            .map(|frame| if frame == 0 { 0.5 } else { 0.0 })
                            .collect::<Vec<_>>();
                        let mut actual = reference.clone();
                        process_channel(
                            &mut reference,
                            coefficients(&spec, rate).unwrap(),
                            &mut State::default(),
                        )
                        .unwrap();
                        let mut state = State::default();
                        for sample in &mut actual {
                            *sample = svf.process(*sample, &mut state).unwrap();
                        }
                        let error = reference
                            .iter()
                            .zip(actual)
                            .map(|(a, b)| (a - b).abs())
                            .fold(0.0_f32, f32::max);
                        assert!(
                            error < 0.000001,
                            "{shape} rate={rate} hz={frequency} gain={gain} error={error}"
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn moving_eq_integrator_energy_cannot_grow_under_abrupt_parameter_changes() {
        for shape in ["peak", "low-shelf", "high-shelf", "highpass", "lowpass"] {
            let mut state = State { z1: 0.7, z2: -0.2 };
            let mut random = 117_u64;
            for frame in 0..10_000 {
                random = random.wrapping_mul(6364136223846793005).wrapping_add(1);
                let fraction = (random >> 32) as f64 / u32::MAX as f64;
                let frequency = 1.0 + fraction * 23_950.0;
                let gain = fraction * 120.0 - 60.0;
                let mut spec = band(
                    shape,
                    frequency,
                    matches!(shape, "peak" | "low-shelf" | "high-shelf").then_some(gain),
                );
                if let EqBandIr::Peak { q, .. }
                | EqBandIr::Highpass { q, .. }
                | EqBandIr::Lowpass { q, .. } = &mut spec
                {
                    *q = json!({"unit":"q", "value":10.0_f64.powf(fraction * 5.0 - 2.0)});
                }
                let coefficients = MovingBand::prepare(&spec)
                    .unwrap()
                    .at(48_000, frame)
                    .unwrap();
                let before = state.z1 * state.z1 + state.z2 * state.z2;
                coefficients.process(0.0, &mut state).unwrap();
                let after = state.z1 * state.z1 + state.z2 * state.z2;
                assert!(
                    after <= before * (1.0 + 1e-12) + 1e-300,
                    "{shape} frame={frame}: {before} -> {after}"
                );
            }
        }
    }

    fn band(kind: &str, frequency: f64, gain: Option<f64>) -> EqBandIr {
        let mut value = json!({
            "type": kind,
            "frequency": { "unit": "hz", "value": frequency },
        });
        if matches!(kind, "peak" | "highpass" | "lowpass") {
            value["q"] = json!({ "unit": "q", "value": std::f64::consts::FRAC_1_SQRT_2 });
        }
        if let Some(gain) = gain {
            value["gain"] = json!({ "unit": "db-gain", "value": gain });
        }
        serde_json::from_value(value).expect("test band is valid")
    }

    fn sine(frequency: f64) -> DecodedAudio {
        let sample_rate = 48_000;
        let data = (0..sample_rate)
            .map(|frame| {
                (2.0 * PI * frequency * f64::from(frame) / f64::from(sample_rate)).sin() as f32
            })
            .collect::<Vec<_>>();
        DecodedAudio {
            channels: 2,
            sample_rate,
            data: vec![data.clone(), data],
        }
    }

    fn rms(audio: &DecodedAudio) -> f64 {
        (audio.data[0]
            .iter()
            .map(|sample| f64::from(*sample).powi(2))
            .sum::<f64>()
            / audio.frames() as f64)
            .sqrt()
    }

    fn filtered_rms(band: EqBandIr, frequency: f64) -> f64 {
        let effect = EffectIr::Eq {
            id: "tone".into(),
            bands: vec![band],
            structural_hash: "unused".into(),
        };
        let mut audio = sine(frequency);
        process(&mut audio, &effect).unwrap();
        rms(&audio)
    }

    #[test]
    fn lowpass_attenuates_high_frequency_more_than_low_frequency() {
        let _counter = EXECUTED_FRAMES_TEST_LOCK.lock().unwrap();
        let low = filtered_rms(band("lowpass", 1_000.0, None), 100.0);
        let high = filtered_rms(band("lowpass", 1_000.0, None), 8_000.0);
        assert!(low > high * 20.0);
    }

    #[test]
    fn every_authored_band_shape_has_the_expected_frequency_response_direction() {
        let _counter = EXECUTED_FRAMES_TEST_LOCK.lock().unwrap();
        let low_after_highpass = filtered_rms(band("highpass", 1_000.0, None), 100.0);
        let high_after_highpass = filtered_rms(band("highpass", 1_000.0, None), 8_000.0);
        assert!(high_after_highpass > low_after_highpass * 20.0);

        let peak_center = filtered_rms(band("peak", 1_000.0, Some(9.0)), 1_000.0);
        let peak_far = filtered_rms(band("peak", 1_000.0, Some(9.0)), 100.0);
        assert!(peak_center > peak_far * 2.0);

        let low_shelf_low = filtered_rms(band("low-shelf", 500.0, Some(9.0)), 100.0);
        let low_shelf_high = filtered_rms(band("low-shelf", 500.0, Some(9.0)), 8_000.0);
        assert!(low_shelf_low > low_shelf_high * 2.0);

        let high_shelf_low = filtered_rms(band("high-shelf", 2_000.0, Some(9.0)), 100.0);
        let high_shelf_high = filtered_rms(band("high-shelf", 2_000.0, Some(9.0)), 8_000.0);
        assert!(high_shelf_high > high_shelf_low * 2.0);
    }

    #[test]
    fn checkpoint_restores_every_ordered_stereo_band_and_rejects_invalid_state() {
        let _counter = EXECUTED_FRAMES_TEST_LOCK.lock().unwrap();
        let effect = EffectIr::Eq {
            id: "tone".into(),
            bands: vec![
                band("highpass", 80.0, None),
                band("peak", 1_200.0, Some(6.0)),
                band("high-shelf", 4_000.0, Some(-3.0)),
            ],
            structural_hash: "unused".into(),
        };
        let mut uninterrupted = sine(337.0);
        uninterrupted.data[1].rotate_left(17);
        let source = uninterrupted.clone();
        let mut original = EqEffectProcessor::new(&effect, 48_000).unwrap();
        original
            .process_range(&mut uninterrupted, 0, 23_777)
            .unwrap();
        let state = original.checkpoint();
        original
            .process_range(&mut uninterrupted, 23_777, 48_000)
            .unwrap();

        let mut restored_audio = source;
        let mut restored = EqEffectProcessor::new(&effect, 48_000).unwrap();
        restored.restore_checkpoint(&state).unwrap();
        restored
            .process_range(&mut restored_audio, 23_777, 48_000)
            .unwrap();
        assert_eq!(
            &restored_audio.data[0][23_777..],
            &uninterrupted.data[0][23_777..]
        );
        assert_eq!(
            &restored_audio.data[1][23_777..],
            &uninterrupted.data[1][23_777..]
        );

        for invalid in [
            {
                let mut value = state.clone();
                value["kind"] = json!("delay-effect");
                value
            },
            {
                let mut value = state.clone();
                value["version"] = json!("2");
                value
            },
            {
                let mut value = state.clone();
                value["bands"][1]["bandIndex"] = json!(2);
                value
            },
            {
                let mut value = state.clone();
                value["bands"].as_array_mut().unwrap().pop();
                value
            },
            {
                let mut value = state.clone();
                value["bands"][0]["left"]["z1Bits"] = json!("not-bits");
                value
            },
            {
                let mut value = state.clone();
                value["bands"][0]["left"]["z1Bits"] = json!("00");
                value
            },
            {
                let mut value = state.clone();
                value["bands"][0]["left"]["z1Bits"] = json!(f64::NAN.to_bits().to_string());
                value
            },
            {
                let mut value = state.clone();
                value["bands"][0]["left"]["extra"] = json!(0);
                value
            },
        ] {
            assert_eq!(
                EqEffectProcessor::new(&effect, 48_000)
                    .unwrap()
                    .restore_checkpoint(&invalid)
                    .unwrap_err()
                    .code,
                "INVALID_CHECKPOINT"
            );
        }
    }
}
