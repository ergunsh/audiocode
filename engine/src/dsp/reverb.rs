//! Deterministic stereo Schroeder/Moorer-style algorithmic reverb. Four
//! parallel damped feedback combs feed two serial all-pass diffusers per
//! channel. The dry path is never delayed, so this processor has zero latency;
//! its independently declared tail is enforced by the route executor.

use crate::audio::buffer::DecodedAudio;
#[cfg(test)]
use crate::dsp::processor::MAX_CHECKPOINT_STATE_BYTES;
use crate::dsp::processor::{EffectProcessor, HistoryStorage, state_reservation};
use crate::error::{EngineError, Result};
use crate::ir::effect_control::{EffectParameter, EffectUnit};
use crate::ir::types::EffectIr;
use crate::value::round_ties_even;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[cfg(test)]
use std::sync::Mutex;

#[cfg(test)]
thread_local! {
    pub(crate) static EXECUTED_FRAMES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
pub(crate) static EXECUTED_FRAMES_TEST_LOCK: Mutex<()> = Mutex::new(());

const REFERENCE_SAMPLE_RATE: f64 = 44_100.0;
const COMB_REFERENCE_FRAMES: [[usize; 4]; 2] = [[1117, 1187, 1277, 1361], [1151, 1213, 1301, 1381]];
const ALLPASS_REFERENCE_FRAMES: [[usize; 2]; 2] = [[557, 443], [577, 467]];
const ALLPASS_FEEDBACK: f32 = 0.5;
const AUTO_TAIL_LINEAR: f64 = 1.0e-6; // -120 dB amplitude.
const CHECKPOINT_FIXED_BYTES_BOUND: usize = 64 * 1024;
const CHECKPOINT_SAMPLE_BITS_BYTES_BOUND: usize = 11;

#[derive(Debug)]
struct Config {
    motion: Option<super::reverb_motion::Motion>,
    comb_endpoints: [[[usize; 2]; 4]; 2],
    allpass_endpoints: [[[usize; 2]; 2]; 2],
    predelay_frames: usize,
    comb_frames: [[usize; 4]; 2],
    comb_feedback: [[f32; 4]; 2],
    allpass_frames: [[usize; 2]; 2],
    damping: f32,
    mix: EffectParameter,
    tail_frames: usize,
}

fn exact_unit(value: &Value, expected: &str, label: &str) -> Result<f64> {
    let object = value.as_object().ok_or_else(|| {
        EngineError::new(
            "INVALID_UNIT_VALUE",
            format!("{label} must be a tagged unit"),
        )
    })?;
    if object.len() != 2 || object.get("unit").and_then(Value::as_str) != Some(expected) {
        return Err(EngineError::new(
            "UNIT_MISMATCH",
            format!("{label} requires {expected}"),
        ));
    }
    object
        .get("value")
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
        .ok_or_else(|| EngineError::new("INVALID_UNIT_VALUE", format!("{label} must be finite")))
}

fn round_nonnegative_frames(seconds: f64, sample_rate: u32, label: &str) -> Result<usize> {
    round_ties_even(seconds * f64::from(sample_rate))?
        .try_into()
        .map_err(|_| EngineError::new("RESOURCE_LIMIT", format!("{label} is too large")))
}

fn is_prime(value: usize) -> bool {
    if value < 2 {
        return false;
    }
    if value.is_multiple_of(2) {
        return value == 2;
    }
    let mut divisor = 3_usize;
    while divisor <= value / divisor {
        if value.is_multiple_of(divisor) {
            return false;
        }
        divisor += 2;
    }
    true
}

fn next_prime(mut value: usize) -> Result<usize> {
    value = value.max(2);
    while !is_prime(value) {
        value = value
            .checked_add(1)
            .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "reverb delay line is too large"))?;
    }
    Ok(value)
}

fn topology_frames(reference: usize, scale: f64, sample_rate: u32) -> Result<usize> {
    let frames =
        round_ties_even(reference as f64 * scale * f64::from(sample_rate) / REFERENCE_SAMPLE_RATE)?;
    next_prime(
        usize::try_from(frames)
            .map_err(|_| EngineError::new("RESOURCE_LIMIT", "reverb delay line is too large"))?,
    )
}

