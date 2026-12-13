//! Deterministic, isolated per-voice rendering for the Milestone 3 instrument
//! layer. `InstrumentProgram` owns all voice state and has no allocation path
//! while rendering a block. It intentionally sums voices without normalizing:
//! gain staging belongs to the caller/instrument author.

#[path = "voice_graph.rs"]
pub(crate) mod graph;

#[path = "voice_parallel.rs"]
mod parallel;
pub(crate) use parallel::workspace_bytes as voice_workspace_bytes;

use super::nonlinear::VoiceOutput;
use crate::audio::buffer::{AudioBlock, BLOCK_SIZE};
use crate::dsp::bandlimited::{self, Shape};
use crate::dsp::control::{VoiceControlState, adsr_shape, evaluate, interpolation};
use crate::dsp::filter::svf_coefficients;
use crate::dsp::shaper::soft_saturate;
use crate::dsp::stochastic_control as stochastic;
use crate::error::{EngineError, Result};
use crate::ir::types::ControlIr;
use crate::render::audit;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::f32::consts::TAU;
use std::sync::Arc;

const RETIRE_LEVEL: f32 = 0.000_1;

/// Converts a resolved millisecond slot to seconds, refusing a value the
/// exponential decay cannot use. A bound parameter can reach here with any
/// number its declared bounds allow, so this is a real check, not an assert.
fn positive_seconds(milliseconds: f64, what: &str) -> Result<f32> {
    if !milliseconds.is_finite() || milliseconds <= 0.0 {
        return Err(EngineError::new(
            "INVALID_UNIT_VALUE",
            format!("{what} must resolve to a positive time"),
        ));
    }
    Ok((milliseconds / 1000.0) as f32)
}