fn config(effect: &EffectIr, sample_rate: u32) -> Result<Config> {
    let EffectIr::Reverb(effect) = effect else {
        return Err(EngineError::new("INVALID_IR", "effect is not a reverb"));
    };
    let size_parameter = EffectParameter::prepare(&effect.size, EffectUnit::Normalized)?;
    let decay_parameter = EffectParameter::prepare(&effect.decay, EffectUnit::Milliseconds)?;
    let size_bounds = crate::ir::control_bounds::parameter(&effect.size, "norm", false)?
        .within(0.0, 1.0, false)?;
    let decay_bounds = crate::ir::control_bounds::parameter(&effect.decay, "ms", false)?.within(
        0.0,
        1_800_000.0,
        true,
    )?;
    let moving =
        size_parameter.static_value().is_none() || decay_parameter.static_value().is_none();
    let size = size_parameter.static_value().unwrap_or(size_bounds.max);
    let decay_ms = decay_parameter.static_value().unwrap_or(decay_bounds.max);
    let damping = exact_unit(&effect.damping, "norm", "reverb damping")?;
    let predelay_ms = exact_unit(&effect.predelay, "ms", "reverb predelay")?;
    let mix = EffectParameter::prepare(&effect.mix, EffectUnit::Normalized)?;
    if !(0.0..=1.0).contains(&size) || !(0.0..=1.0).contains(&damping) {
        return Err(EngineError::new(
            "INVALID_UNIT_VALUE",
            "reverb size, damping, and mix must be normalized",
        ));
    }
    if decay_ms <= 0.0 || decay_ms > 1_800_000.0 {
        return Err(EngineError::new(
            "INVALID_UNIT_VALUE",
            "reverb decay must be positive and no greater than 1800000 ms",
        ));
    }
    if !(0.0..=60_000.0).contains(&predelay_ms) {
        return Err(EngineError::new(
            "INVALID_UNIT_VALUE",
            "reverb predelay must be nonnegative and no greater than 60000 ms",
        ));
    }
    let scale = 0.5 + 1.5 * size;
    let mut comb_endpoints = [[[0_usize; 2]; 4]; 2];
    let mut allpass_endpoints = [[[0_usize; 2]; 2]; 2];
    let mut comb_frames = [[0_usize; 4]; 2];
    let mut comb_feedback = [[0.0_f32; 4]; 2];
    let mut allpass_frames = [[0_usize; 2]; 2];
    let decay_seconds = decay_ms * 0.001;
    for channel in 0..2 {
        for (index, reference) in COMB_REFERENCE_FRAMES[channel].iter().enumerate() {
            let endpoints = [
                topology_frames(*reference, 0.5, sample_rate)?,
                topology_frames(*reference, 2.0, sample_rate)?,
            ];
            comb_endpoints[channel][index] = endpoints;
            let frames = if moving {
                tap(endpoints, size_bounds.max).ceil() as usize + 2
            } else {
                topology_frames(*reference, scale, sample_rate)?
            };
            comb_frames[channel][index] = frames;
            let delay_seconds = frames as f64 / f64::from(sample_rate);
            comb_feedback[channel][index] =
                10.0_f64.powf(-3.0 * delay_seconds / decay_seconds) as f32;
        }
        for (index, reference) in ALLPASS_REFERENCE_FRAMES[channel].iter().enumerate() {
            let endpoints = [
                topology_frames(*reference, 0.5, sample_rate)?,
                topology_frames(*reference, 2.0, sample_rate)?,
            ];
            allpass_endpoints[channel][index] = endpoints;
            allpass_frames[channel][index] = if moving {
                tap(endpoints, size_bounds.max).ceil() as usize + 2
            } else {
                topology_frames(*reference, scale, sample_rate)?
            };
        }
    }
    let predelay_frames =
        round_nonnegative_frames(predelay_ms * 0.001, sample_rate, "reverb predelay")?;
    let explicit_tail = if effect.max_tail.is_null() {
        None
    } else {
        let max_tail_ms = exact_unit(&effect.max_tail, "ms", "reverb maxTail")?;
        if max_tail_ms <= 0.0 || max_tail_ms > 3_600_000.0 {
            return Err(EngineError::new(
                "INVALID_UNIT_VALUE",
                "reverb maxTail must be positive and no greater than one hour",
            ));
        }
        Some(round_nonnegative_frames(
            max_tail_ms * 0.001,
            sample_rate,
            "reverb maxTail",
        )?)
    };
    let tail_frames = if mix.static_value() == Some(0.0) {
        0
    } else if let Some(frames) = explicit_tail {
        frames
    } else {
        let decay_frames = if moving {
            let mut bound = 0_usize;
            for endpoints in comb_endpoints.iter().flatten() {
                let minimum = tap(*endpoints, size_bounds.min);
                let maximum = tap(*endpoints, size_bounds.max).ceil() + 2.0;
                let gain = 10.0_f64
                    .powf(-3.0 * minimum / sample_rate as f64 / (decay_bounds.max * 0.001))
                    as f32;
                let repeats = (AUTO_TAIL_LINEAR.ln() / f64::from(gain).ln())
                    .ceil()
                    .max(1.0);
                let frames = maximum * repeats;
                if !frames.is_finite() || frames > sample_rate as f64 * 3600.0 {
                    return Err(EngineError::new(
                        "RESOURCE_LIMIT",
                        "moving room automatic tail exceeds one hour; author finite maxTail",
                    ));
                }
                bound = bound.max(frames.ceil() as usize);
            }
            bound
        } else {
            round_nonnegative_frames(
                2.0 * decay_seconds,
                sample_rate,
                "reverb automatic decay tail",
            )?
        };
        let diffuser_repeats =
            (AUTO_TAIL_LINEAR.ln() / f64::from(ALLPASS_FEEDBACK).ln()).ceil() as usize;
        let diffuser_frames = (0..2).try_fold(0_usize, |sum, index| {
            let delay = allpass_frames[0][index].max(allpass_frames[1][index]);
            sum.checked_add(delay.checked_mul(diffuser_repeats).ok_or_else(|| {
                EngineError::new("RESOURCE_LIMIT", "reverb diffuser tail is too large")
            })?)
            .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "reverb tail is too large"))
        })?;
        predelay_frames
            .checked_add(decay_frames)
            .and_then(|frames| frames.checked_add(diffuser_frames))
            .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "reverb tail is too large"))?
    };
    if moving && tail_frames > sample_rate as usize * 3600 {
        return Err(EngineError::new(
            "RESOURCE_LIMIT",
            "moving room tail exceeds one hour",
        ));
    }
    let motion = if moving {
        let hash = crate::ir::canonical::sha256_prefixed(
            crate::ir::canonical::canonical_json(&json!({
                "algorithm":"room-motion-v1", "sampleRate":sample_rate,
                "size":effect.size, "decay":effect.decay, "damping":effect.damping,
                "predelay":effect.predelay, "maxTail":effect.max_tail,
            }))?
            .as_bytes(),
        );
        Some(super::reverb_motion::Motion::new(
            size_parameter,
            decay_parameter,
            size_bounds,
            decay_bounds,
            hash,
            sample_rate,
        ))
    } else {
        None
    };
    Ok(Config {
        motion,
        comb_endpoints,
        allpass_endpoints,
        predelay_frames,
        comb_frames,
        comb_feedback,
        allpass_frames,
        damping: damping as f32,
        mix,
        tail_frames,
    })
}

fn tap(endpoints: [usize; 2], size: f64) -> f64 {
    endpoints[0] as f64 + (endpoints[1] - endpoints[0]) as f64 * size
}

struct DelayLine {
    values: Vec<f32>,
    index: usize,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LineCheckpoint {
    frames: usize,
    index: usize,
    sample_bits: Vec<u32>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PredelayCheckpoint {
    channel_index: usize,
    line: Option<LineCheckpoint>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CombCheckpoint {
    stage_index: usize,
    line: LineCheckpoint,
    damped_bits: u32,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CombChannelCheckpoint {
    channel_index: usize,
    stages: Vec<CombCheckpoint>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DiffuserCheckpoint {
    stage_index: usize,
    line: LineCheckpoint,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DiffuserChannelCheckpoint {
    channel_index: usize,
    stages: Vec<DiffuserCheckpoint>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CheckpointState {
    kind: String,
    version: String,
    predelay: Vec<PredelayCheckpoint>,
    combs: Vec<CombChannelCheckpoint>,
    diffusers: Vec<DiffuserChannelCheckpoint>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    motion: Option<super::reverb_motion::Snapshot>,
}

impl DelayLine {
    fn new(frames: usize) -> Self {
        Self {
            values: vec![0.0; frames],
            index: 0,
        }
    }

    fn read(&self) -> f32 {
        self.values[self.index]
    }

    fn read_fractional(&self, distance: f64) -> f32 {
        let at = (self.index as f64 - distance).rem_euclid(self.values.len() as f64);
        let first = at.floor() as usize;
        let fraction = (at - first as f64) as f32;
        self.values[first]
            + (self.values[(first + 1) % self.values.len()] - self.values[first]) * fraction
    }

    fn write_advance(&mut self, value: f32) {
        self.values[self.index] = value;
        self.index = (self.index + 1) % self.values.len();
    }

    fn checkpoint(&self) -> LineCheckpoint {
        LineCheckpoint {
            frames: self.values.len(),
            index: self.index,
            sample_bits: self.values.iter().map(|sample| sample.to_bits()).collect(),
        }
    }

    fn restore(checkpoint: LineCheckpoint, expected_frames: usize) -> Result<Self> {
        if checkpoint.frames != expected_frames
            || checkpoint.sample_bits.len() != expected_frames
            || checkpoint.index >= expected_frames
        {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "reverb checkpoint delay-line extent or index is incompatible",
            ));
        }
        let values = checkpoint
            .sample_bits
            .into_iter()
            .map(|bits| {
                let sample = f32::from_bits(bits);
                sample.is_finite().then_some(sample).ok_or_else(|| {
                    EngineError::new(
                        "INVALID_CHECKPOINT",
                        "reverb checkpoint samples must be finite",
                    )
                })
            })
            .collect::<Result<Vec<_>>>()?;
        Ok(Self {
            values,
            index: checkpoint.index,
        })
    }
}

struct Comb {
    line: DelayLine,
    feedback: f32,
    damped: f32,
}

impl Comb {
    fn process(&mut self, input: f32, damping_alpha: f32) -> f32 {
        let delayed = self.line.read();
        self.damped += (delayed - self.damped) * damping_alpha;
        self.line.write_advance(input + self.damped * self.feedback);
        delayed
    }
}

struct AllPass {
    line: DelayLine,
}

pub(crate) struct ReverbEffectProcessor {
    config: Config,
    predelay: [Option<DelayLine>; 2],
    combs: [Vec<Comb>; 2],
    diffusers: [Vec<AllPass>; 2],
}

impl AllPass {
    fn process(&mut self, input: f32) -> f32 {
        let delayed = self.line.read();
        self.line.write_advance(input + delayed * ALLPASS_FEEDBACK);
        delayed - input
    }
}

pub(crate) fn tail_frames(effect: &EffectIr, sample_rate: u32) -> Result<usize> {
    let EffectIr::Reverb(_) = effect else {
        return Ok(0);
    };
    Ok(config(effect, sample_rate)?.tail_frames)
}

fn history_sample_count(config: &Config) -> Result<usize> {
    let predelay = config
        .predelay_frames
        .checked_mul(2)
        .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "reverb state is too large"))?;
    config
        .comb_frames
        .iter()
        .flatten()
        .chain(config.allpass_frames.iter().flatten())
        .try_fold(predelay, |sum, frames| {
            sum.checked_add(*frames)
                .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "reverb state is too large"))
        })
}

pub(crate) fn checkpoint_state_bytes_bound(effect: &EffectIr, sample_rate: u32) -> Result<usize> {
    let controls = super::prepared_control::parameters_bytes(&serde_json::to_value(effect)?)?;
    state_bytes_bound(
        &config(effect, sample_rate)?,
        HistoryStorage::Checkpoint,
        controls,
    )
}

fn state_bytes_bound(config: &Config, storage: HistoryStorage, controls: usize) -> Result<usize> {
    let (sample_bytes, overhead) = match storage {
        HistoryStorage::Live => {
            // The processor owns the predelay headers inline. Each channel also
            // owns one heap entry per comb and diffuser, plus their sample buffers.
            let stages = size_of::<[[Comb; 4]; 2]>() + size_of::<[[AllPass; 2]; 2]>();
            (
                size_of::<f32>(),
                size_of::<ReverbEffectProcessor>() + stages,
            )
        }
        HistoryStorage::Checkpoint => (
            CHECKPOINT_SAMPLE_BITS_BYTES_BOUND,
            CHECKPOINT_FIXED_BYTES_BOUND,
        ),
    };
    state_reservation(history_sample_count(config)?, sample_bytes, overhead)?
        .checked_add(controls)
        .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "reverb state is too large"))
}