fn bounded_norm(value: f64, what: &str) -> Result<f32> {
    if !value.is_finite() || !(0.0..=1.0).contains(&value) {
        return Err(EngineError::new(
            "INVALID_UNIT_VALUE",
            format!("{what} must resolve within 0..=1"),
        ));
    }
    Ok(value as f32)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Waveform {
    Sine,
    Saw,
    Square,
    Triangle,
    Noise,
    Impulse,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum NoiseColor {
    White,
    Pink,
    Brown,
    Blue,
    Metallic,
}

/// A template slot whose value is fixed for the whole of one voice: either a
/// number the compiler already knows, or a voice-constant control resolved
/// once at NoteOn. Resolving once is what keeps these cheap -- they cost no
/// per-sample evaluation -- and what makes a per-event binding of them exact.
#[derive(Debug, Clone)]
pub(crate) enum VoiceConstant {
    Static(f64),
    Control(ControlIr),
}

impl VoiceConstant {
    fn resolve(
        &self,
        sample_rate: u32,
        frame: u64,
        voice: Option<VoiceControlState<'_>>,
    ) -> Result<f64> {
        match self {
            Self::Static(value) => Ok(*value),
            Self::Control(control) => evaluate(control, sample_rate, frame, voice),
        }
    }

    fn static_value(&self) -> Option<f64> {
        match self {
            Self::Static(value) => Some(*value),
            Self::Control(_) => None,
        }
    }
}

/// The resolved pitch drop a voice applies from its NoteOn.
#[derive(Debug, Clone, Copy)]
pub(crate) struct PitchEnvelope {
    pub(crate) from_semitones: f32,
    pub(crate) time_seconds: f32,
    pub(crate) components: Option<[[f64; 2]; 3]>,
}

/// The declared pitch drop: a depth in octaves and a time in milliseconds,
/// either of which may be bound per event.
#[derive(Debug, Clone)]
pub(crate) struct PitchEnvelopeSpec {
    pub(crate) from_octaves: VoiceConstant,
    pub(crate) time_ms: Option<VoiceConstant>,
    pub(crate) components: Vec<(VoiceConstant, VoiceConstant)>,
}

impl PitchEnvelope {
    pub(crate) fn multiplier(self, age: usize, rate: u32) -> f32 {
        if let Some(components) = self.components {
            let time = age as f64 / f64::from(rate);
            let curve: f64 = components
                .iter()
                .map(|[weight, seconds]| weight * (-time / seconds).exp())
                .sum();
            (1.0 + (2.0_f64.powf(f64::from(self.from_semitones) / 12.0) - 1.0) * curve) as f32
        } else {
            // Preserve the original octave-domain arithmetic bit for bit.
            2.0_f32.powf(
                self.from_semitones / 12.0
                    * (-(age as f32 / rate as f32) / self.time_seconds).exp(),
            )
        }
    }

    fn component_bits(self) -> Option<[[u64; 2]; 3]> {
        self.components
            .map(|terms| terms.map(|term| term.map(f64::to_bits)))
    }
}

impl PitchEnvelopeSpec {
    fn resolve_components(
        &self,
        rate: u32,
        frame: u64,
        state: Option<VoiceControlState<'_>>,
    ) -> Result<Option<[[f64; 2]; 3]>> {
        if self.components.is_empty() {
            return Ok(None);
        }
        let from = self.from_octaves.resolve(rate, frame, state)?;
        if !from.is_finite() || !(-8.0..=8.0).contains(&from) {
            return Err(EngineError::new(
                "INVALID_INSTRUMENT",
                "compound pitch depth must be within -8..8 octaves",
            ));
        }
        let mut terms = [[0.0, 1.0]; 3];
        let mut sum = 0.0;
        for (term, (weight, time)) in terms.iter_mut().zip(&self.components) {
            let weight = weight.resolve(rate, frame, state)?;
            let time = time.resolve(rate, frame, state)? / 1000.0;
            if !weight.is_finite()
                || !(0.0..=1.0).contains(&weight)
                || !time.is_finite()
                || time <= 0.0
            {
                return Err(EngineError::new(
                    "INVALID_INSTRUMENT",
                    "compound pitch component is out of bounds",
                ));
            }
            *term = [weight, time];
            sum += weight;
        }
        if sum <= 0.0 || sum > 1.0 + 1e-12 {
            return Err(EngineError::new(
                "INVALID_INSTRUMENT",
                "compound pitch weights must sum to more than zero and at most one",
            ));
        }
        // Weights are authored contributions, not a normalized distribution.
        // Normalizing them changes the excitation when decay changes its shape.
        Ok(Some(terms))
    }
}

#[derive(Debug, Clone)]
pub(crate) struct OscillatorSpec {
    pub(crate) wave: Waveform,
    /// Frequency multiplier relative to the incoming note frequency.
    pub(crate) ratio: f32,
    pub(crate) detune_cents: f32,
    pub(crate) level: f32,
    /// `None` means follow the event pitch; `Some` is an absolute template
    /// frequency, used by percussion body oscillators.
    pub(crate) frequency_hz: Option<f32>,
    pub(crate) noise_color: NoiseColor,
    pub(crate) width: f64,
    pub(crate) width_control: Option<ControlIr>,
    pub(crate) antialias: bool,
    /// One-shot source decay in milliseconds, resolved per voice.
    pub(crate) decay_ms: Option<VoiceConstant>,
    pub(crate) pitch_envelope: Option<PitchEnvelopeSpec>,
    pub(crate) pan: f32,
    pub(crate) frequency_control: Option<ControlIr>,
    pub(crate) level_controls: Vec<ControlIr>,
    pub(crate) gain_controls: Vec<ControlIr>,
}

impl OscillatorSpec {
    pub(crate) fn new(wave: Waveform) -> Self {
        Self {
            wave,
            ratio: 1.0,
            detune_cents: 0.0,
            level: 1.0,
            frequency_hz: None,
            noise_color: NoiseColor::White,
            width: 0.5,
            width_control: None,
            antialias: true,
            decay_ms: None,
            pitch_envelope: None,
            pan: 0.0,
            frequency_control: None,
            level_controls: Vec::new(),
            gain_controls: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct AmpEnvelope {
    pub(crate) attack_seconds: f64,
    pub(crate) decay_seconds: f64,
    pub(crate) sustain: f64,
    pub(crate) release_seconds: f64,
    pub(crate) exponential: bool,
}

impl AmpEnvelope {
    pub(crate) const fn instant() -> Self {
        Self {
            attack_seconds: 0.0,
            decay_seconds: 0.0,
            sustain: 1.0,
            release_seconds: 0.0,
            exponential: false,
        }
    }

    fn level(self, time: f64) -> f64 {
        adsr_shape(
            time,
            self.attack_seconds,
            self.decay_seconds,
            self.sustain,
            if self.exponential {
                "exponential"
            } else {
                "linear"
            },
        )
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
}

#[derive(Debug, Clone)]
pub(crate) struct SubtractiveSpec {
    pub(crate) graph: Option<graph::Plan>,
    pub(crate) oscillators: Vec<OscillatorSpec>,
    pub(crate) amp_envelope: AmpEnvelope,
    pub(crate) glide_seconds: f64,
    pub(crate) one_shot: bool,
    /// Simple per-voice low-pass cutoff. This foundation does not expose an
    /// IR filter binding yet; `None` leaves the summed oscillators unfiltered.
    pub(crate) lowpass_hz: Option<f32>,
    pub(crate) lowpass_q: Option<f32>,
    pub(crate) lowpass_control: Option<ControlIr>,
    pub(crate) lowpass_q_control: Option<ControlIr>,
    pub(crate) saturation: Option<VoiceConstant>,
}

// A project-scoped control cannot observe a note binding or release clock.
// Keep the supported-kind check explicit so new voice-sensitive controls never
// become shareable accidentally.
fn project_control(control: &ControlIr) -> bool {
    control.scope == "project"
        && matches!(
            control.kind.as_str(),
            "constant"
                | "curve"
                | "pattern-curve"
                | "exp"
                | "transpose"
                | "plus"
                | "minus"
                | "times"
                | "clamp"
                | "map"
                | "lfo"
        )
        && control.inputs.iter().all(project_control)
}

struct FrameFilter {
    shared: bool,
    coefficients: Option<(f32, f32)>,
}

impl FrameFilter {
    fn coefficients(
        &mut self,
        spec: &SubtractiveSpec,
        sample_rate: u32,
        absolute_frame: u64,
        voice: Option<VoiceControlState<'_>>,
    ) -> Result<(f32, f32)> {
        if let Some(value) = self.coefficients {
            return Ok(value);
        }
        let cutoff = if let Some(control) = &spec.lowpass_control {
            evaluate(control, sample_rate, absolute_frame, voice)? as f32
        } else {
            spec.lowpass_hz.unwrap_or(20_000.0)
        };
        let q = if let Some(control) = &spec.lowpass_q_control {
            evaluate(control, sample_rate, absolute_frame, voice)? as f32
        } else {
            spec.lowpass_q.unwrap_or(0.707)
        };
        let value = svf_coefficients(cutoff, q, sample_rate);
        if self.shared {
            self.coefficients = Some(value);
        }
        Ok(value)
    }
}

impl SubtractiveSpec {
    fn stochastic_plan(&self) -> Result<Arc<stochastic::Plan>> {
        fn constant<'a>(value: &'a VoiceConstant, roots: &mut Vec<&'a ControlIr>) {
            if let VoiceConstant::Control(control) = value {
                roots.push(control);
            }
        }
        let mut roots = Vec::new();
        roots.extend(self.lowpass_control.iter());
        roots.extend(self.lowpass_q_control.iter());
        if let Some(value) = &self.saturation {
            constant(value, &mut roots);
        }
        for source in &self.oscillators {
            roots.extend(source.width_control.iter());
            roots.extend(source.frequency_control.iter());
            roots.extend(source.level_controls.iter());
            roots.extend(source.gain_controls.iter());
            if let Some(value) = &source.decay_ms {
                constant(value, &mut roots);
            }
            if let Some(value) = &source.pitch_envelope {
                constant(&value.from_octaves, &mut roots);
                if let Some(time) = &value.time_ms {
                    constant(time, &mut roots);
                }
                for (weight, time) in &value.components {
                    constant(weight, &mut roots);
                    constant(time, &mut roots);
                }
            }
        }
        if let Some(plan) = &self.graph {
            for op in &plan.ops {
                match op {
                    graph::Op::Source(_, Some(value))
                    | graph::Op::Scale(_, value, _)
                    | graph::Op::Pan(_, value, _)
                    | graph::Op::Decay(_, value) => constant(value, &mut roots),
                    graph::Op::Filter(_, _, cutoff, q) => {
                        constant(cutoff, &mut roots);
                        constant(q, &mut roots);
                    }
                    _ => {}
                }
            }
        }
        stochastic::Plan::prepare(roots)
    }

    /// Fixed per-slot checkpoint reservation, available before allocating the
    /// voice pool. Event bindings and program alignment are added by the owner.
    pub(crate) fn voice_state_bytes_bound(&self) -> Result<usize> {
        let stochastic = self.stochastic_plan()?.checkpoint_bytes_bound();
        self.oscillators
            .len()
            .checked_mul(512)
            .and_then(|value| value.checked_add(2048 + stochastic))
            .and_then(|value| {
                value.checked_add(
                    self.graph
                        .as_ref()
                        .map_or(0, |graph| graph.ops.len() * 256 + graph.seeds.len() * 256),
                )
            })
            .and_then(|value| {
                value.checked_add(if self.nonlinear_latency_frames() > 0 {
                    super::nonlinear::STATE_BYTES_BOUND
                } else {
                    0
                })
            })
            .ok_or_else(|| {
                EngineError::new("RESOURCE_LIMIT", "instrument state bound is too large")
            })
    }

    pub(crate) fn nonlinear_latency_frames(&self) -> usize {
        usize::from(
            self.saturation
                .as_ref()
                .is_some_and(|amount| amount.static_value().is_none_or(|value| value as f32 > 0.0)),
        ) * crate::dsp::graph_nonlinear::LATENCY
    }

    #[cfg(test)]
    fn single(wave: Waveform, amp_envelope: AmpEnvelope) -> Self {
        Self {
            graph: None,
            oscillators: vec![OscillatorSpec::new(wave)],
            amp_envelope,
            glide_seconds: 0.0,
            one_shot: false,
            lowpass_hz: None,
            lowpass_q: None,
            lowpass_control: None,
            lowpass_q_control: None,
            saturation: None,
        }
    }

    fn validate(&self, sample_rate: u32) -> Result<()> {
        if self.oscillators.is_empty() {
            return Err(EngineError::new(
                "INVALID_INSTRUMENT",
                "a subtractive voice needs at least one oscillator",
            ));
        }
        self.amp_envelope.validate()?;
        if !self.glide_seconds.is_finite() || self.glide_seconds < 0.0 {
            return Err(EngineError::new(
                "INVALID_INSTRUMENT",
                "glide must be finite and non-negative",
            ));
        }
        for oscillator in &self.oscillators {
            if !oscillator.ratio.is_finite()
                || oscillator.ratio <= 0.0
                || !oscillator.detune_cents.is_finite()
                || !oscillator.level.is_finite()
            {
                return Err(EngineError::new(
                    "INVALID_INSTRUMENT",
                    "oscillator ratio, detune, and level must be finite (ratio > 0)",
                ));
            }
            if oscillator
                .frequency_hz
                .is_some_and(|frequency| !frequency.is_finite() || frequency <= 0.0)
            {
                return Err(EngineError::new(
                    "INVALID_INSTRUMENT",
                    "static oscillator frequency must be finite and positive",
                ));
            }
            // Only the values the compiler already knows can be checked here.
            // A bound one is checked as it resolves, at the voice's NoteOn.
            if !oscillator.width.is_finite()
                || !(0.0..=1.0).contains(&oscillator.width)
                || !oscillator.pan.is_finite()
                || !(-1.0..=1.0).contains(&oscillator.pan)
                || oscillator
                    .decay_ms
                    .as_ref()
                    .and_then(VoiceConstant::static_value)
                    .is_some_and(|value| !value.is_finite() || value <= 0.0)
                || oscillator.pitch_envelope.as_ref().is_some_and(|value| {
                    value
                        .time_ms
                        .as_ref()
                        .and_then(VoiceConstant::static_value)
                        .is_some_and(|time| !time.is_finite() || time <= 0.0)
                })
            {
                return Err(EngineError::new(
                    "INVALID_INSTRUMENT",
                    "source envelope, width, or pan is invalid",
                ));
            }
        }
        if let Some(cutoff) = self.lowpass_hz
            && (!cutoff.is_finite() || cutoff <= 0.0 || cutoff >= sample_rate as f32 * 0.5)
        {
            return Err(EngineError::new(
                "INVALID_INSTRUMENT",
                "lowpass_hz must be finite and below Nyquist",
            ));
        }
        if self.lowpass_q.is_some_and(|q| !q.is_finite() || q <= 0.0) {
            return Err(EngineError::new(
                "INVALID_INSTRUMENT",
                "lowpass q must be finite and positive",
            ));
        }
        Ok(())
    }
}

/// Scheduler-owned values already resolved to an audible frequency. The
/// compiler interns the stable event ID into `Arc<str>` before rendering;
/// `note_on` moves that one exact ID into the voice without allocating.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct NoteBinding {
    /// Exact stable event ID from the canonical pattern IR. It is retained for
    /// NoteOff lookup; random state derives from its bytes, never a slot.
    pub(crate) note_id: Arc<str>,
    pub(crate) frequency_hz: f32,
    pub(crate) velocity: f32,
    /// The event gate used by the scheduler to place NoteOff. A zero gate is
    /// rejected here because the timeline contract says it allocates no voice.
    pub(crate) gate: f32,
    pub(crate) random_seed: u64,
    /// The parameter values this event rebound, sorted by name. Empty when the
    /// event rebinds nothing, which leaves every declared default in place.
    pub(crate) parameters: Arc<[(Arc<str>, f64)]>,
}

impl NoteBinding {
    pub(crate) fn validate(&self) -> Result<()> {
        if !self.frequency_hz.is_finite() || self.frequency_hz <= 0.0 {
            return Err(EngineError::new(
                "INVALID_NOTE",
                "frequency_hz must be finite and greater than zero",
            ));
        }
        if !self.velocity.is_finite() || !(0.0..=1.0).contains(&self.velocity) {
            return Err(EngineError::new(
                "INVALID_NOTE",
                "velocity must be finite and within 0..=1",
            ));
        }
        if !self.gate.is_finite() || self.gate <= 0.0 || self.gate > 1.0 {
            return Err(EngineError::new(
                "INVALID_NOTE",
                "allocated voice gate must be finite and within (0, 1]",
            ));
        }
        Ok(())
    }
}

/// Release captures the analytic level at the event frame, including an
/// interrupted attack or a choke during release. Held stages derive from the
/// absolute voice clock; no block-dependent accumulator or silence threshold.
#[derive(Clone, Default)]
struct EnvelopeState {
    release_level: f64,
    release_seconds: f64,
}

impl EnvelopeState {
    fn begin_release(
        &mut self,
        spec: AmpEnvelope,
        rate: u32,
        start: u64,
        release: &mut Option<u64>,
        seconds: f64,
        frame: u64,
    ) {
        self.release_level = self.level(spec, rate, start, *release, frame);
        self.release_seconds = seconds;
        *release = Some(frame);
    }

    fn level(
        &self,
        spec: AmpEnvelope,
        sample_rate: u32,
        start: u64,
        release: Option<u64>,
        frame: u64,
    ) -> f64 {
        if let Some(release) = release {
            let fraction = if self.release_seconds == 0.0 {
                1.0
            } else {
                ((frame - release) as f64 / f64::from(sample_rate) / self.release_seconds)
                    .clamp(0.0, 1.0)
            };
            // The shared control law has a linear fallback at a zero endpoint.
            interpolation(self.release_level, 0.0, fraction, "linear")
        } else {
            spec.level((frame - start) as f64 / f64::from(sample_rate))
        }
    }

    fn finished(&self, sample_rate: u32, release: Option<u64>, frame: u64) -> bool {
        release.is_some_and(|release| {
            (frame - release) as f64 / f64::from(sample_rate) >= self.release_seconds
        })
    }
}

#[derive(Clone, Copy)]
struct OscillatorState {
    phase: f32,
    band_phase: f64,
    // Fixed-size, disposable pure-function memo; no checkpoint or RNG state.
    band_samples: bandlimited::SampleCache,
    age: usize,
    /// Resolved at NoteOn from the spec's voice-constant slots, so the render
    /// loop reads plain numbers and the pool never allocates mid-block.
    decay_seconds: Option<f32>,
    pitch_envelope: Option<PitchEnvelope>,
}

impl OscillatorState {
    fn next(
        &mut self,
        spec: &OscillatorSpec,
        frequency: f32,
        width: f64,
        sample_rate: u32,
        noise: &mut NoiseState,
        color: NoiseColor,
    ) -> f32 {
        let wave = spec.wave;
        let phase = self.phase;
        let band_increment = (f64::from(frequency) / f64::from(sample_rate)).clamp(0.0, 0.49);
        let increment = (frequency / sample_rate as f32).min(0.49);
        let value = match wave {
            Waveform::Sine => (TAU * phase).sin(),
            Waveform::Saw => self.band_samples.sample(
                Shape::Saw,
                self.band_phase,
                band_increment,
                width,
                spec.antialias,
            ),
            Waveform::Square => self.band_samples.sample(
                Shape::Square,
                self.band_phase,
                band_increment,
                width,
                spec.antialias,
            ),
            Waveform::Triangle => self.band_samples.sample(
                Shape::Triangle,
                self.band_phase,
                band_increment,
                width,
                spec.antialias,
            ),
            Waveform::Noise => match color {
                NoiseColor::White => noise.white(),
                NoiseColor::Pink => noise.next(NoiseColor::Pink),
                NoiseColor::Brown => noise.next(NoiseColor::Brown),
                NoiseColor::Blue => noise.next(NoiseColor::Blue),
                NoiseColor::Metallic => noise.next(NoiseColor::Metallic),
            },
            Waveform::Impulse => {
                if self.phase == 0.0 {
                    1.0
                } else {
                    0.0
                }
            }
        };
        self.phase = (phase + increment).fract();
        if matches!(wave, Waveform::Saw | Waveform::Square | Waveform::Triangle) {
            self.band_phase = (self.band_phase + band_increment).fract();
        }
        self.age = self.age.saturating_add(1);
        value
    }
}

struct NoiseState {
    state: u64,
    pink: f32,
    previous: f32,
}

impl NoiseState {
    fn new() -> Self {
        Self {
            state: 1,
            pink: 0.0,
            previous: 0.0,
        }
    }

    fn reset(&mut self, seed: u64) {
        self.state = mix_seed(seed).max(1);
        self.pink = 0.0;
        self.previous = 0.0;
    }

    fn white(&mut self) -> f32 {
        self.state ^= self.state << 13;
        self.state ^= self.state >> 7;
        self.state ^= self.state << 17;
        ((self.state >> 40) as u32 as f32 / 16_777_215.0) * 2.0 - 1.0
    }

    fn next(&mut self, kind: NoiseColor) -> f32 {
        let white = self.white();
        match kind {
            NoiseColor::White => white,
            NoiseColor::Pink => {
                self.pink = 0.98 * self.pink + 0.02 * white;
                0.55 * white + 1.8 * self.pink
            }
            NoiseColor::Brown => {
                self.pink = (self.pink + white * 0.02).clamp(-1.0, 1.0);
                self.pink
            }
            NoiseColor::Blue => {
                let value = white - self.previous;
                self.previous = white;
                value * 0.5
            }
            NoiseColor::Metallic => {
                // A deterministic inharmonic oscillator bank supplies the
                // metallic hat component; a small noise difference adds grit.
                let metallic = (TAU * self.previous).sin()
                    + (TAU * (self.previous * std::f32::consts::SQRT_2).fract()).sin()
                    + (TAU * (self.previous * 1.847_759).fract()).sin();
                self.previous = (self.previous + 0.137_51).fract();
                0.20 * metallic + 0.15 * white
            }
        }
    }
}

fn mix_seed(value: u64) -> u64 {
    let mut mixed = value.wrapping_add(0x9e37_79b9_7f4a_7c15);
    mixed = (mixed ^ (mixed >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    mixed = (mixed ^ (mixed >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    mixed ^ (mixed >> 31)
}

pub(crate) fn stable_voice_seed(namespace: &str, note_id: &str) -> u64 {
    let mut hasher = Sha256::new();
    hasher.update(namespace.as_bytes());
    hasher.update([0]);
    hasher.update(note_id.as_bytes());
    let digest = hasher.finalize();
    let mut bytes = [0_u8; 8];
    bytes.copy_from_slice(&digest[..8]);
    mix_seed(u64::from_le_bytes(bytes))
}

struct Voice {
    stochastic: Option<stochastic::State>,
    graph: Option<graph::State>,
    active: bool,
    binding: NoteBinding,
    envelope: EnvelopeState,
    glide_from_hz: f32,
    oscillators: Vec<OscillatorState>,
    noise: NoiseState,
    filter_left: f32,
    filter_right: f32,
    filter_band: f32,
    choke_release_seconds: Option<f64>,
    choke_age: usize,
    detector_level: f32,
    start_frame: u64,
    release_frame: Option<u64>,
    /// Resolved once at NoteOn, like every other voice-constant slot.
    saturation: Option<f32>,
    output: Option<VoiceOutput>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BindingCheckpoint {
    name: String,
    value_bits: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct EnvelopeCheckpoint {
    release_level_bits: u64,
    release_seconds_bits: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PitchEnvelopeCheckpoint {
    from_semitones_bits: u32,
    time_seconds_bits: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    components_bits: Option<[[u64; 2]; 3]>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OscillatorCheckpoint {
    phase_bits: u32,
    band_phase_bits: u64,
    age: usize,
    decay_seconds_bits: Option<u32>,
    pitch_envelope: Option<PitchEnvelopeCheckpoint>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VoiceCheckpoint {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    stochastic: Option<stochastic::Checkpoint>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    graph: Option<graph::Checkpoint>,
    note_id: String,
    frequency_bits: u32,
    glide_from_bits: u32,
    velocity_bits: u32,
    gate_bits: u32,
    random_seed: u64,
    parameters: Vec<BindingCheckpoint>,
    envelope: EnvelopeCheckpoint,
    oscillators: Vec<OscillatorCheckpoint>,
    noise_state: u64,
    noise_pink_bits: u32,
    noise_previous_bits: u32,
    filter_left_bits: u32,
    filter_right_bits: u32,
    filter_band_bits: u32,
    choke_release_seconds_bits: Option<u64>,
    choke_age: usize,
    detector_level_bits: u32,
    start_frame: u64,
    release_frame: Option<u64>,
    saturation_bits: Option<u32>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct InstrumentCheckpoint {
    version: String,
    sample_rate: u32,
    voices: Vec<Option<VoiceCheckpoint>>,
    outputs: Vec<Option<Value>>,
    frame: usize,
    source_end: Option<usize>,
    alignment: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    alignment_right: String,
}

fn checkpoint_f32(bits: u32, what: &str) -> Result<f32> {
    let value = f32::from_bits(bits);
    if value.is_finite() {
        Ok(value)
    } else {
        Err(EngineError::new(
            "INVALID_CHECKPOINT",
            format!("instrument checkpoint {what} must be finite"),
        ))
    }
}

fn checkpoint_f64(bits: u64, what: &str) -> Result<f64> {
    let value = f64::from_bits(bits);
    if value.is_finite() {
        Ok(value)
    } else {
        Err(EngineError::new(
            "INVALID_CHECKPOINT",
            format!("instrument checkpoint {what} must be finite"),
        ))
    }
}

impl Voice {
    fn new(
        spec: &SubtractiveSpec,
        stochastic_plan: &Arc<stochastic::Plan>,
        seed: i64,
    ) -> Result<Self> {
        let oscillator_count = spec.oscillators.len();
        Ok(Self {
            stochastic: if stochastic_plan.is_empty() {
                None
            } else {
                Some(stochastic::State::new(stochastic_plan.clone(), seed)?)
            },
            graph: spec.graph.as_ref().map(graph::State::new),
            active: false,
            binding: NoteBinding {
                note_id: Arc::from(""),
                frequency_hz: 1.0,
                velocity: 0.0,
                gate: 1.0,
                random_seed: 1,
                parameters: Arc::from(Vec::new()),
            },
            envelope: EnvelopeState::default(),
            glide_from_hz: 1.0,
            oscillators: vec![
                OscillatorState {
                    phase: 0.0,
                    band_phase: 0.0,
                    band_samples: bandlimited::SampleCache::default(),
                    age: 0,
                    decay_seconds: None,
                    pitch_envelope: None,
                };
                oscillator_count
            ],
            noise: NoiseState::new(),
            filter_left: 0.0,
            filter_right: 0.0,
            filter_band: 0.0,
            choke_release_seconds: None,
            choke_age: 0,
            detector_level: 0.0,
            start_frame: 0,
            release_frame: None,
            saturation: None,
            output: (spec.nonlinear_latency_frames() > 0).then(VoiceOutput::new),
        })
    }

    fn reset(
        &mut self,
        binding: NoteBinding,
        spec: &SubtractiveSpec,
        start_frame: u64,
        sample_rate: u32,
    ) -> Result<()> {
        if let Some(state) = &mut self.stochastic {
            state.bind_note(&binding.note_id, start_frame)?;
        }
        // Every voice-constant slot is resolved here, at the voice's own NoteOn
        // frame and against this event's bindings, before the binding moves
        // into the voice. Nothing below allocates.
        let state = Some(VoiceControlState {
            stochastic: self.stochastic.as_ref(),
            frequency: f64::from(binding.frequency_hz),
            velocity: f64::from(binding.velocity),
            start_frame,
            release_frame: None,
            parameters: &binding.parameters,
        });
        for (oscillator, source) in self.oscillators.iter_mut().zip(&spec.oscillators) {
            oscillator.phase = 0.0;
            oscillator.band_phase = 0.0;
            oscillator.age = 0;
            oscillator.decay_seconds = match &source.decay_ms {
                Some(decay) => Some(positive_seconds(
                    decay.resolve(sample_rate, start_frame, state)?,
                    "voice envelope decay",
                )?),
                None => None,
            };
            oscillator.pitch_envelope = match &source.pitch_envelope {
                Some(envelope) => Some(PitchEnvelope {
                    from_semitones: (envelope.from_octaves.resolve(
                        sample_rate,
                        start_frame,
                        state,
                    )? * 12.0) as f32,
                    time_seconds: match &envelope.time_ms {
                        Some(time) => positive_seconds(
                            time.resolve(sample_rate, start_frame, state)?,
                            "voice pitch envelope time",
                        )?,
                        None => 1.0,
                    },
                    components: envelope.resolve_components(sample_rate, start_frame, state)?,
                }),
                None => None,
            };
        }
        self.saturation = match &spec.saturation {
            Some(amount) => Some(bounded_norm(
                amount.resolve(sample_rate, start_frame, state)?,
                "saturation amount",
            )?),
            None => None,
        };
        self.active = true;
        let note_seed = binding.random_seed;
        if let (Some(state), Some(plan)) = (&mut self.graph, &spec.graph) {
            state.reset(plan, note_seed);
        }
        self.glide_from_hz = binding.frequency_hz;
        self.binding = binding;
        self.filter_left = 0.0;
        self.filter_right = 0.0;
        self.filter_band = 0.0;
        self.choke_release_seconds = None;
        self.choke_age = 0;
        self.detector_level = 0.0;
        self.start_frame = start_frame;
        self.release_frame = None;
        self.noise.reset(note_seed);
        self.envelope = EnvelopeState::default();
        Ok(())
    }

    fn pitch_at(&self, spec: &SubtractiveSpec, sample_rate: u32, frame: u64) -> f32 {
        let target = self.binding.frequency_hz;
        if spec.glide_seconds == 0.0 || self.glide_from_hz == target {
            return target;
        }
        let fraction =
            ((frame - self.start_frame) as f64 / f64::from(sample_rate) / spec.glide_seconds)
                .clamp(0.0, 1.0);
        if fraction == 1.0 {
            return target;
        }
        (f64::from(self.glide_from_hz)
            * (f64::from(target) / f64::from(self.glide_from_hz)).powf(fraction)) as f32
    }

    fn begin_release(
        &mut self,
        spec: &SubtractiveSpec,
        sample_rate: u32,
        seconds: f64,
        frame: u64,
    ) {
        self.envelope.begin_release(
            spec.amp_envelope,
            sample_rate,
            self.start_frame,
            &mut self.release_frame,
            seconds,
            frame,
        );
        if seconds == 0.0 {
            self.active = false;
        }
    }

    fn note_off(&mut self, spec: &SubtractiveSpec, sample_rate: u32, frame: u64) {
        if !spec.one_shot && self.active && self.release_frame.is_none() {
            self.begin_release(spec, sample_rate, spec.amp_envelope.release_seconds, frame);
        }
    }

    fn choke(
        &mut self,
        spec: &SubtractiveSpec,
        sample_rate: u32,
        release_seconds: f64,
        frame: u64,
    ) {
        if !self.active {
            return;
        }
        self.choke_release_seconds = Some(release_seconds);
        self.choke_age = 0;
        self.begin_release(spec, sample_rate, release_seconds, frame);
    }

    fn render_sample(
        &mut self,
        spec: &SubtractiveSpec,
        sample_rate: u32,
        absolute_frame: u64,
        filter: &mut FrameFilter,
    ) -> Result<f32> {
        let authored = if self.active {
            let (input, amplitude) =
                self.render_subtractive(spec, sample_rate, absolute_frame, filter)?;
            let instantaneous = self
                .saturation
                .map_or(input, |amount| soft_saturate(input, amount))
                * amplitude;
            // Quietest allocation observes the same logical-time detector as
            // before lookahead; startup zeros must never decide which note wins.
            self.detector_level = instantaneous.abs();
            self.active.then_some((input, amplitude))
        } else {
            None
        };
        if let Some(output) = &mut self.output {
            output.process(absolute_frame as usize, authored)
        } else {
            let sample = authored.map_or(0.0, |(input, amplitude)| input * amplitude);
            if !sample.is_finite() {
                self.active = false;
                self.detector_level = f32::INFINITY;
                return Ok(0.0);
            }
            Ok(sample)
        }
    }

    fn render_subtractive(
        &mut self,
        spec: &SubtractiveSpec,
        sample_rate: u32,
        absolute_frame: u64,
        filter: &mut FrameFilter,
    ) -> Result<(f32, f32)> {
        if self
            .envelope
            .finished(sample_rate, self.release_frame, absolute_frame)
        {
            self.active = false;
            return Ok((0.0, 0.0));
        }
        let amplitude = self.envelope.level(
            spec.amp_envelope,
            sample_rate,
            self.start_frame,
            self.release_frame,
            absolute_frame,
        ) as f32
            * self.binding.velocity;
        let frequency_hz = self.pitch_at(spec, sample_rate, absolute_frame);
        let control_state = Some(VoiceControlState {
            stochastic: self.stochastic.as_ref(),
            frequency: f64::from(frequency_hz),
            velocity: f64::from(self.binding.velocity),
            start_frame: self.start_frame,
            release_frame: self.release_frame,
            parameters: &self.binding.parameters,
        });
        let mut sample = 0.0;
        let mut one_shot_alive = false;
        let mut has_sustained_source = false;
        for (state, oscillator) in self.oscillators.iter_mut().zip(&spec.oscillators) {
            let frequency = if let Some(control) = &oscillator.frequency_control {
                evaluate(control, sample_rate, absolute_frame, control_state)? as f32
            } else {
                oscillator.frequency_hz.unwrap_or(frequency_hz)
                    * oscillator.ratio
                    * 2.0_f32.powf(oscillator.detune_cents / 1200.0)
            };
            let control_level =
                oscillator
                    .level_controls
                    .iter()
                    .try_fold(1.0_f32, |value, control| {
                        Ok::<f32, EngineError>(
                            value
                                * evaluate(control, sample_rate, absolute_frame, control_state)?
                                    as f32,
                        )
                    })?;
            let control_gain =
                oscillator
                    .gain_controls
                    .iter()
                    .try_fold(1.0_f32, |value, control| {
                        Ok::<f32, EngineError>(
                            value
                                * 10.0_f32.powf(
                                    evaluate(control, sample_rate, absolute_frame, control_state)?
                                        as f32
                                        / 20.0,
                                ),
                        )
                    })?;
            let pitch_multiplier = state
                .pitch_envelope
                .map_or(1.0, |envelope| envelope.multiplier(state.age, sample_rate));
            let source_envelope = state.decay_seconds.map_or(1.0, |seconds| {
                (-(state.age as f32 / sample_rate as f32) / seconds).exp()
            });
            if state.decay_seconds.is_some() {
                one_shot_alive |= source_envelope > RETIRE_LEVEL;
            } else {
                has_sustained_source = true;
            }
            let width = if let Some(control) = &oscillator.width_control {
                evaluate(control, sample_rate, absolute_frame, control_state)?
            } else {
                oscillator.width
            };
            if !width.is_finite() || !(0.0..=1.0).contains(&width) {
                return Err(EngineError::new(
                    "INVALID_CONTROL",
                    "square width must stay within 0..=1",
                ));
            }
            sample += state.next(
                oscillator,
                frequency * pitch_multiplier,
                width,
                sample_rate,
                &mut self.noise,
                oscillator.noise_color,
            ) * oscillator.level
                * control_level
                * control_gain
                * source_envelope;
        }
        if !has_sustained_source && !one_shot_alive {
            self.active = false;
            return Ok((0.0, 0.0));
        }
        if spec.lowpass_hz.is_some() || spec.lowpass_control.is_some() {
            let (f, damping) =
                filter.coefficients(spec, sample_rate, absolute_frame, control_state)?;
            let high = sample - self.filter_left - damping * self.filter_band;
            self.filter_band += f * high;
            self.filter_left += f * self.filter_band;
            sample = self.filter_left;
        }
        Ok((sample, amplitude))
    }
}

/// Compact analytic lifecycle metadata for a native timeline interval. This
/// excludes oscillator, filter, noise and nonlinear history.
#[derive(Clone)]
pub(crate) struct PreparedVoiceLifetime {
    pub(crate) binding: NoteBinding,
    pub(crate) start: u64,
    natural_end: u64,
    sample_rate: u32,
    amp: AmpEnvelope,
    release_frame: Option<u64>,
    envelope: EnvelopeState,
    choked: bool,
    one_shot: bool,
}

impl PreparedVoiceLifetime {
    pub(crate) fn end(&self) -> u64 {
        let Some(off) = self.release_frame else {
            return self.natural_end;
        };
        if off >= self.natural_end {
            return self.natural_end;
        }
        let (mut low, mut high) = (off, self.natural_end);
        while low < high {
            let middle = low + (high - low) / 2;
            if self
                .envelope
                .finished(self.sample_rate, self.release_frame, middle)
            {
                high = middle;
            } else {
                low = middle + 1;
            }
        }
        low
    }
    pub(crate) fn is_released(&self) -> bool {
        self.release_frame.is_some()
    }
    pub(crate) fn note_off(&mut self, frame: u64) {
        if !self.one_shot
            && self.release_frame.is_none()
            && frame > self.start
            && frame < self.end()
        {
            self.envelope.begin_release(
                self.amp,
                self.sample_rate,
                self.start,
                &mut self.release_frame,
                self.amp.release_seconds,
                frame,
            );
        }
    }
    pub(crate) fn choke(&mut self, frame: u64) {
        if frame > self.start && frame < self.end() {
            self.envelope.begin_release(
                self.amp,
                self.sample_rate,
                self.start,
                &mut self.release_frame,
                0.003,
                frame,
            );
            self.choked = true;
        }
    }
}

/// A fixed voice pool. Construction allocates the pool and each voice's fixed
/// oscillator state once; `render_add` performs no allocation and preserves
/// the caller's existing output so multiple programs can be mixed in place.
pub(crate) struct InstrumentProgram {
    spec: Arc<SubtractiveSpec>,
    sample_rate: u32,
    voices: Vec<Voice>,
    parallel: parallel::Workspace,
    cursor: usize,
    source_end: Option<usize>,
    alignment: Vec<f32>,
    alignment_right: Vec<f32>,
}

impl InstrumentProgram {
    /// Configuration compatibility is proved against validated native IR by
    /// the session; this owner independently checks physical state geometry.
    pub(crate) fn validate_migration(
        &self,
        candidate: &Self,
        moves: &[(usize, usize, std::sync::Arc<str>)],
    ) -> Result<()> {
        for (old, new, next_id) in moves {
            if let (Some(old), Some(new)) = (self.voices.get(*old), candidate.voices.get(*new)) {
                let compatible = match (&old.stochastic, &new.stochastic) {
                    (None, None) => true,
                    (Some(a), Some(b)) => {
                        a.compatible_configuration(b)
                            && (!a.has_voice_streams() || old.binding.note_id == *next_id)
                    }
                    _ => false,
                };
                if !compatible {
                    return Err(EngineError::new(
                        "INVALID_REVISION",
                        "stochastic voice identity differs",
                    ));
                }
            }
        }
        if self.sample_rate != candidate.sample_rate
            || self.source_end != candidate.source_end
            || self.alignment.len() != candidate.alignment.len()
            || self.alignment_right.len() != candidate.alignment_right.len()
            || self.spec.graph.as_ref().map(|g| g.ops.len())
                != candidate.spec.graph.as_ref().map(|g| g.ops.len())
            || moves.iter().any(|(old, new, _)| {
                !self.slot_is_active(*old)
                    || *new >= candidate.voices.len()
                    || candidate.slot_is_active(*new)
            })
        {
            return Err(EngineError::new(
                "INVALID_REVISION",
                "synth migration geometry differs",
            ));
        }
        Ok(())
    }

    pub(crate) fn migrate_into(
        &mut self,
        candidate: &mut Self,
        moves: &[(usize, usize, std::sync::Arc<str>)],
    ) {
        // Even idle nonlinear slots process every logical frame. Start the
        // fresh pool at the source cursor before moving retained voices and
        // their live output histories over it. The public playhead can lag.
        candidate.initialize(self.cursor);
        for (old, new, next_id) in moves {
            let (old, new) = (*old, *new);
            std::mem::swap(&mut self.voices[old], &mut candidate.voices[new]);
            candidate.voices[new].binding.note_id = next_id.clone();
        }
        std::mem::swap(&mut self.alignment, &mut candidate.alignment);
        std::mem::swap(&mut self.alignment_right, &mut candidate.alignment_right);
    }

    pub(crate) fn rebind_migrated_parameters(
        &mut self,
        slot: usize,
        parameters: Arc<[(Arc<str>, f64)]>,
    ) {
        self.voices[slot].binding.parameters = parameters;
    }

    pub(crate) fn initialize(&mut self, frame: usize) {
        for voice in &mut self.voices {
            voice.active = false;
            voice.release_frame = None;
            voice.detector_level = 0.0;
            if let Some(output) = &mut voice.output {
                output.initialize(frame);
            }
        }
        self.alignment.fill(0.0);
        self.alignment_right.fill(0.0);
        self.cursor = frame;
        // Ordinary slot reuse initializes oscillators, envelopes and bindings.
        // No old FIR drain remains audible after this discontinuity.
    }

    #[cfg(test)]
    pub(crate) fn new(spec: SubtractiveSpec, max_voices: usize, sample_rate: u32) -> Result<Self> {
        Self::new_shared(Arc::new(spec), max_voices, sample_rate, 0)
    }

    pub(crate) fn new_shared(
        spec: Arc<SubtractiveSpec>,
        max_voices: usize,
        sample_rate: u32,
        seed: i64,
    ) -> Result<Self> {
        if sample_rate == 0 || max_voices == 0 {
            return Err(EngineError::new(
                "INVALID_INSTRUMENT",
                "sample_rate and max_voices must be greater than zero",
            ));
        }
        spec.validate(sample_rate)?;
        if spec.glide_seconds > 0.0 && max_voices != 1 {
            return Err(EngineError::new(
                "INVALID_INSTRUMENT",
                "glide requires exactly one voice",
            ));
        }
        let stochastic_plan = spec.stochastic_plan()?;
        if max_voices >= 2 && crate::render::workers::count() > 1 {
            crate::render::workers::prepare()?;
        }
        let mut voices = Vec::with_capacity(max_voices);
        for _ in 0..max_voices {
            voices.push(Voice::new(&spec, &stochastic_plan, seed)?);
        }
        let parallel = parallel::Workspace::new(&spec, max_voices);
        Ok(Self {
            spec,
            sample_rate,
            voices,
            parallel,
            cursor: 0,
            source_end: None,
            alignment: Vec::new(),
            alignment_right: Vec::new(),
        })
    }

    /// Interactive retains live slots, not their JSON checkpoint envelopes.
    /// Charge vector capacities and bindings; nonlinear heap history keeps its
    /// conservative packed-state bound. Immutable specs are charged by the plan.
    pub(crate) fn prepared_state_bytes_bound(&self, binding_bytes: usize) -> Result<usize> {
        use crate::render::preparation::{add, multiply};
        let slots = multiply(self.voices.capacity(), std::mem::size_of::<Voice>())?;
        let bytes = add(std::mem::size_of::<Self>(), slots)?;
        let bytes = add(
            bytes,
            multiply(
                self.alignment.capacity() + self.alignment_right.capacity(),
                4,
            )?,
        )?;
        self.voices.iter().try_fold(bytes, |bytes, voice| {
            let bytes = add(
                bytes,
                voice
                    .stochastic
                    .as_ref()
                    .map_or(Ok(0), stochastic::State::state_bytes)?,
            )?;
            let oscillators = multiply(
                voice.oscillators.capacity(),
                std::mem::size_of::<OscillatorState>(),
            )?;
            let history = if voice.output.is_some() {
                super::nonlinear::STATE_BYTES_BOUND
            } else {
                0
            };
            let bytes = add(bytes, voice.graph.as_ref().map_or(0, graph::State::bytes))?;
            add(bytes, add(add(oscillators, history)?, binding_bytes)?)
        })
    }

    pub(crate) fn checkpoint_state_bytes_bound(&self, binding_bytes: usize) -> Result<usize> {
        let per_voice = self
            .spec
            .voice_state_bytes_bound()?
            .checked_add(binding_bytes)
            .ok_or_else(|| {
                EngineError::new("RESOURCE_LIMIT", "instrument state bound is too large")
            })?;
        per_voice
            .checked_mul(self.voices.len())
            .and_then(|value| {
                value.checked_add(
                    ((self.alignment.len() + self.alignment_right.len()) * 4).div_ceil(3) * 4,
                )
            })
            .and_then(|value| value.checked_add(1024))
            .ok_or_else(|| {
                EngineError::new("RESOURCE_LIMIT", "instrument state bound is too large")
            })
    }

    pub(crate) fn latency_frames(&self) -> usize {
        usize::from(self.voices[0].output.is_some()) * crate::dsp::graph_nonlinear::LATENCY
            + self.alignment.len()
    }

    pub(crate) fn configure_timing(&mut self, latency: usize, source_end: usize) -> Result<()> {
        let intrinsic =
            usize::from(self.voices[0].output.is_some()) * crate::dsp::graph_nonlinear::LATENCY;
        if self.cursor != 0
            || latency < intrinsic
            || latency - intrinsic > crate::dsp::processor::MAX_CHECKPOINT_STATE_BYTES / 8
        {
            return Err(EngineError::new(
                "RESOURCE_LIMIT",
                "instrument timing is incompatible or exceeds its alignment bound",
            ));
        }
        self.source_end = Some(source_end);
        self.alignment = vec![0.0; latency - intrinsic];
        self.alignment_right = if self.spec.graph.is_some() {
            vec![0.0; latency - intrinsic]
        } else {
            Vec::new()
        };
        Ok(())
    }

    pub(crate) fn source_end(&self) -> Option<usize> {
        self.source_end
    }

    /// Binds a stable note event to the lowest currently free slot. Overflow
    /// intentionally returns `None`. The renderer never calls this: it drives
    /// allocation through `scheduler::VoiceAllocator` and `reuse_slot`, so
    /// stealing policy lives in exactly one place. Retained for unit tests
    /// that exercise a program without standing up a scheduler.
    #[cfg(test)]
    /// Test-only allocation into the lowest free slot, starting the voice at
    /// frame 0. The render path allocates through the scheduler and
    /// `reuse_slot`, which supplies the voice's real NoteOn frame — the origin
    /// its voice-scoped controls are evaluated from.
    #[cfg(test)]
    fn note_on(&mut self, binding: NoteBinding) -> Result<Option<usize>> {
        binding.validate()?;
        let Some((slot, voice)) = self
            .voices
            .iter_mut()
            .enumerate()
            .find(|(_, voice)| !voice.active)
        else {
            return Ok(None);
        };
        voice.reset(binding, &self.spec, 0, self.sample_rate)?;
        if let Some(output) = &mut voice.output {
            output.start(0, voice.saturation.unwrap_or(0.0))?;
        }
        Ok(Some(slot))
    }

    /// Resets one known slot, for deterministic scheduler-selected stealing.
    pub(crate) fn reuse_slot(
        &mut self,
        slot: usize,
        binding: NoteBinding,
        start_frame: u64,
    ) -> Result<()> {
        binding.validate()?;
        let voice = self.voices.get_mut(slot).ok_or_else(|| {
            EngineError::new(
                "INVALID_VOICE_SLOT",
                "voice slot is outside this instrument pool",
            )
        })?;
        // Existing allocation policy owns note priority. A replacement restarts
        // the voice; only its instantaneous pitch carries into the next ramp.
        let from = if self.spec.glide_seconds > 0.0
            && voice.choke_release_seconds.is_none()
            && ((voice.active
                && !voice
                    .envelope
                    .finished(self.sample_rate, voice.release_frame, start_frame))
                || voice.release_frame == Some(start_frame))
        {
            voice.pitch_at(&self.spec, self.sample_rate, start_frame)
        } else {
            binding.frequency_hz
        };
        voice.reset(binding, &self.spec, start_frame, self.sample_rate)?;
        voice.glide_from_hz = from;
        if let Some(output) = &mut voice.output {
            output.start(start_frame as usize, voice.saturation.unwrap_or(0.0))?;
        }
        Ok(())
    }

    pub(crate) fn prepare_lifetime(
        &mut self,
        binding: &NoteBinding,
        start: u64,
        limit: u64,
    ) -> Result<PreparedVoiceLifetime> {
        let natural_end = self.prepare_note_end(binding, start, None, limit)?;
        Ok(PreparedVoiceLifetime {
            binding: binding.clone(),
            start,
            natural_end,
            one_shot: self.spec.one_shot,
            sample_rate: self.sample_rate,
            amp: self.spec.amp_envelope,
            release_frame: None,
            envelope: EnvelopeState::default(),
            choked: false,
        })
    }

    pub(crate) fn chase_prepared(
        &mut self,
        slot: usize,
        lifetime: &PreparedVoiceLifetime,
    ) -> Result<()> {
        if lifetime.sample_rate != self.sample_rate {
            return Err(EngineError::new(
                "INVALID_INSTRUMENT",
                "chased voice sample rate differs from preparation",
            ));
        }
        self.chase_slot(slot, lifetime.binding.clone(), lifetime.start, None, None)?;
        let voice = &mut self.voices[slot];
        voice.envelope = lifetime.envelope.clone();
        voice.release_frame = lifetime.release_frame;
        voice.choke_release_seconds = lifetime.choked.then_some(0.003);
        voice.active = (self.cursor as u64) < lifetime.end();
        if !voice.active
            && let Some(output) = &mut voice.output
        {
            output.initialize(self.cursor);
        }
        Ok(())
    }

    /// Resolve finite source support during preparation using the same
    /// voice-constant bindings, f32 decay law and release comparison as DSP.
    pub(crate) fn prepare_note_end(
        &mut self,
        binding: &NoteBinding,
        start: u64,
        note_off: Option<u64>,
        limit: u64,
    ) -> Result<u64> {
        if self.cursor != 0 || start >= limit {
            return Err(EngineError::new(
                "INVALID_TIME_RANGE",
                "voice support must be prepared inside its finite timeline",
            ));
        }
        binding.validate()?;
        let voice = &mut self.voices[0];
        voice.reset(binding.clone(), &self.spec, start, self.sample_rate)?;
        fn first_true(end: u64, predicate: impl Fn(u64) -> bool) -> u64 {
            let (mut low, mut high) = (0, end);
            while low < high {
                let middle = low + (high - low) / 2;
                if predicate(middle) {
                    high = middle;
                } else {
                    low = middle + 1;
                }
            }
            low
        }
        let mut end = limit;
        if let Some(off) = note_off.filter(|off| !self.spec.one_shot && *off > start && *off < end)
        {
            end = off
                + first_true(end - off, |age| {
                    age as f64 / f64::from(self.sample_rate)
                        >= self.spec.amp_envelope.release_seconds
                });
        }
        if voice
            .oscillators
            .iter()
            .all(|oscillator| oscillator.decay_seconds.is_some())
        {
            let longest = voice
                .oscillators
                .iter()
                .map(|oscillator| {
                    let seconds = oscillator.decay_seconds.expect("checked one-shot source");
                    first_true(end - start, |age| {
                        (-(age as f32 / self.sample_rate as f32) / seconds).exp() <= RETIRE_LEVEL
                    })
                })
                .max()
                .unwrap_or(0);
            end = end.min(start + longest);
        }
        Ok(end)
    }

    /// Transport restart in the ordinary voice owner. Oscillator/noise/filter
    /// history starts deterministically; note age and authored release clocks
    /// retain their original absolute frames instead of extending note support.
    pub(crate) fn chase_slot(
        &mut self,
        slot: usize,
        binding: NoteBinding,
        start_frame: u64,
        note_off_frame: Option<u64>,
        choke_frame: Option<u64>,
    ) -> Result<()> {
        let anchor = self.cursor as u64;
        binding.validate()?;
        if start_frame >= anchor
            || note_off_frame
                .into_iter()
                .chain(choke_frame)
                .any(|frame| frame <= start_frame || frame >= anchor)
        {
            return Err(EngineError::new(
                "INVALID_TIME_RANGE",
                "chased voice clocks must precede the initialization anchor",
            ));
        }
        let voice = self.voices.get_mut(slot).ok_or_else(|| {
            EngineError::new(
                "INVALID_VOICE_SLOT",
                "chased voice slot is outside the prepared pool",
            )
        })?;
        voice.reset(binding, &self.spec, start_frame, self.sample_rate)?;
        for oscillator in &mut voice.oscillators {
            oscillator.age = (anchor - start_frame) as usize;
        }
        if let Some(off) = note_off_frame.filter(|off| choke_frame.is_none_or(|choke| *off < choke))
        {
            voice.note_off(&self.spec, self.sample_rate, off);
        }
        if let Some(choke) = choke_frame {
            voice.choke(&self.spec, self.sample_rate, 0.003, choke);
        }
        if voice
            .envelope
            .finished(self.sample_rate, voice.release_frame, anchor)
        {
            voice.active = false;
        }
        if let Some(output) = &mut voice.output {
            output.initialize(self.cursor);
            if voice.active {
                output.start(self.cursor, voice.saturation.unwrap_or(0.0))?;
            }
        }
        Ok(())
    }

    pub(crate) fn note_off(&mut self, note_id: &str, frame: u64) -> bool {
        if self.spec.one_shot {
            return false;
        }
        let mut found = false;
        for voice in &mut self.voices {
            if voice.active && voice.binding.note_id.as_ref() == note_id {
                voice.note_off(&self.spec, self.sample_rate, frame);
                found = true;
            }
        }
        found
    }

    /// Quickly releases all active voices in this program. The scheduler uses
    /// the group metadata to call this for the affected drum instrument(s).
    pub(crate) fn choke(&mut self, release_seconds: f64, frame: u64) -> Result<()> {
        if !release_seconds.is_finite() || release_seconds < 0.0 {
            return Err(EngineError::new(
                "INVALID_INSTRUMENT",
                "choke release must be finite and non-negative",
            ));
        }
        for voice in &mut self.voices {
            voice.choke(&self.spec, self.sample_rate, release_seconds, frame);
        }
        Ok(())
    }

    /// Advance only when there can be no signal or retained processor history.
    /// Pending nonlinear output and nonzero alignment delays keep running after
    /// the last oscillator retires; only completely drained histories may skip.
    pub(crate) fn advance_silent(&mut self, frames: usize, absolute_frame: u64) -> bool {
        let Some(end) = (absolute_frame as usize).checked_add(frames) else {
            return false;
        };
        if frames > BLOCK_SIZE
            || self.alignment.iter().any(|sample| sample.to_bits() != 0)
            || self.voices.iter().any(|voice| {
                voice.active
                    || voice.output.as_ref().is_some_and(|output| {
                        !output.can_advance_silent(absolute_frame as usize, end)
                    })
            })
        {
            return false;
        }
        for voice in &mut self.voices {
            if let Some(output) = &mut voice.output {
                output.advance_silent(end);
            }
        }
        self.cursor = end;
        if audit::enabled() {
            audit::record_voice_block(frames.saturating_mul(self.voices.len()), 0);
        }
        true
    }

    /// Accumulates this program's voices into `output`, scaled by `gain` (a
    /// linear multiplier). The output is not cleared, so several programs sum
    /// in place. Summing is deliberately unnormalized: the API reference is
    /// explicit that the engine never silently normalizes instrument output.
    pub(crate) fn render_add(
        &mut self,
        output: &mut AudioBlock,
        frames: usize,
        gain: f32,
        absolute_frame: u64,
    ) -> Result<()> {
        self.render_add_internal(output, None, frames, gain, absolute_frame)
    }

    /// Accumulates into the ordinary mix and records the exact same layer
    /// contribution in a cleared tap block. Keeping both writes beside the
    /// computed sample preserves the legacy mix addition order without trying
    /// to recover a quiet tap by subtracting two already-rounded sums.
    pub(crate) fn render_add_tapped(
        &mut self,
        output: &mut AudioBlock,
        tap: &mut AudioBlock,
        frames: usize,
        gain: f32,
        absolute_frame: u64,
    ) -> Result<()> {
        self.render_add_internal(output, Some(tap), frames, gain, absolute_frame)
    }

    fn render_add_internal(
        &mut self,
        output: &mut AudioBlock,
        mut tap: Option<&mut AudioBlock>,
        frames: usize,
        gain: f32,
        absolute_frame: u64,
    ) -> Result<()> {
        if frames > BLOCK_SIZE {
            return Err(EngineError::new(
                "INVALID_BLOCK",
                "instrument render frames exceed AudioBlock capacity",
            ));
        }
        let audit_enabled = audit::enabled();
        let prepared = self.parallel.render(
            &mut self.voices,
            &self.spec,
            self.sample_rate,
            absolute_frame,
            self.source_end,
            frames,
            audit_enabled,
        )?;
        let mut active_voice_frames = prepared.unwrap_or(0);
        let shared_filter = self
            .spec
            .lowpass_control
            .iter()
            .chain(self.spec.lowpass_q_control.iter())
            .all(project_control);
        for frame in 0..frames {
            let mut filter = FrameFilter {
                shared: shared_filter,
                coefficients: None,
            };
            let at = absolute_frame as usize + frame;
            let mut mixed = 0.0;
            let mut mixed_right = 0.0;
            for (slot, voice) in self.voices.iter_mut().enumerate() {
                if prepared.is_some() {
                    let [left, right] = self.parallel.sample(slot, frame);
                    mixed += left;
                    mixed_right += right;
                    continue;
                }
                if self.source_end.is_some_and(|end| at >= end) {
                    voice.active = false;
                }
                if audit_enabled && voice.active {
                    active_voice_frames += 1;
                }
                if self.spec.graph.is_some() {
                    let [left, right] = voice.render_graph(
                        &self.spec,
                        self.sample_rate,
                        absolute_frame + frame as u64,
                    )?;
                    mixed += left;
                    mixed_right += right;
                } else {
                    mixed += voice.render_sample(
                        &self.spec,
                        self.sample_rate,
                        absolute_frame + frame as u64,
                        &mut filter,
                    )?;
                }
            }
            if !self.alignment.is_empty() {
                let index = at % self.alignment.len();
                std::mem::swap(&mut mixed, &mut self.alignment[index]);
            }
            if !self.alignment_right.is_empty() {
                let index = at % self.alignment_right.len();
                std::mem::swap(&mut mixed_right, &mut self.alignment_right[index]);
            }
            let sample = mixed * gain;
            let right = if self.spec.graph.is_some() {
                mixed_right * gain
            } else {
                sample
            };
            output.left[frame] += sample;
            output.right[frame] += right;
            if let Some(tap) = tap.as_deref_mut() {
                tap.left[frame] += sample;
                tap.right[frame] += right;
            }
        }
        self.cursor = absolute_frame as usize + frames;
        if audit_enabled {
            audit::record_voice_block(
                frames.saturating_mul(self.voices.len()),
                active_voice_frames,
            );
        }
        Ok(())
    }

    #[cfg(test)]
    fn active_voice_count(&self) -> usize {
        self.voices.iter().filter(|voice| voice.active).count()
    }

    pub(crate) fn slot_is_active(&self, slot: usize) -> bool {
        self.voices.get(slot).is_some_and(|voice| voice.active)
    }

    pub(crate) fn slot_detector_level(&self, slot: usize) -> Option<f32> {
        self.voices
            .get(slot)
            .filter(|voice| voice.active)
            .map(|voice| voice.detector_level)
    }

    pub(crate) fn slot_note_id(&self, slot: usize) -> Option<&str> {
        self.voices
            .get(slot)
            .filter(|voice| voice.active)
            .map(|voice| voice.binding.note_id.as_ref())
    }

    pub(crate) fn slot_binding(&self, slot: usize) -> Option<&NoteBinding> {
        self.voices
            .get(slot)
            .filter(|voice| voice.active)
            .map(|voice| &voice.binding)
    }

    pub(crate) fn slot_start_frame(&self, slot: usize) -> Option<u64> {
        self.voices
            .get(slot)
            .filter(|voice| voice.active)
            .map(|voice| voice.start_frame)
    }

    pub(crate) fn slot_is_released(&self, slot: usize) -> bool {
        self.voices
            .get(slot)
            .is_some_and(|voice| voice.active && voice.release_frame.is_some())
    }

    pub(crate) fn checkpoint(&self) -> Result<Value> {
        let voices = self
            .voices
            .iter()
            .map(|voice| {
                voice.active.then(|| VoiceCheckpoint {
                    stochastic: voice.stochastic.as_ref().map(stochastic::State::checkpoint),
                    graph: voice.graph.as_ref().map(graph::State::checkpoint),
                    note_id: voice.binding.note_id.to_string(),
                    frequency_bits: voice.binding.frequency_hz.to_bits(),
                    glide_from_bits: voice.glide_from_hz.to_bits(),
                    velocity_bits: voice.binding.velocity.to_bits(),
                    gate_bits: voice.binding.gate.to_bits(),
                    random_seed: voice.binding.random_seed,
                    parameters: voice
                        .binding
                        .parameters
                        .iter()
                        .map(|(name, value)| BindingCheckpoint {
                            name: name.to_string(),
                            value_bits: value.to_bits(),
                        })
                        .collect(),
                    envelope: EnvelopeCheckpoint {
                        release_level_bits: voice.envelope.release_level.to_bits(),
                        release_seconds_bits: voice.envelope.release_seconds.to_bits(),
                    },
                    oscillators: voice
                        .oscillators
                        .iter()
                        .map(|state| OscillatorCheckpoint {
                            phase_bits: state.phase.to_bits(),
                            band_phase_bits: state.band_phase.to_bits(),
                            age: state.age,
                            decay_seconds_bits: state.decay_seconds.map(f32::to_bits),
                            pitch_envelope: state.pitch_envelope.map(|envelope| {
                                PitchEnvelopeCheckpoint {
                                    from_semitones_bits: envelope.from_semitones.to_bits(),
                                    time_seconds_bits: envelope.time_seconds.to_bits(),
                                    components_bits: envelope.component_bits(),
                                }
                            }),
                        })
                        .collect(),
                    noise_state: voice.noise.state,
                    noise_pink_bits: voice.noise.pink.to_bits(),
                    noise_previous_bits: voice.noise.previous.to_bits(),
                    filter_left_bits: voice.filter_left.to_bits(),
                    filter_right_bits: voice.filter_right.to_bits(),
                    filter_band_bits: voice.filter_band.to_bits(),
                    choke_release_seconds_bits: voice.choke_release_seconds.map(f64::to_bits),
                    choke_age: voice.choke_age,
                    detector_level_bits: voice.detector_level.to_bits(),
                    start_frame: voice.start_frame,
                    release_frame: voice.release_frame,
                    saturation_bits: voice.saturation.map(f32::to_bits),
                })
            })
            .collect();
        Ok(serde_json::to_value(InstrumentCheckpoint {
            version: if self.spec.graph.is_some() {
                "instrument-graph-v1"
            } else {
                "instrument-program-v5"
            }
            .into(),
            sample_rate: self.sample_rate,
            voices,
            frame: self.cursor,
            source_end: self.source_end,
            alignment: crate::dsp::state_encoding::encode(
                &self
                    .alignment
                    .iter()
                    .flat_map(|sample| sample.to_bits().to_le_bytes())
                    .collect::<Vec<_>>(),
            ),
            alignment_right: crate::dsp::state_encoding::encode(
                &self
                    .alignment_right
                    .iter()
                    .flat_map(|v| v.to_bits().to_le_bytes())
                    .collect::<Vec<_>>(),
            ),
            outputs: self
                .voices
                .iter()
                .map(|voice| {
                    voice
                        .output
                        .as_ref()
                        .map(VoiceOutput::checkpoint)
                        .transpose()
                })
                .collect::<Result<_>>()?,
        })?)
    }

    pub(crate) fn restore_checkpoint(&mut self, value: &Value, frame: usize) -> Result<()> {
        let state: InstrumentCheckpoint = serde_json::from_value(value.clone()).map_err(|_| {
            EngineError::new(
                "INVALID_CHECKPOINT",
                "instrument checkpoint shape is invalid",
            )
        })?;
        if state.version
            != if self.spec.graph.is_some() {
                "instrument-graph-v1"
            } else {
                "instrument-program-v5"
            }
            || state.sample_rate != self.sample_rate
            || state.voices.len() != self.voices.len()
            || state.outputs.len() != self.voices.len()
            || state.frame != frame
            || state.source_end != self.source_end
        {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "instrument checkpoint version, rate, or voice extent is incompatible",
            ));
        }
        let alignment_right = crate::dsp::state_encoding::decode(
            &state.alignment_right,
            self.alignment_right.len() * 4,
        )?;
        let alignment_right = alignment_right
            .chunks_exact(4)
            .enumerate()
            .map(|(index, word)| {
                let bits = u32::from_le_bytes(word.try_into().expect("alignment extent"));
                if index >= frame && bits != 0 {
                    return Err(EngineError::new(
                        "INVALID_CHECKPOINT",
                        "unwritten right alignment must be zero",
                    ));
                }
                checkpoint_f32(bits, "right alignment")
            })
            .collect::<Result<Vec<_>>>()?;
        let alignment =
            crate::dsp::state_encoding::decode(&state.alignment, self.alignment.len() * 4)?;
        let alignment = alignment
            .chunks_exact(4)
            .enumerate()
            .map(|(index, word)| {
                let bits = u32::from_le_bytes(word.try_into().expect("decoded alignment extent"));
                let value = checkpoint_f32(bits, "output alignment")?;
                if index >= frame && bits != 0 {
                    return Err(EngineError::new(
                        "INVALID_CHECKPOINT",
                        "unwritten instrument alignment must be zero",
                    ));
                }
                Ok(value)
            })
            .collect::<Result<Vec<_>>>()?;
        let frame = u64::try_from(frame).map_err(|_| {
            EngineError::new(
                "INVALID_CHECKPOINT",
                "instrument checkpoint frame is too large",
            )
        })?;
        for (voice, checkpoint) in self.voices.iter_mut().zip(state.voices) {
            let Some(checkpoint) = checkpoint else {
                if voice.active {
                    return Err(EngineError::new(
                        "INVALID_CHECKPOINT",
                        "instrument checkpoint cannot clear an active fresh voice",
                    ));
                }
                continue;
            };
            if checkpoint.note_id.is_empty()
                || checkpoint.start_frame >= frame
                || checkpoint
                    .release_frame
                    .is_some_and(|release| release > frame || release < checkpoint.start_frame)
                || checkpoint.noise_state == 0
                || checkpoint.oscillators.len() != voice.oscillators.len()
                || checkpoint
                    .parameters
                    .windows(2)
                    .any(|pair| pair[0].name >= pair[1].name)
                || checkpoint
                    .parameters
                    .iter()
                    .any(|binding| binding.name.is_empty())
            {
                return Err(EngineError::new(
                    "INVALID_CHECKPOINT",
                    "instrument checkpoint identity, timing, or extent is incompatible",
                ));
            }
            let parameters = checkpoint
                .parameters
                .iter()
                .map(|binding| {
                    Ok((
                        Arc::<str>::from(binding.name.as_str()),
                        checkpoint_f64(binding.value_bits, "parameter")?,
                    ))
                })
                .collect::<Result<Vec<_>>>()?;
            let binding = NoteBinding {
                note_id: Arc::from(checkpoint.note_id.as_str()),
                frequency_hz: checkpoint_f32(checkpoint.frequency_bits, "frequency")?,
                velocity: checkpoint_f32(checkpoint.velocity_bits, "velocity")?,
                gate: checkpoint_f32(checkpoint.gate_bits, "gate")?,
                random_seed: checkpoint.random_seed,
                parameters: Arc::from(parameters),
            };
            binding.validate().map_err(|_| {
                EngineError::new(
                    "INVALID_CHECKPOINT",
                    "instrument checkpoint note binding is incompatible",
                )
            })?;
            voice
                .reset(
                    binding,
                    &self.spec,
                    checkpoint.start_frame,
                    self.sample_rate,
                )
                .map_err(|_| {
                    EngineError::new(
                        "INVALID_CHECKPOINT",
                        "instrument checkpoint resolved binding is incompatible",
                    )
                })?;
            match (&mut voice.stochastic, checkpoint.stochastic) {
                (Some(owner), Some(saved)) => owner.restore(saved)?,
                (None, None) => {}
                _ => {
                    return Err(EngineError::new(
                        "INVALID_CHECKPOINT",
                        "voice stochastic topology differs",
                    ));
                }
            }
            match (&mut voice.graph, checkpoint.graph, &self.spec.graph) {
                (Some(graph), Some(state), Some(plan)) => graph.restore(state, plan)?,
                (None, None, None) => {}
                _ => {
                    return Err(EngineError::new(
                        "INVALID_CHECKPOINT",
                        "voice graph topology differs",
                    ));
                }
            }
            if checkpoint.saturation_bits != voice.saturation.map(f32::to_bits) {
                return Err(EngineError::new(
                    "INVALID_CHECKPOINT",
                    "instrument checkpoint resolved saturation is incompatible",
                ));
            }
            let expected_age = usize::try_from(frame - checkpoint.start_frame).map_err(|_| {
                EngineError::new("INVALID_CHECKPOINT", "instrument voice age is too large")
            })?;
            for (oscillator, restored) in voice.oscillators.iter_mut().zip(checkpoint.oscillators) {
                let expected_pitch = oscillator.pitch_envelope.map(|envelope| {
                    (
                        envelope.from_semitones.to_bits(),
                        envelope.time_seconds.to_bits(),
                        envelope.component_bits(),
                    )
                });
                let restored_pitch = restored.pitch_envelope.as_ref().map(|envelope| {
                    (
                        envelope.from_semitones_bits,
                        envelope.time_seconds_bits,
                        envelope.components_bits,
                    )
                });
                if restored.age != expected_age
                    || restored.decay_seconds_bits != oscillator.decay_seconds.map(f32::to_bits)
                    || restored_pitch != expected_pitch
                {
                    return Err(EngineError::new(
                        "INVALID_CHECKPOINT",
                        "instrument checkpoint oscillator binding or age is incompatible",
                    ));
                }
                let phase = checkpoint_f32(restored.phase_bits, "oscillator phase")?;
                if !(0.0..1.0).contains(&phase) {
                    return Err(EngineError::new(
                        "INVALID_CHECKPOINT",
                        "instrument checkpoint oscillator phase is incompatible",
                    ));
                }
                let band_phase = f64::from_bits(restored.band_phase_bits);
                if !band_phase.is_finite()
                    || band_phase.is_sign_negative()
                    || !(0.0..1.0).contains(&band_phase)
                {
                    return Err(EngineError::new(
                        "INVALID_CHECKPOINT",
                        "instrument band-limited phase is incompatible",
                    ));
                }
                oscillator.phase = phase;
                oscillator.band_phase = band_phase;
                oscillator.age = restored.age;
            }
            let level = checkpoint_f64(checkpoint.envelope.release_level_bits, "release level")?;
            let seconds =
                checkpoint_f64(checkpoint.envelope.release_seconds_bits, "release seconds")?;
            let expected_seconds = checkpoint
                .choke_release_seconds_bits
                .map(f64::from_bits)
                .unwrap_or(self.spec.amp_envelope.release_seconds);
            if (self.spec.one_shot
                && checkpoint.release_frame.is_some()
                && checkpoint.choke_release_seconds_bits.is_none())
                || !(0.0..=1.0).contains(&level)
                || seconds.is_sign_negative()
                || if checkpoint.release_frame.is_some() {
                    seconds != expected_seconds || seconds == 0.0
                } else {
                    level.to_bits() != 0 || seconds.to_bits() != 0
                }
            {
                return Err(EngineError::new(
                    "INVALID_CHECKPOINT",
                    "instrument checkpoint release is incompatible",
                ));
            }
            if let Some(release) = checkpoint.release_frame
                && ((release < frame
                    && (frame - 1 - release) as f64 / f64::from(self.sample_rate) >= seconds)
                    || (checkpoint.choke_release_seconds_bits.is_none()
                        && level.to_bits()
                            != self
                                .spec
                                .amp_envelope
                                .level(
                                    (release - checkpoint.start_frame) as f64
                                        / f64::from(self.sample_rate),
                                )
                                .to_bits()))
            {
                return Err(EngineError::new(
                    "INVALID_CHECKPOINT",
                    "instrument release origin or lifetime is incompatible",
                ));
            }
            voice.envelope = EnvelopeState {
                release_level: level,
                release_seconds: seconds,
            };
            let from = checkpoint_f32(checkpoint.glide_from_bits, "glide pitch")?;
            if from <= 0.0
                || (self.spec.glide_seconds == 0.0 && from.to_bits() != checkpoint.frequency_bits)
            {
                return Err(EngineError::new(
                    "INVALID_CHECKPOINT",
                    "instrument checkpoint glide is incompatible",
                ));
            }
            voice.glide_from_hz = from;
            voice.noise.state = checkpoint.noise_state;
            voice.noise.pink = checkpoint_f32(checkpoint.noise_pink_bits, "pink state")?;
            voice.noise.previous = checkpoint_f32(checkpoint.noise_previous_bits, "noise history")?;
            voice.filter_left = checkpoint_f32(checkpoint.filter_left_bits, "left filter")?;
            voice.filter_right = checkpoint_f32(checkpoint.filter_right_bits, "right filter")?;
            voice.filter_band = checkpoint_f32(checkpoint.filter_band_bits, "filter band")?;
            voice.choke_release_seconds = checkpoint
                .choke_release_seconds_bits
                .map(|bits| checkpoint_f64(bits, "choke release"))
                .transpose()?;
            if voice.choke_release_seconds.is_some() && checkpoint.release_frame.is_none() {
                return Err(EngineError::new(
                    "INVALID_CHECKPOINT",
                    "instrument checkpoint choke state lacks a release frame",
                ));
            }
            voice.choke_age = checkpoint.choke_age;
            voice.detector_level =
                checkpoint_f32(checkpoint.detector_level_bits, "detector level")?;
            voice.release_frame = checkpoint.release_frame;
        }
        for (voice, state) in self.voices.iter_mut().zip(state.outputs) {
            match (&mut voice.output, state) {
                (Some(output), Some(state)) => output.restore(
                    &state,
                    frame as usize,
                    voice
                        .active
                        .then_some((voice.start_frame as usize, voice.saturation.unwrap_or(0.0))),
                )?,
                (None, None) => {}
                _ => {
                    return Err(EngineError::new(
                        "INVALID_CHECKPOINT",
                        "instrument nonlinear output topology is incompatible",
                    ));
                }
            }
        }
        self.alignment = alignment;
        self.alignment_right = alignment_right;
        self.cursor = frame as usize;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const RATE: u32 = 48_000;

    #[test]
    fn compound_pitch_one_shot_state_and_choke_are_exact() {
        for rate in [44_100, 48_000, 96_000] {
            let make = || {
                let mut spec = SubtractiveSpec::single(Waveform::Sine, AmpEnvelope::instant());
                spec.one_shot = true;
                spec.oscillators[0].decay_ms = Some(VoiceConstant::Static(220.0));
                spec.oscillators[0].pitch_envelope = Some(PitchEnvelopeSpec {
                    from_octaves: VoiceConstant::Static(2.0),
                    time_ms: None,
                    components: vec![
                        (VoiceConstant::Static(0.9), VoiceConstant::Static(2.0)),
                        (VoiceConstant::Static(0.1), VoiceConstant::Static(40.0)),
                    ],
                });
                let mut program = InstrumentProgram::new(spec, 2, rate).unwrap();
                program
                    .note_on(NoteBinding {
                        note_id: "kick".into(),
                        frequency_hz: 50.0,
                        velocity: 0.8,
                        gate: 1.0,
                        random_seed: 0,
                        parameters: Arc::from(Vec::new()),
                    })
                    .unwrap();
                program
            };
            let mut actual = make();
            let mut sustained = make();
            assert_eq!(render(&mut actual, 127), render(&mut sustained, 127));
            actual.note_off("kick", 127);
            assert_eq!(render(&mut actual, 777), render(&mut sustained, 777));
            let snapshot = actual.checkpoint().unwrap();
            let mut restored = make();
            restored.restore_checkpoint(&snapshot, 904).unwrap();
            assert_eq!(render(&mut actual, 509), render(&mut restored, 509));
            let mut bad = snapshot.clone();
            bad["voices"][0]["oscillators"][0]["pitchEnvelope"]["componentsBits"][0][0] =
                serde_json::json!(f64::NAN.to_bits());
            assert!(make().restore_checkpoint(&bad, 904).is_err());
            let mut missing = snapshot;
            missing["voices"][0]["oscillators"][0]["pitchEnvelope"]
                .as_object_mut()
                .unwrap()
                .remove("componentsBits");
            assert!(make().restore_checkpoint(&missing, 904).is_err());
            actual.choke(0.003, 1413).unwrap();
            render(&mut actual, (f64::from(rate) * 0.003).ceil() as usize);
            assert!(render(&mut actual, 64).iter().all(|sample| *sample == 0.0));
        }
    }

    #[test]
    fn harmonic_phase_round_trips_and_rejects_legacy_or_out_of_domain_state() {
        let make = || {
            let mut program = InstrumentProgram::new(
                SubtractiveSpec::single(Waveform::Square, AmpEnvelope::instant()),
                1,
                RATE,
            )
            .unwrap();
            program
                .note_on(NoteBinding {
                    note_id: "phase".into(),
                    frequency_hz: 9876.5,
                    velocity: 1.0,
                    gate: 1.0,
                    random_seed: 1,
                    parameters: Arc::from(Vec::new()),
                })
                .unwrap();
            program
        };
        let mut uninterrupted = make();
        render(&mut uninterrupted, 317);
        let snapshot = uninterrupted.checkpoint().unwrap();
        let mut restored = make();
        restored.restore_checkpoint(&snapshot, 317).unwrap();
        assert_eq!(render(&mut restored, 509), render(&mut uninterrupted, 509));
        for bits in [
            1.0_f64.to_bits(),
            (-0.0_f64).to_bits(),
            f64::NAN.to_bits(),
            f64::INFINITY.to_bits(),
        ] {
            let mut invalid = snapshot.clone();
            invalid["voices"][0]["oscillators"][0]["bandPhaseBits"] = serde_json::json!(bits);
            assert_eq!(
                make().restore_checkpoint(&invalid, 317).unwrap_err().code,
                "INVALID_CHECKPOINT"
            );
        }
        let mut legacy = snapshot;
        legacy["version"] = serde_json::json!("instrument-program-v1");
        assert_eq!(
            make().restore_checkpoint(&legacy, 317).unwrap_err().code,
            "INVALID_CHECKPOINT"
        );
    }

    fn sine_program(max_voices: usize, release: f32) -> InstrumentProgram {
        InstrumentProgram::new(
            SubtractiveSpec::single(
                Waveform::Sine,
                AmpEnvelope {
                    attack_seconds: 0.0,
                    decay_seconds: 0.0,
                    sustain: 1.0,
                    release_seconds: f64::from(release),
                    exponential: false,
                },
            ),
            max_voices,
            RATE,
        )
        .unwrap()
    }

    fn render(program: &mut InstrumentProgram, frames: usize) -> Vec<f32> {
        let mut result = Vec::with_capacity(frames);
        let mut remaining = frames;
        while remaining > 0 {
            let count = remaining.min(BLOCK_SIZE);
            let mut block = AudioBlock::new();
            program
                .render_add(&mut block, count, 1.0, program.cursor as u64)
                .unwrap();
            result.extend_from_slice(&block.left[..count]);
            remaining -= count;
        }
        result
    }

    #[test]
    fn shared_project_filter_matches_individual_voice_evaluation_at_every_rate() {
        let node = |kind: &str, scope: &str, parameters: Value, inputs: Vec<ControlIr>| ControlIr {
            kind: kind.into(),
            unit: "hz".into(),
            scope: scope.into(),
            parameters,
            inputs,
            structural_hash: String::new(),
            clock: None,
            musical_curve: None,
        };
        let literal = |value: f64| serde_json::json!({"value":{"unit":"hz","value":value}});
        for rate in [44_100, 48_000, 96_000] {
            for relative in [false, true] {
                let changing = if relative {
                    node("rel-note", "voice", serde_json::json!({}), vec![])
                } else {
                    node(
                        "lfo",
                        "project",
                        serde_json::json!({"rate":{"unit":"hz","value":3.0},"shape":"sine"}),
                        vec![],
                    )
                };
                let control = node(
                    "plus",
                    "project",
                    serde_json::json!({}),
                    vec![
                        node("constant", "project", literal(2000.0), vec![]),
                        node(
                            "times",
                            "project",
                            literal(if relative { 3.0 } else { 1000.0 }),
                            vec![changing],
                        ),
                    ],
                );
                assert_eq!(project_control(&control), !relative);
                let mut spec = SubtractiveSpec::single(Waveform::Sine, AmpEnvelope::instant());
                spec.lowpass_control = Some(control);
                let mut reference_spec = spec.clone();
                // The root plus operator does not consume scope; its inputs
                // keep their original clocks. This selects the uncached path.
                reference_spec.lowpass_control.as_mut().unwrap().scope = "voice".into();
                let mut actual = InstrumentProgram::new(spec, 4, rate).unwrap();
                let mut reference = InstrumentProgram::new(reference_spec, 4, rate).unwrap();
                reference.parallel.enabled = false;
                for slot in 0..4 {
                    let note = NoteBinding {
                        note_id: format!("filter-{slot}").into(),
                        frequency_hz: 180.0 + slot as f32 * 70.0,
                        velocity: 0.2 + slot as f32 * 0.1,
                        gate: 1.0,
                        random_seed: slot as u64,
                        parameters: Arc::from([]),
                    };
                    actual.reuse_slot(slot, note.clone(), 0).unwrap();
                    reference.reuse_slot(slot, note, 0).unwrap();
                }
                assert_eq!(render(&mut actual, 1024), render(&mut reference, 1024));
                actual.note_off("filter-1", 1024);
                reference.note_off("filter-1", 1024);
                assert_eq!(render(&mut actual, 1024), render(&mut reference, 1024));
                for (a, b) in actual.voices.iter().zip(&reference.voices) {
                    assert_eq!(a.filter_left.to_bits(), b.filter_left.to_bits());
                    assert_eq!(a.filter_band.to_bits(), b.filter_band.to_bits());
                }
            }
        }
    }

    #[test]
    fn silent_advance_preserves_state_and_later_audio_but_keeps_output_history_running() {
        let mut skipped = sine_program(2, 0.001);
        let mut reference = sine_program(2, 0.001);
        for _ in 0..7 {
            assert!(skipped.advance_silent(317, skipped.cursor as u64));
            assert!(
                render(&mut reference, 317)
                    .iter()
                    .all(|value| *value == 0.0)
            );
        }
        assert_eq!(
            skipped.checkpoint().unwrap(),
            reference.checkpoint().unwrap()
        );
        let note = NoteBinding {
            note_id: "after-silence".into(),
            frequency_hz: 330.0,
            velocity: 0.5,
            gate: 1.0,
            random_seed: 19,
            parameters: Arc::from([]),
        };
        skipped.note_on(note.clone()).unwrap();
        reference.note_on(note).unwrap();
        assert!(!skipped.advance_silent(127, skipped.cursor as u64));
        assert_eq!(render(&mut skipped, 127), render(&mut reference, 127));
        let frame = skipped.cursor as u64;
        skipped.note_off("after-silence", frame);
        reference.note_off("after-silence", frame);
        assert_eq!(render(&mut skipped, 256), render(&mut reference, 256));
        assert!(skipped.advance_silent(127, skipped.cursor as u64));
        render(&mut reference, 127);
        assert_eq!(
            skipped.checkpoint().unwrap(),
            reference.checkpoint().unwrap()
        );
        let mut aligned = sine_program(1, 0.0);
        aligned.configure_timing(8, 4096).unwrap();
        aligned.alignment[0] = 0.125;
        assert!(!aligned.advance_silent(127, 0));
        assert_eq!(render(&mut aligned, 8)[0], 0.125);
        assert!(aligned.advance_silent(127, 8));
        let mut spec = SubtractiveSpec::single(Waveform::Sine, AmpEnvelope::instant());
        spec.saturation = Some(VoiceConstant::Static(0.8));
        let mut nonlinear = InstrumentProgram::new(spec, 1, RATE).unwrap();
        let mut nonlinear_reference =
            InstrumentProgram::new((*nonlinear.spec).clone(), 1, RATE).unwrap();
        assert!(nonlinear.advance_silent(127, 0));
        render(&mut nonlinear_reference, 127);
        assert_eq!(
            nonlinear.checkpoint().unwrap(),
            nonlinear_reference.checkpoint().unwrap()
        );
        let note = NoteBinding {
            note_id: "nonlinear-after-silence".into(),
            frequency_hz: 330.0,
            velocity: 0.5,
            gate: 1.0,
            random_seed: 19,
            parameters: Arc::from([]),
        };
        nonlinear
            .reuse_slot(0, note.clone(), nonlinear.cursor as u64)
            .unwrap();
        nonlinear_reference
            .reuse_slot(0, note, nonlinear_reference.cursor as u64)
            .unwrap();
        assert_eq!(
            render(&mut nonlinear, 1024),
            render(&mut nonlinear_reference, 1024)
        );
        let frame = nonlinear.cursor as u64;
        nonlinear.note_off("nonlinear-after-silence", frame);
        nonlinear_reference.note_off("nonlinear-after-silence", frame);
        assert_eq!(
            render(&mut nonlinear, 1),
            render(&mut nonlinear_reference, 1)
        );
        assert!(!nonlinear.advance_silent(127, nonlinear.cursor as u64));
        assert_eq!(
            render(&mut nonlinear, 1024),
            render(&mut nonlinear_reference, 1024)
        );
        assert!(nonlinear.advance_silent(317, nonlinear.cursor as u64));
        render(&mut nonlinear_reference, 317);
        assert_eq!(
            nonlinear.checkpoint().unwrap(),
            nonlinear_reference.checkpoint().unwrap()
        );
    }

    #[test]
    fn analytic_envelopes_cover_both_curves_interruptions_and_exact_retirement() {
        for rate in [44_100, 48_000, 96_000] {
            for exponential in [false, true] {
                for sustain in [0.0_f64, 0.00001, 0.3, 1.0] {
                    let spec = AmpEnvelope {
                        attack_seconds: 0.0113,
                        decay_seconds: 0.0137,
                        sustain,
                        release_seconds: 0.0179,
                        exponential,
                    };
                    let reference = |frame: u64| {
                        let time = frame as f64 / f64::from(rate);
                        if time < 0.0113 {
                            let x = time / 0.0113;
                            if exponential { x.powi(2) } else { x }
                        } else if time < 0.025 {
                            let x = (time - 0.0113) / 0.0137;
                            if exponential && sustain > 0.0 {
                                (sustain.ln() * x).exp()
                            } else {
                                1.0 - (1.0 - sustain) * x
                            }
                        } else {
                            sustain
                        }
                    };
                    let mut envelope = EnvelopeState::default();
                    for frame in 0..rate / 25 {
                        assert!(
                            (envelope.level(spec, rate, 0, None, u64::from(frame))
                                - reference(u64::from(frame)))
                            .abs()
                                < 1e-12
                        );
                    }
                    for off in [rate / 200, rate / 50, rate / 25] {
                        let off = u64::from(off);
                        envelope.release_level = envelope.level(spec, rate, 0, None, off);
                        envelope.release_seconds = spec.release_seconds;
                        for age in 0..rate / 40 {
                            let frame = off + u64::from(age);
                            let expected = reference(off)
                                * (1.0 - f64::from(age) / f64::from(rate) / 0.0179).max(0.0);
                            assert!(
                                (envelope.level(spec, rate, 0, Some(off), frame) - expected).abs()
                                    < 1e-12
                            );
                            assert_eq!(
                                envelope.finished(rate, Some(off), frame),
                                f64::from(age) / f64::from(rate) >= 0.0179
                            );
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn choke_matches_exact_three_ms_release_and_restores_mid_release() {
        for rate in [44_100, 48_000, 96_000] {
            let make = || {
                let mut program = InstrumentProgram::new(
                    SubtractiveSpec::single(
                        Waveform::Sine,
                        AmpEnvelope {
                            attack_seconds: 0.0,
                            decay_seconds: 0.0,
                            sustain: 1.0,
                            release_seconds: 3.0 / 1000.0,
                            exponential: false,
                        },
                    ),
                    1,
                    rate,
                )
                .unwrap();
                program
                    .note_on(NoteBinding {
                        note_id: "tone".into(),
                        frequency_hz: 220.0,
                        velocity: 1.0,
                        gate: 1.0,
                        random_seed: 1,
                        parameters: Arc::from(Vec::new()),
                    })
                    .unwrap();
                render(&mut program, 317);
                program
            };
            let mut choked = make();
            let mut released = make();
            choked.choke(0.003, 317).unwrap();
            assert!(released.note_off("tone", 317));
            assert_eq!(render(&mut choked, 37), render(&mut released, 37));
            let snapshot = choked.checkpoint().unwrap();
            assert_eq!(
                snapshot["voices"][0]["chokeReleaseSecondsBits"],
                serde_json::json!(0.003_f64.to_bits())
            );
            let mut restored = make();
            restored.restore_checkpoint(&snapshot, 354).unwrap();
            let expected = render(&mut released, 513);
            assert_eq!(render(&mut choked, 513), expected);
            assert_eq!(render(&mut restored, 513), expected);
            assert_eq!(choked.active_voice_count(), 0);
            let mut legacy = snapshot.clone();
            legacy["version"] = serde_json::json!("instrument-program-v4");
            assert_eq!(
                make().restore_checkpoint(&legacy, 354).unwrap_err().code,
                "INVALID_CHECKPOINT"
            );
            for bits in [
                f64::NAN.to_bits(),
                f64::INFINITY.to_bits(),
                (-0.003_f64).to_bits(),
            ] {
                let mut bad = snapshot.clone();
                bad["voices"][0]["chokeReleaseSecondsBits"] = serde_json::json!(bits);
                assert_eq!(
                    make().restore_checkpoint(&bad, 354).unwrap_err().code,
                    "INVALID_CHECKPOINT"
                );
            }
        }
    }

    #[test]
    fn mono_retrigger_glides_from_current_pitch_and_restores_attack_and_release() {
        let binding = |id: &str, frequency_hz| NoteBinding {
            note_id: id.into(),
            frequency_hz,
            velocity: 0.6,
            gate: 1.0,
            random_seed: 1,
            parameters: Arc::from(Vec::new()),
        };
        for rate in [44_100, 48_000, 96_000] {
            let make = || {
                let mut spec = SubtractiveSpec::single(
                    Waveform::Sine,
                    AmpEnvelope {
                        attack_seconds: 0.08,
                        decay_seconds: 0.03,
                        sustain: 0.4,
                        release_seconds: 0.04,
                        exponential: true,
                    },
                );
                spec.glide_seconds = 0.1;
                InstrumentProgram::new(spec, 1, rate).unwrap()
            };
            let mut program = make();
            program.reuse_slot(0, binding("a", 220.0), 0).unwrap();
            render(&mut program, rate as usize / 50);
            program
                .reuse_slot(0, binding("b", 880.0), program.cursor as u64)
                .unwrap();
            assert_eq!(program.voices[0].glide_from_hz, 220.0);
            render(&mut program, rate as usize / 20);
            let frame = program.cursor as u64;
            assert!((program.voices[0].pitch_at(&program.spec, rate, frame) - 440.0).abs() < 1e-4);
            program.reuse_slot(0, binding("c", 110.0), frame).unwrap();
            assert!(!program.note_off("b", frame));
            assert!((program.voices[0].glide_from_hz - 440.0).abs() < 1e-4);
            render(&mut program, rate as usize / 30);
            for released in [false, true] {
                if released {
                    let frame = program.cursor as u64;
                    assert!(program.note_off("c", frame));
                    render(&mut program, 127);
                }
                let snapshot = program.checkpoint().unwrap();
                let mut restored = make();
                restored
                    .restore_checkpoint(&snapshot, program.cursor)
                    .unwrap();
                assert_eq!(restored.checkpoint().unwrap(), snapshot);
                assert_eq!(render(&mut program, 513), render(&mut restored, 513));
                {
                    let mut bad = snapshot.clone();
                    bad["voices"][0]["glideFromBits"] = serde_json::json!(f32::NAN.to_bits());
                    assert_eq!(
                        make()
                            .restore_checkpoint(&bad, snapshot["frame"].as_u64().unwrap() as usize)
                            .unwrap_err()
                            .code,
                        "INVALID_CHECKPOINT"
                    );
                }
                let mut bad = snapshot.clone();
                bad["voices"][0]["envelope"]["releaseSecondsBits"] =
                    serde_json::json!(0.123_f64.to_bits());
                assert_eq!(
                    make()
                        .restore_checkpoint(&bad, snapshot["frame"].as_u64().unwrap() as usize)
                        .unwrap_err()
                        .code,
                    "INVALID_CHECKPOINT"
                );
            }
            let frame = program.cursor as u64;
            program.choke(0.003, frame).unwrap();
            let choke_frame = program.voices[0].release_frame;
            program.note_off("c", frame + 1);
            assert_eq!(
                program.voices[0].release_frame, choke_frame,
                "NoteOff cannot lengthen a choke"
            );
            render(&mut program, rate as usize / 100);
            assert_eq!(program.active_voice_count(), 0);
            program
                .reuse_slot(0, binding("d", 330.0), program.cursor as u64)
                .unwrap();
            assert_eq!(
                program.voices[0].glide_from_hz, 330.0,
                "a silent gap starts at the authored pitch"
            );
        }
    }

    #[test]
    fn all_256_nonlinear_slots_fit_the_admitted_state_and_restore_every_history() {
        let make = || {
            let mut spec = SubtractiveSpec::single(Waveform::Sine, AmpEnvelope::instant());
            spec.saturation = Some(VoiceConstant::Static(0.8));
            let mut program = InstrumentProgram::new(spec, 256, RATE).unwrap();
            program.configure_timing(800, 4096).unwrap();
            program
        };
        let mut program = make();
        for slot in 0..256 {
            let id = format!("note-{slot:064}");
            program
                .reuse_slot(
                    slot,
                    NoteBinding {
                        note_id: Arc::from(id.as_str()),
                        frequency_hz: 83.0 + slot as f32 * 7.0,
                        velocity: 0.25,
                        gate: 1.0,
                        random_seed: stable_voice_seed("bound", &id),
                        parameters: Arc::from(Vec::new()),
                    },
                    0,
                )
                .unwrap();
        }
        let mut output = AudioBlock::new();
        program.render_add(&mut output, 17, 1.0, 0).unwrap();
        let snapshot = program.checkpoint().unwrap();
        let bytes = crate::ir::canonical::canonical_json(&snapshot)
            .unwrap()
            .len();
        let bound = program.checkpoint_state_bytes_bound(128).unwrap();
        assert!(bytes <= bound, "actual={bytes} bound={bound}");
        assert!(
            bound < 15 * 1024 * 1024,
            "program bound leaves room for allocator/session metadata"
        );
        assert_eq!(snapshot["outputs"].as_array().unwrap().len(), 256);
        let mut restored = make();
        restored.restore_checkpoint(&snapshot, 17).unwrap();
        assert_eq!(restored.checkpoint().unwrap(), snapshot);
        output.clear(1);
        program.render_add(&mut output, 1, 1.0, 17).unwrap();
        let mut second = AudioBlock::new();
        restored.render_add(&mut second, 1, 1.0, 17).unwrap();
        assert_eq!(
            restored.checkpoint().unwrap(),
            program.checkpoint().unwrap()
        );
    }

    #[test]
    fn polyphony_sums_isolated_voices_without_normalization() {
        let mut one = sine_program(2, 0.01);
        one.note_on(NoteBinding {
            note_id: "one".into(),
            frequency_hz: 220.0,
            velocity: 0.25,
            gate: 1.0,
            random_seed: stable_voice_seed("test", "one"),
            parameters: Arc::from(Vec::new()),
        })
        .unwrap();
        let single = render(&mut one, 64);

        let mut two = sine_program(2, 0.01);
        two.note_on(NoteBinding {
            note_id: "one".into(),
            frequency_hz: 220.0,
            velocity: 0.25,
            gate: 1.0,
            random_seed: stable_voice_seed("test", "one"),
            parameters: Arc::from(Vec::new()),
        })
        .unwrap();
        two.note_on(NoteBinding {
            note_id: "two".into(),
            frequency_hz: 220.0,
            velocity: 0.25,
            gate: 1.0,
            random_seed: stable_voice_seed("test", "two"),
            parameters: Arc::from(Vec::new()),
        })
        .unwrap();
        let doubled = render(&mut two, 64);
        assert_eq!(two.active_voice_count(), 2);
        for (single, doubled) in single.iter().zip(doubled) {
            assert!((doubled - 2.0 * single).abs() < 1e-6);
        }
    }

    #[test]
    fn note_off_enters_release_then_retires() {
        let mut program = sine_program(1, 0.002);
        program
            .note_on(NoteBinding {
                note_id: "release".into(),
                frequency_hz: 110.0,
                velocity: 0.5,
                gate: 1.0,
                random_seed: stable_voice_seed("test", "release"),
                parameters: Arc::from(Vec::new()),
            })
            .unwrap();
        let held = render(&mut program, 32);
        assert!(held.iter().any(|sample| sample.abs() > 0.01));
        assert!(program.note_off("release", 32));
        let release = render(&mut program, 160);
        assert!(release[0].abs() > release.last().unwrap().abs());
        assert_eq!(program.active_voice_count(), 0);
    }

    #[test]
    fn prepared_voice_chase_preserves_compounded_choke_release_metadata() {
        let binding = NoteBinding {
            note_id: "compound-chase".into(),
            frequency_hz: 330.0,
            velocity: 0.5,
            gate: 1.0,
            random_seed: 19,
            parameters: Arc::from([]),
        };
        let offset = u64::from(RATE) * 90;
        let mut chased = sine_program(1, 0.3);
        let mut lifetime = chased.prepare_lifetime(&binding, 0, offset + 2000).unwrap();
        lifetime.choke(offset + 100);
        let first_end = lifetime.end();
        lifetime.choke(offset + 170);
        assert!(lifetime.end() > first_end);
        assert!(lifetime.is_released());
        let mut reference = sine_program(1, 0.3);
        reference.note_on(binding).unwrap();
        render(&mut reference, 100);
        reference.choke(0.003, 100).unwrap();
        render(&mut reference, 70);
        reference.choke(0.003, 170).unwrap();
        render(&mut reference, 31);
        reference.voices[0].oscillators[0].phase = 0.0;
        reference.voices[0].oscillators[0].band_phase = 0.0;
        chased.initialize((offset + 201) as usize);
        chased.chase_prepared(0, &lifetime).unwrap();
        assert_eq!(render(&mut chased, 127), render(&mut reference, 127));
    }

    #[test]
    fn prepared_voice_note_support_uses_the_ordinary_f32_decay_boundary() {
        let mut program = noise_program(1, 0.007);
        let binding = NoteBinding {
            note_id: "indexed-noise".into(),
            frequency_hz: 330.0,
            velocity: 0.5,
            gate: 1.0,
            random_seed: 19,
            parameters: Arc::from([]),
        };
        let end = program
            .prepare_note_end(&binding, 0, None, 100_000)
            .unwrap();
        assert!(end > 100 && end < 100_000);
        program.initialize(0);
        program.note_on(binding).unwrap();
        render(&mut program, end as usize);
        assert!(program.slot_is_active(0));
        render(&mut program, 1);
        assert!(!program.slot_is_active(0));
    }

    #[test]
    fn prepared_voice_chase_keeps_original_release_clock_with_restarted_phase() {
        let binding = NoteBinding {
            note_id: "chased-release".into(),
            frequency_hz: 330.0,
            velocity: 0.5,
            gate: 1.0,
            random_seed: 19,
            parameters: Arc::from([]),
        };
        let mut reference = sine_program(1, 0.3);
        reference.note_on(binding.clone()).unwrap();
        render(&mut reference, 100);
        reference.note_off("chased-release", 100);
        render(&mut reference, 2400);
        // The Interactive policy restarts phase, independently of the ordinary
        // release envelope established by NoteOff above.
        reference.voices[0].oscillators[0].phase = 0.0;
        reference.voices[0].oscillators[0].band_phase = 0.0;
        let anchor = u64::from(RATE) * 90;
        let mut chased = sine_program(1, 0.3);
        chased.initialize(anchor as usize);
        chased
            .chase_slot(0, binding.clone(), 10, Some(anchor - 2400), None)
            .unwrap();
        assert_eq!(chased.voices[0].start_frame, 10);
        assert_eq!(chased.voices[0].release_frame, Some(anchor - 2400));
        assert_eq!(render(&mut chased, 127), render(&mut reference, 127));
        chased.initialize((anchor + u64::from(RATE)) as usize);
        chased
            .chase_slot(0, binding, 10, Some(anchor - 2400), None)
            .unwrap();
        assert!(render(&mut chased, 127).iter().all(|sample| *sample == 0.0));
    }

    #[test]
    fn prepared_voice_specifications_share_configuration_without_sharing_live_state() {
        let mut active = sine_program(2, 0.3);
        let mut independent =
            InstrumentProgram::new_shared(active.spec.clone(), 2, RATE, 0).unwrap();
        assert!(Arc::ptr_eq(&active.spec, &independent.spec));
        assert_ne!(active.voices.as_ptr(), independent.voices.as_ptr());
        let binding = NoteBinding {
            note_id: "shared-configuration".into(),
            frequency_hz: 330.0,
            velocity: 0.5,
            gate: 1.0,
            random_seed: 19,
            parameters: Arc::from([]),
        };
        active.note_on(binding.clone()).unwrap();
        independent.note_on(binding).unwrap();
        assert_eq!(render(&mut active, 97), render(&mut independent, 97));
        let state = independent.checkpoint().unwrap();
        active.initialize(48_000 * 90);
        assert_eq!(independent.checkpoint().unwrap(), state);
        assert!(
            render(&mut independent, 127)
                .iter()
                .any(|sample| *sample != 0.0)
        );
    }

    #[test]
    fn note_migration_aligns_idle_nonlinear_slots_without_resetting_retained_audio() {
        let make = |slots| {
            let mut spec = (*sine_program(slots, 0.3).spec).clone();
            spec.saturation = Some(VoiceConstant::Static(0.8));
            let mut program = InstrumentProgram::new(spec, slots, RATE).unwrap();
            program.configure_timing(917, 48_000 * 4).unwrap();
            program
        };
        let note = |id: &str| NoteBinding {
            note_id: id.into(),
            frequency_hz: 330.0,
            velocity: 0.5,
            gate: 1.0,
            random_seed: 19,
            parameters: Arc::from([]),
        };
        let mut reference = make(3);
        let mut old = make(2);
        old.reuse_slot(1, note("held"), 0).unwrap();
        reference.reuse_slot(0, note("held"), 0).unwrap();
        assert_eq!(render(&mut old, 1601), render(&mut reference, 1601));
        let mut next = make(3);
        let moves = [(1, 0, Arc::from("held"))];
        old.validate_migration(&next, &moves).unwrap();
        old.migrate_into(&mut next, &moves);
        assert_eq!(render(&mut next, 97), render(&mut reference, 97));
        for program in [&mut next, &mut reference] {
            program.reuse_slot(1, note("later"), 1698).unwrap();
        }
        assert_eq!(render(&mut next, 1701), render(&mut reference, 1701));

        let mut empty = make(1);
        next.validate_migration(&empty, &[]).unwrap();
        next.migrate_into(&mut empty, &[]);
        assert_eq!(empty.active_voice_count(), 0);
        assert!(render(&mut empty, 1701)[917..].iter().all(|x| *x == 0.0));
    }

    #[test]
    fn prepared_voice_initialization_discards_release_and_pending_nonlinear_output() {
        let make = || {
            let mut spec = (*sine_program(2, 0.3).spec).clone();
            spec.saturation = Some(VoiceConstant::Static(0.8));
            let mut program = InstrumentProgram::new(spec, 2, 48_000).unwrap();
            program.configure_timing(917, 48_000 * 240).unwrap();
            program
        };
        let binding = NoteBinding {
            note_id: "initialized".into(),
            frequency_hz: 330.0,
            velocity: 0.5,
            gate: 1.0,
            random_seed: 19,
            parameters: Arc::from([]),
        };
        let mut used = make();
        let storage = used.voices.as_ptr();
        for anchor in [0, 17, 48_000 * 90, 0] {
            used.initialize(0);
            used.reuse_slot(0, binding.clone(), 0).unwrap();
            render(&mut used, 997);
            used.note_off("initialized", 997);
            render(&mut used, 129);
            used.initialize(anchor);
            assert_eq!(used.active_voice_count(), 0);
            assert!(render(&mut used, 999).iter().all(|x| *x == 0.0));
            let mut fresh = make();
            fresh.initialize(anchor + 999);
            used.reuse_slot(0, binding.clone(), (anchor + 999) as u64)
                .unwrap();
            fresh
                .reuse_slot(0, binding.clone(), (anchor + 999) as u64)
                .unwrap();
            assert_eq!(render(&mut used, 1701), render(&mut fresh, 1701));
            assert_eq!(used.voices.as_ptr(), storage);
        }
    }

    #[test]
    fn reset_and_reuse_restarts_phase_and_noise_deterministically() {
        let mut program = sine_program(1, 0.0);
        let note = NoteBinding {
            note_id: "stable-id".into(),
            frequency_hz: 330.0,
            velocity: 0.5,
            gate: 1.0,
            random_seed: stable_voice_seed("test", "stable-id"),
            parameters: Arc::from(Vec::new()),
        };
        program.note_on(note.clone()).unwrap();
        let first = render(&mut program, 96);
        program.reuse_slot(0, note, program.cursor as u64).unwrap();
        let second = render(&mut program, 96);
        assert_eq!(first, second);
    }

    /// A percussion-shaped voice as the template compiler actually lowers one:
    /// decaying metallic noise, no note-pitch tracking.
    fn noise_program(max_voices: usize, decay: f32) -> InstrumentProgram {
        let mut oscillator = OscillatorSpec::new(Waveform::Noise);
        oscillator.noise_color = NoiseColor::Metallic;
        oscillator.decay_ms = Some(VoiceConstant::Static(f64::from(decay) * 1000.0));
        InstrumentProgram::new(
            SubtractiveSpec {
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
            },
            max_voices,
            RATE,
        )
        .unwrap()
    }

    #[test]
    fn noise_voices_are_finite_and_stay_below_unity_at_defaults() {
        let mut program = noise_program(2, 0.07);
        program
            .note_on(NoteBinding {
                note_id: "percussion".into(),
                frequency_hz: 440.0,
                velocity: 1.0,
                gate: 1.0,
                random_seed: stable_voice_seed("test", "percussion"),
                parameters: Arc::from(Vec::new()),
            })
            .unwrap();
        let samples = render(&mut program, RATE as usize / 2);
        assert!(samples.iter().all(|sample| sample.is_finite()));
        assert!(samples.iter().all(|sample| sample.abs() < 1.0));
    }

    #[test]
    fn same_note_id_produces_identical_noise_pcm() {
        let mut left = noise_program(1, 0.22);
        let mut right = noise_program(1, 0.22);
        let note = NoteBinding {
            note_id: "noise-note".into(),
            frequency_hz: 300.0,
            velocity: 0.7,
            gate: 1.0,
            random_seed: stable_voice_seed("test", "noise-note"),
            parameters: Arc::from(Vec::new()),
        };
        left.note_on(note.clone()).unwrap();
        right.note_on(note).unwrap();
        assert_eq!(render(&mut left, 2048), render(&mut right, 2048));
    }

    #[test]
    fn choke_releases_a_long_noise_voice_quickly() {
        let mut program = noise_program(1, 0.28);
        program
            .note_on(NoteBinding {
                note_id: "open-hat".into(),
                frequency_hz: 440.0,
                velocity: 1.0,
                gate: 1.0,
                random_seed: stable_voice_seed("test", "open-hat"),
                parameters: Arc::from(Vec::new()),
            })
            .unwrap();
        render(&mut program, 64);
        program.choke(0.002, 64).unwrap();
        render(&mut program, 256);
        assert_eq!(program.active_voice_count(), 0);
    }

    #[test]
    fn zero_gate_is_rejected_before_it_allocates_a_voice() {
        let mut program = sine_program(1, 0.01);
        let error = program
            .note_on(NoteBinding {
                note_id: "silent".into(),
                frequency_hz: 440.0,
                velocity: 1.0,
                gate: 0.0,
                random_seed: stable_voice_seed("test", "silent"),
                parameters: Arc::from(Vec::new()),
            })
            .unwrap_err();
        assert_eq!(error.code, "INVALID_NOTE");
        assert_eq!(program.active_voice_count(), 0);
    }
}