impl ReverbEffectProcessor {
    pub(crate) fn new(effect: &EffectIr, sample_rate: u32) -> Result<Self> {
        let config = config(effect, sample_rate)?;
        if config.motion.is_some()
            && checkpoint_state_bytes_bound(effect, sample_rate)?
                > super::processor::MAX_CHECKPOINT_STATE_BYTES
        {
            return Err(EngineError::new(
                "RESOURCE_LIMIT",
                "moving room state exceeds 16 MiB",
            ));
        }
        Ok(Self::from_config(config))
    }

    pub(crate) fn for_audition(
        effect: &EffectIr,
        sample_rate: u32,
        storage: HistoryStorage,
        controls: usize,
    ) -> Result<(Self, usize)> {
        let config = config(effect, sample_rate)?;
        let bytes = state_bytes_bound(&config, storage, controls)?;
        if bytes > super::processor::MAX_CHECKPOINT_STATE_BYTES {
            return Err(EngineError::new(
                "RESOURCE_LIMIT",
                "audition effect state exceeds 16 MiB",
            ));
        }
        Ok((Self::from_config(config), bytes))
    }

    fn from_config(config: Config) -> Self {
        let predelay = std::array::from_fn(|_| {
            (config.predelay_frames > 0).then(|| DelayLine::new(config.predelay_frames))
        });
        let combs = std::array::from_fn(|channel| {
            (0..4)
                .map(|index| Comb {
                    line: DelayLine::new(config.comb_frames[channel][index]),
                    feedback: config.comb_feedback[channel][index],
                    damped: 0.0,
                })
                .collect()
        });
        let diffusers = std::array::from_fn(|channel| {
            (0..2)
                .map(|index| AllPass {
                    line: DelayLine::new(config.allpass_frames[channel][index]),
                })
                .collect()
        });
        Self {
            config,
            predelay,
            combs,
            diffusers,
        }
    }
}

impl EffectProcessor for ReverbEffectProcessor {
    fn bind_seed(&mut self, seed: i64) -> Result<()> {
        self.config.mix.bind_seed(seed)?;
        if let Some(motion) = &mut self.config.motion {
            motion.size.bind_seed(seed)?;
            motion.decay.bind_seed(seed)?;
        }
        Ok(())
    }

    fn initialize(&mut self, _absolute_frame: usize) -> Result<()> {
        self.config.mix.initialize()?;
        if let Some(motion) = &mut self.config.motion {
            motion.reset()?;
        }

        let clear = |line: &mut DelayLine| {
            line.values.fill(0.0);
            line.index = 0;
        };
        for line in self.predelay.iter_mut().flatten() {
            clear(line);
        }
        for channel in &mut self.combs {
            for comb in channel {
                clear(&mut comb.line);
                comb.damped = 0.0;
            }
        }
        for channel in &mut self.diffusers {
            for diffuser in channel {
                clear(&mut diffuser.line);
            }
        }
        Ok(())
    }
    fn kind(&self) -> &'static str {
        "reverb-effect"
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
                "reverb requires aligned stereo audio",
            ));
        }
        if start > end || end > audio.frames() {
            return Err(EngineError::new(
                "INVALID_IR",
                "reverb range is outside the audio extent",
            ));
        }
        #[cfg(test)]
        EXECUTED_FRAMES.set(EXECUTED_FRAMES.get() + end - start);
        if self.config.mix.static_value() == Some(0.0) {
            return Ok(());
        }
        let damping_alpha = 1.0 - self.config.damping * 0.98;
        for frame in start..end {
            let project_frame = physical_origin
                .saturating_add(frame)
                .saturating_sub(upstream_latency);
            let mix = self.config.mix.at(audio.sample_rate, project_frame)? as f32;
            let moving = self
                .config
                .motion
                .as_mut()
                .map(|m| m.at(project_frame))
                .transpose()?;
            for channel in 0..2 {
                let dry = audio.data[channel][frame];
                let wet_input = if let Some(line) = self.predelay[channel].as_mut() {
                    let delayed = line.read();
                    line.write_advance(dry);
                    delayed
                } else {
                    dry
                };
                let mut wet = self.combs[channel]
                    .iter_mut()
                    .enumerate()
                    .map(|(index, comb)| {
                        if let Some((size, decay)) = moving {
                            let distance = tap(self.config.comb_endpoints[channel][index], size);
                            let delayed = comb.line.read_fractional(distance);
                            let feedback = 10.0_f64
                                .powf(-3.0 * distance / audio.sample_rate as f64 / decay)
                                as f32;
                            comb.damped += (delayed - comb.damped) * damping_alpha;
                            comb.line.write_advance(wet_input + comb.damped * feedback);
                            delayed
                        } else {
                            comb.process(wet_input, damping_alpha)
                        }
                    })
                    .sum::<f32>()
                    * 0.25;
                for (index, diffuser) in self.diffusers[channel].iter_mut().enumerate() {
                    if let Some((size, _)) = moving {
                        let delayed = diffuser.line.read_fractional(tap(
                            self.config.allpass_endpoints[channel][index],
                            size,
                        ));
                        diffuser
                            .line
                            .write_advance(wet + delayed * ALLPASS_FEEDBACK);
                        wet = delayed - wet;
                    } else {
                        wet = diffuser.process(wet);
                    }
                }
                audio.data[channel][frame] = if mix == 1.0 {
                    wet
                } else {
                    dry * (1.0 - mix) + wet * mix
                };
            }
        }
        Ok(())
    }

    fn checkpoint(&self) -> Value {
        let mut value = json!({
            "kind": "reverb-effect",
            "version": if self.config.motion.is_some() { "2" } else { "1" },
            "predelay": self.predelay.iter().enumerate().map(|(channel_index, line)| PredelayCheckpoint {
                channel_index,
                line: line.as_ref().map(DelayLine::checkpoint),
            }).collect::<Vec<_>>(),
            "combs": self.combs.iter().enumerate().map(|(channel_index, stages)| CombChannelCheckpoint {
                channel_index,
                stages: stages.iter().enumerate().map(|(stage_index, comb)| CombCheckpoint {
                    stage_index,
                    line: comb.line.checkpoint(),
                    damped_bits: comb.damped.to_bits(),
                }).collect(),
            }).collect::<Vec<_>>(),
            "diffusers": self.diffusers.iter().enumerate().map(|(channel_index, stages)| DiffuserChannelCheckpoint {
                channel_index,
                stages: stages.iter().enumerate().map(|(stage_index, diffuser)| DiffuserCheckpoint {
                    stage_index,
                    line: diffuser.line.checkpoint(),
                }).collect(),
            }).collect::<Vec<_>>(),
        });
        if let Some(motion) = &self.config.motion {
            value["motion"] =
                serde_json::to_value(motion.snapshot()).expect("finite room snapshot");
        }
        if self.config.motion.is_none() {
            return super::prepared_control::checkpoint(value, [self.config.mix.control()]);
        }
        super::prepared_control::checkpoint(
            value,
            [
                self.config.mix.control(),
                self.config.motion.as_ref().and_then(|m| m.size.control()),
                self.config.motion.as_ref().and_then(|m| m.decay.control()),
            ],
        )
    }

    fn restore_checkpoint(&mut self, value: &Value) -> Result<()> {
        let value = if let Some(m) = &mut self.config.motion {
            super::prepared_control::restore(
                value,
                [
                    self.config.mix.control_mut(),
                    m.size.control_mut(),
                    m.decay.control_mut(),
                ],
            )?
        } else {
            super::prepared_control::restore(value, [self.config.mix.control_mut()])?
        };
        let value = &value;
        let state: CheckpointState = serde_json::from_value(value.clone()).map_err(|_| {
            EngineError::new("INVALID_CHECKPOINT", "reverb checkpoint state is malformed")
        })?;
        if state.kind != "reverb-effect"
            || state.version
                != if self.config.motion.is_some() {
                    "2"
                } else {
                    "1"
                }
        {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "reverb checkpoint kind or version is incompatible",
            ));
        }
        match (&self.config.motion, &state.motion) {
            (Some(m), Some(saved)) => m.validate_snapshot(saved)?,
            (None, None) => {}
            _ => {
                return Err(EngineError::new(
                    "INVALID_CHECKPOINT",
                    "room motion topology differs",
                ));
            }
        }
        if state.predelay.len() != 2
            || state.combs.len() != 2
            || state.diffusers.len() != 2
            || state
                .predelay
                .iter()
                .enumerate()
                .any(|(index, channel)| channel.channel_index != index)
            || state
                .combs
                .iter()
                .enumerate()
                .any(|(index, channel)| channel.channel_index != index || channel.stages.len() != 4)
            || state
                .diffusers
                .iter()
                .enumerate()
                .any(|(index, channel)| channel.channel_index != index || channel.stages.len() != 2)
        {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "reverb checkpoint channel or stage topology is incompatible",
            ));
        }

        let mut predelay: [Option<DelayLine>; 2] = std::array::from_fn(|_| None);
        for channel in state.predelay {
            predelay[channel.channel_index] = match channel.line {
                Some(line) if self.config.predelay_frames > 0 => {
                    Some(DelayLine::restore(line, self.config.predelay_frames)?)
                }
                None if self.config.predelay_frames == 0 => None,
                _ => {
                    return Err(EngineError::new(
                        "INVALID_CHECKPOINT",
                        "reverb checkpoint predelay topology is incompatible",
                    ));
                }
            };
        }

        let mut combs: [Vec<Comb>; 2] = std::array::from_fn(|_| Vec::with_capacity(4));
        for channel in state.combs {
            for (stage_index, stage) in channel.stages.into_iter().enumerate() {
                if stage.stage_index != stage_index {
                    return Err(EngineError::new(
                        "INVALID_CHECKPOINT",
                        "reverb checkpoint comb order is incompatible",
                    ));
                }
                let damped = f32::from_bits(stage.damped_bits);
                if !damped.is_finite() {
                    return Err(EngineError::new(
                        "INVALID_CHECKPOINT",
                        "reverb checkpoint damping state must be finite",
                    ));
                }
                combs[channel.channel_index].push(Comb {
                    line: DelayLine::restore(
                        stage.line,
                        self.config.comb_frames[channel.channel_index][stage_index],
                    )?,
                    feedback: self.config.comb_feedback[channel.channel_index][stage_index],
                    damped,
                });
            }
        }

        let mut diffusers: [Vec<AllPass>; 2] = std::array::from_fn(|_| Vec::with_capacity(2));
        for channel in state.diffusers {
            for (stage_index, stage) in channel.stages.into_iter().enumerate() {
                if stage.stage_index != stage_index {
                    return Err(EngineError::new(
                        "INVALID_CHECKPOINT",
                        "reverb checkpoint diffuser order is incompatible",
                    ));
                }
                diffusers[channel.channel_index].push(AllPass {
                    line: DelayLine::restore(
                        stage.line,
                        self.config.allpass_frames[channel.channel_index][stage_index],
                    )?,
                });
            }
        }
        if let (Some(motion), Some(saved)) = (&mut self.config.motion, state.motion) {
            motion.restore(saved)?;
        }
        self.predelay = predelay;
        self.combs = combs;
        self.diffusers = diffusers;
        Ok(())
    }

    fn tail_frames(&self) -> usize {
        self.config.tail_frames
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
    if audio.channels != 2 || audio.data.len() != 2 || audio.data[0].len() != audio.data[1].len() {
        return Err(EngineError::new(
            "INVALID_IR",
            "reverb requires aligned stereo audio",
        ));
    }
    if config(effect, audio.sample_rate)?.mix.static_value() == Some(0.0) {
        return Ok(());
    }
    let mut processor = ReverbEffectProcessor::new(effect, audio.sample_rate)?;
    processor.bind_seed(seed)?;
    processor.process_range_at(audio, 0, audio.frames(), physical_origin, upstream_latency)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ir::types::ReverbEffectIr;
    use serde_json::json;

    fn effect(
        size: f64,
        decay_ms: f64,
        damping: f64,
        predelay_ms: f64,
        mix: f64,
        max_tail: Value,
    ) -> EffectIr {
        EffectIr::Reverb(Box::new(ReverbEffectIr {
            id: "room".into(),
            size: json!({ "unit": "norm", "value": size }),
            decay: json!({ "unit": "ms", "value": decay_ms }),
            damping: json!({ "unit": "norm", "value": damping }),
            predelay: json!({ "unit": "ms", "value": predelay_ms }),
            mix: json!({ "unit": "norm", "value": mix }),
            max_tail,
            structural_hash: "unused".into(),
        }))
    }

    fn impulse(frames: usize, sample_rate: u32) -> DecodedAudio {
        let mut audio = DecodedAudio {
            channels: 2,
            sample_rate,
            data: vec![vec![0.0; frames], vec![0.0; frames]],
        };
        audio.data[0][0] = 1.0;
        audio.data[1][0] = 1.0;
        audio
    }

    #[test]
    fn moving_wet_mix_preserves_history_clock_and_restored_partitions() {
        let _counter = EXECUTED_FRAMES_TEST_LOCK.lock().unwrap();
        for rate in [44_100_u32, 48_000, 96_000] {
            let latency = 800;
            let frames = rate as usize / 4 + latency;
            let static_effect = effect(0.25, 180.0, 0.3, 2.0, 1.0, Value::Null);
            let mut moving = static_effect.clone();
            let EffectIr::Reverb(ref mut spec) = moving else {
                unreachable!()
            };
            spec.mix = json!({"kind":"control-v1", "control": crate::ir::control::control_json(
                "curve", "norm", "project", json!({
                    "points": [
                        {"at":{"unit":"ms","value":0}, "value":{"unit":"norm","value":0.0}},
                        {"at":{"unit":"ms","value":83}, "value":{"unit":"norm","value":0.75}},
                        {"at":{"unit":"ms","value":170}, "value":{"unit":"norm","value":0.25}}
                    ], "interpolation":"step"
                }), vec![])
            });
            assert_eq!(
                tail_frames(&moving, rate).unwrap(),
                tail_frames(&static_effect, rate).unwrap()
            );
            assert!(tail_frames(&moving, rate).unwrap() > 0);
            let mut source = DecodedAudio {
                channels: 2,
                sample_rate: rate,
                data: vec![vec![0.0; frames]; 2],
            };
            for frame in latency..frames {
                source.data[0][frame] = ((frame - latency) as f32 * 0.057).sin() * 0.2;
                source.data[1][frame] = ((frame - latency) as f32 * 0.023).cos() * 0.15;
            }
            let mut wet = source.clone();
            process_at(0, &mut wet, &static_effect, 0, latency).unwrap();
            let mut complete = source.clone();
            ReverbEffectProcessor::new(&moving, rate)
                .unwrap()
                .process_range_at(&mut complete, 0, frames, 0, latency)
                .unwrap();
            for frame in 0..frames {
                let logical = frame.saturating_sub(latency);
                let mix: f32 = if logical * 1000 >= rate as usize * 170 {
                    0.25
                } else if logical * 1000 >= rate as usize * 83 {
                    0.75
                } else {
                    0.0
                };
                for channel in 0..2 {
                    let expected =
                        source.data[channel][frame] * (1.0 - mix) + wet.data[channel][frame] * mix;
                    assert_eq!(
                        complete.data[channel][frame].to_bits(),
                        expected.to_bits(),
                        "rate={rate} frame={frame}"
                    );
                }
            }
            let mut partitioned = ReverbEffectProcessor::new(&moving, rate).unwrap();
            let mut offset = 0;
            let mut chunk_index = 0;
            while offset < frames {
                let size = [1, 397, 512, 83, 2039][chunk_index % 5].min(frames - offset);
                let mut chunk = DecodedAudio {
                    channels: 2,
                    sample_rate: rate,
                    data: source
                        .data
                        .iter()
                        .map(|channel| channel[offset..offset + size].to_vec())
                        .collect(),
                };
                partitioned
                    .process_range_at(&mut chunk, 0, size, offset, latency)
                    .unwrap();
                for channel in 0..2 {
                    assert_eq!(
                        chunk.data[channel],
                        complete.data[channel][offset..offset + size]
                    );
                }
                let checkpoint = partitioned.checkpoint();
                let mut restored = ReverbEffectProcessor::new(&moving, rate).unwrap();
                restored.restore_checkpoint(&checkpoint).unwrap();
                partitioned = restored;
                offset += size;
                chunk_index += 1;
            }
        }
    }
    #[test]
    fn topology_lengths_feedback_and_tail_are_pinned() {
        let room = effect(0.0, 1_000.0, 0.25, 10.0, 1.0, Value::Null);
        let baseline = config(&room, 44_100).unwrap();
        assert_eq!(baseline.predelay_frames, 441);
        assert_eq!(baseline.comb_frames[0], [563, 599, 641, 683]);
        assert_eq!(baseline.comb_frames[1], [577, 607, 653, 691]);
        assert_eq!(baseline.allpass_frames[0], [281, 223]);
        assert_eq!(baseline.allpass_frames[1], [293, 239]);
        assert!(baseline.comb_feedback[0][0] > 0.9 && baseline.comb_feedback[0][0] < 1.0);
        assert_eq!(baseline.tail_frames, 99_281);

        let longer = config(&effect(0.0, 2_000.0, 0.25, 10.0, 1.0, Value::Null), 44_100).unwrap();
        assert!(longer.comb_feedback[0][0] > baseline.comb_feedback[0][0]);
        assert!(longer.tail_frames > baseline.tail_frames);

        for sample_rate in [44_100, 48_000, 96_000] {
            for size in [0.0, 0.5, 1.0] {
                let topology = config(
                    &effect(size, 1_000.0, 0.0, 0.0, 1.0, Value::Null),
                    sample_rate,
                )
                .unwrap();
                for channel in 0..2 {
                    assert!(
                        topology.comb_frames[channel]
                            .iter()
                            .all(|frames| is_prime(*frames))
                    );
                    assert!(
                        topology.allpass_frames[channel]
                            .iter()
                            .all(|frames| is_prime(*frames))
                    );
                    let mut unique = topology.comb_frames[channel].to_vec();
                    unique.sort_unstable();
                    unique.dedup();
                    assert_eq!(unique.len(), 4);
                }
            }
        }
    }

    #[test]
    fn predelay_diffusion_stereo_and_mix_endpoints_are_audible() {
        let wet = effect(
            0.0,
            300.0,
            0.0,
            2.0,
            1.0,
            json!({ "unit": "ms", "value": 100 }),
        );
        let config = config(&wet, 44_100).unwrap();
        let mut audio = impulse(2_000, 44_100);
        process(&mut audio, &wet).unwrap();
        let first_left = audio.data[0]
            .iter()
            .position(|sample| *sample != 0.0)
            .unwrap();
        let first_right = audio.data[1]
            .iter()
            .position(|sample| *sample != 0.0)
            .unwrap();
        assert_eq!(
            first_left,
            config.predelay_frames + config.comb_frames[0][0]
        );
        assert_eq!(
            first_right,
            config.predelay_frames + config.comb_frames[1][0]
        );
        assert_ne!(audio.data[0], audio.data[1]);

        let dry = effect(1.0, 300.0, 1.0, 50.0, 0.0, Value::Null);
        let expected = impulse(2_000, 44_100);
        let mut bypassed = impulse(2_000, 44_100);
        process(&mut bypassed, &dry).unwrap();
        assert_eq!(bypassed.data, expected.data);
        assert_eq!(tail_frames(&dry, 44_100).unwrap(), 0);
    }

    #[test]
    fn damping_changes_decay_and_processing_is_finite_and_deterministic() {
        let open = effect(
            0.5,
            500.0,
            0.0,
            0.0,
            1.0,
            json!({ "unit": "ms", "value": 500 }),
        );
        let damped = effect(
            0.5,
            500.0,
            1.0,
            0.0,
            1.0,
            json!({ "unit": "ms", "value": 500 }),
        );
        let mut open_audio = impulse(12_000, 44_100);
        let mut open_again = impulse(12_000, 44_100);
        let mut damped_audio = impulse(12_000, 44_100);
        process(&mut open_audio, &open).unwrap();
        process(&mut open_again, &open).unwrap();
        process(&mut damped_audio, &damped).unwrap();
        assert_eq!(open_audio.data, open_again.data);
        assert!(
            open_audio
                .data
                .iter()
                .flatten()
                .all(|sample| sample.is_finite())
        );
        let late_open: f32 = open_audio
            .data
            .iter()
            .map(|channel| {
                channel[6_000..]
                    .iter()
                    .map(|sample| sample.abs())
                    .sum::<f32>()
            })
            .sum();
        let late_damped: f32 = damped_audio
            .data
            .iter()
            .map(|channel| {
                channel[6_000..]
                    .iter()
                    .map(|sample| sample.abs())
                    .sum::<f32>()
            })
            .sum();
        assert!(late_damped < late_open);
        assert_eq!(tail_frames(&open, 44_100).unwrap(), 22_050);
    }

    #[test]
    fn checkpoint_restores_complete_topology_and_rejects_invalid_state() {
        let _counter = EXECUTED_FRAMES_TEST_LOCK.lock().unwrap();
        let room = effect(
            0.65,
            700.0,
            0.35,
            7.5,
            0.55,
            json!({ "unit": "ms", "value": 900 }),
        );
        let mut uninterrupted = impulse(20_000, 8_000);
        uninterrupted.data[0][311] = -0.375;
        uninterrupted.data[1][719] = 0.25;
        let source = uninterrupted.clone();
        let split = 7_337;
        let mut original = ReverbEffectProcessor::new(&room, 8_000).unwrap();
        original
            .process_range(&mut uninterrupted, 0, split)
            .unwrap();
        let state = original.checkpoint();
        original
            .process_range(&mut uninterrupted, split, 20_000)
            .unwrap();

        let mut restored_audio = source;
        let mut restored = ReverbEffectProcessor::new(&room, 8_000).unwrap();
        restored.restore_checkpoint(&state).unwrap();
        restored
            .process_range(&mut restored_audio, split, 20_000)
            .unwrap();
        assert_eq!(
            &restored_audio.data[0][split..],
            &uninterrupted.data[0][split..]
        );
        assert_eq!(
            &restored_audio.data[1][split..],
            &uninterrupted.data[1][split..]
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
                value["predelay"][1]["channelIndex"] = json!(0);
                value
            },
            {
                let mut value = state.clone();
                value["predelay"][0]["line"] = Value::Null;
                value
            },
            {
                let mut value = state.clone();
                value["combs"][0]["stages"].as_array_mut().unwrap().pop();
                value
            },
            {
                let mut value = state.clone();
                value["combs"][0]["stages"][1]["stageIndex"] = json!(0);
                value
            },
            {
                let mut value = state.clone();
                value["combs"][0]["stages"][0]["line"]["frames"] = json!(1);
                value
            },
            {
                let mut value = state.clone();
                value["diffusers"][1]["stages"][1]["line"]["index"] = json!(usize::MAX);
                value
            },
            {
                let mut value = state.clone();
                value["combs"][0]["stages"][0]["dampedBits"] = json!(f32::NAN.to_bits());
                value
            },
            {
                let mut value = state.clone();
                value["diffusers"][0]["stages"][0]["line"]["sampleBits"][0] =
                    json!(f32::INFINITY.to_bits());
                value
            },
            {
                let mut value = state.clone();
                value["combs"][0]["extra"] = json!(0);
                value
            },
        ] {
            assert_eq!(
                ReverbEffectProcessor::new(&room, 8_000)
                    .unwrap()
                    .restore_checkpoint(&invalid)
                    .unwrap_err()
                    .code,
                "INVALID_CHECKPOINT"
            );
        }
    }

    #[test]
    fn moving_room_admits_live_buffers_even_when_their_checkpoint_is_too_large() {
        let mut room = effect(0.2, 700.0, 0.5, 10_000.0, 0.5, Value::Null);
        let EffectIr::Reverb(spec) = &mut room else {
            unreachable!()
        };
        spec.size = json!({"kind":"control-v1", "control": crate::ir::control::control_json(
            "curve", "norm", "project", json!({
                "points": [
                    {"at":{"unit":"ms","value":0}, "value":{"unit":"norm","value":0.2}},
                    {"at":{"unit":"ms","value":100}, "value":{"unit":"norm","value":0.8}}
                ], "interpolation":"step"
            }), vec![])
        });
        let controls =
            super::super::prepared_control::parameters_bytes(&serde_json::to_value(&room).unwrap())
                .unwrap();
        let audition =
            |storage| ReverbEffectProcessor::for_audition(&room, 96_000, storage, controls);
        assert!(
            matches!(audition(HistoryStorage::Checkpoint), Err(error) if error.code == "RESOURCE_LIMIT")
        );
        let (processor, bytes) = audition(HistoryStorage::Live).unwrap();
        assert!(processor.config.motion.is_some());
        let samples: usize = processor
            .predelay
            .iter()
            .flatten()
            .chain(processor.combs.iter().flatten().map(|comb| &comb.line))
            .chain(
                processor
                    .diffusers
                    .iter()
                    .flatten()
                    .map(|stage| &stage.line),
            )
            .map(|line| line.values.len())
            .sum();
        assert_eq!(samples, history_sample_count(&processor.config).unwrap());
        assert!(bytes >= samples * size_of::<f32>() + controls);
        assert!(bytes < MAX_CHECKPOINT_STATE_BYTES);
    }

    #[test]
    fn checkpoint_admission_conservatively_bounds_large_predelay_state() {
        let at = |predelay_ms| effect(1.0, 700.0, 0.5, predelay_ms, 0.5, Value::Null);
        let eligible = |predelay_ms| {
            checkpoint_state_bytes_bound(&at(predelay_ms), 96_000).unwrap()
                <= MAX_CHECKPOINT_STATE_BYTES
        };
        assert!(eligible(0.0));
        let mut low = 0_u32;
        let mut high = 60_000_u32;
        while low < high {
            let middle = low + (high - low).div_ceil(2);
            if eligible(f64::from(middle)) {
                low = middle;
            } else {
                high = middle - 1;
            }
        }
        assert!(eligible(f64::from(low)));
        assert!(!eligible(f64::from(low + 1)));
        assert!((7_000..8_000).contains(&low));
    }
}
