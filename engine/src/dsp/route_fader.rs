//! Shared route fader/balance arithmetic. Controls use project sample time;
//! constant projects keep the established float32 coefficient operations.

use crate::audio::buffer::DecodedAudio;
use crate::error::{EngineError, Result};
use crate::ir::route_control::{RouteParameter, RouteUnit, RouteValue};

pub(crate) fn coefficients(gain_db: f64, pan: f64) -> Result<(f32, f32, f32)> {
    RouteUnit::Gain.validate(gain_db)?;
    RouteUnit::Pan.validate(pan)?;
    let gain = 10.0_f32.powf(gain_db as f32 / 20.0);
    let position = pan as f32;
    let (left, right) = if position < 0.0 {
        (1.0, (position.abs() * std::f32::consts::FRAC_PI_2).cos())
    } else {
        ((position * std::f32::consts::FRAC_PI_2).cos(), 1.0)
    };
    Ok((gain, left, right))
}

#[derive(Clone)]
pub(crate) struct RouteFader {
    gain: RouteParameter,
    pan: RouteParameter,
    constant: Option<(f32, f32, f32)>,
    transition: Option<FaderTransition>,
    identity: [u8; 32],
}

#[derive(Clone, Copy)]
pub(crate) struct FaderTransition {
    start: usize,
    end: usize,
    from: (f32, f32, f32),
}

impl RouteFader {
    pub(crate) fn state_bytes_bound(&self) -> Result<usize> {
        [self.gain.control(), self.pan.control()]
            .into_iter()
            .flatten()
            .try_fold(0usize, |sum, p| {
                sum.checked_add(p.bytes()?)
                    .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "fader controls too large"))
            })
    }

    pub(crate) fn new_seeded(seed: i64, gain: &RouteValue, pan: &RouteValue) -> Result<Self> {
        let mut result = Self::new(gain, pan)?;
        result.bind_seed(seed)?;
        Ok(result)
    }

    pub(crate) fn bind_seed(&mut self, seed: i64) -> Result<()> {
        self.gain.bind_seed(seed)?;
        self.pan.bind_seed(seed)?;
        Ok(())
    }
    pub(crate) fn stochastic_checkpoint(&self) -> Option<serde_json::Value> {
        let value = super::prepared_control::checkpoint(
            serde_json::json!({}),
            [self.gain.control(), self.pan.control()],
        );
        (!value.as_object().expect("object").is_empty()).then_some(value)
    }
    pub(crate) fn restore_stochastic(&mut self, value: Option<&serde_json::Value>) -> Result<()> {
        let empty = serde_json::json!({});
        let value = value.unwrap_or(&empty);
        let value = super::prepared_control::restore(
            value,
            [self.gain.control_mut(), self.pan.control_mut()],
        )?;
        if value != serde_json::json!({}) {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "unknown fader state",
            ));
        }
        Ok(())
    }

    pub(crate) fn new(gain: &RouteValue, pan: &RouteValue) -> Result<Self> {
        use sha2::Digest;
        let identity = sha2::Sha256::digest(serde_json::to_vec(&(
            gain.state_identity(),
            pan.state_identity(),
        ))?)
        .into();
        let gain = gain.prepare(RouteUnit::Gain)?;
        let pan = pan.prepare(RouteUnit::Pan)?;
        let constant = gain
            .static_value()
            .zip(pan.static_value())
            .map(|(gain, pan)| coefficients(gain, pan))
            .transpose()?;
        Ok(Self {
            gain,
            pan,
            constant,
            transition: None,
            identity,
        })
    }

    pub(crate) fn at(&self, sample_rate: u32, project_frame: usize) -> Result<(f32, f32, f32)> {
        let target = match self.constant {
            Some(value) => Ok(value),
            None => coefficients(
                self.gain.at(sample_rate, project_frame)?,
                self.pan.at(sample_rate, project_frame)?,
            ),
        }?;
        if let Some(transition) = self.transition.filter(|ramp| project_frame < ramp.end) {
            let amount = project_frame.saturating_sub(transition.start) as f32
                / (transition.end - transition.start) as f32;
            let mix = |from, to| from + (to - from) * amount;
            return Ok((
                mix(transition.from.0, target.0),
                mix(transition.from.1, target.1),
                mix(transition.from.2, target.2),
            ));
        }
        Ok(target)
    }

    /// Validate before any live owner changes. Captures an interrupted ramp at
    /// its current coefficient, including project-time controls.
    pub(crate) fn prepare_transition(
        &self,
        candidate: &Self,
        rate: u32,
        frame: usize,
    ) -> Result<Option<FaderTransition>> {
        if self.identity == candidate.identity {
            return Ok(self.transition);
        }
        let end = frame
            .checked_add((rate as usize * 3).div_ceil(1000).max(1))
            .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "fader transition overflows"))?;
        Ok(Some(FaderTransition {
            start: frame,
            end,
            from: self.at(rate, frame)?,
        }))
    }

    pub(crate) fn clear_transition(&mut self) {
        self.transition = None;
    }

    pub(crate) fn set_transition(&mut self, transition: Option<FaderTransition>) {
        self.transition = transition;
    }

    #[cfg(test)]
    /// Project controls use absolute time. Workers own independent recurrence
    /// caches and evaluate identical streams before the ordered chain consumes them.
    pub(crate) fn process_prepared(
        &self,
        audio: &mut DecodedAudio,
        absolute_origin: usize,
        latency: usize,
        cancelled: &(impl Fn() -> bool + Sync),
    ) -> Result<()> {
        static THREADS: std::sync::OnceLock<usize> = std::sync::OnceLock::new();
        let available = *THREADS.get_or_init(|| {
            std::thread::available_parallelism()
                .map_or(1, usize::from)
                .min(16)
        });
        self.process_prepared_with_workers(audio, absolute_origin, latency, cancelled, available)
    }

    #[cfg(test)]
    fn process_prepared_with_workers(
        &self,
        audio: &mut DecodedAudio,
        absolute_origin: usize,
        latency: usize,
        cancelled: &(impl Fn() -> bool + Sync),
        available: usize,
    ) -> Result<()> {
        let frames = audio.frames();
        // Reuse the normal complete geometry/overflow validation before any
        // mutable slices are distributed. An empty range changes no samples.
        self.process_range(audio, frames, frames, absolute_origin, latency)?;
        let workers = if self.constant.is_some() {
            1
        } else {
            available.min(frames / 8192).max(1)
        };
        if workers == 1 {
            for offset in (0..frames).step_by(512) {
                if cancelled() {
                    return Err(EngineError::new("CANCELLED", "fader replay was cancelled"));
                }
                self.process_range(
                    audio,
                    offset,
                    (offset + 512).min(frames),
                    absolute_origin,
                    latency,
                )?;
            }
            return Ok(());
        }
        let rate = audio.sample_rate;
        let chunk = frames.div_ceil(workers);
        let run =
            |owner: &Self, left: &mut [f32], right: &mut [f32], origin: usize| -> Result<()> {
                for offset in (0..left.len()).step_by(512) {
                    if cancelled() {
                        return Err(EngineError::new("CANCELLED", "fader replay was cancelled"));
                    }
                    for index in offset..(offset + 512).min(left.len()) {
                        let frame = (origin + index).saturating_sub(latency);
                        let (gain, l, r) = owner.at(rate, frame)?;
                        left[index] *= gain * l;
                        right[index] *= gain * r;
                    }
                }
                Ok(())
            };
        let (left, right) = audio.data.split_at_mut(1);
        std::thread::scope(|scope| {
            let mut chunks = left[0]
                .chunks_mut(chunk)
                .zip(right[0].chunks_mut(chunk))
                .enumerate();
            let (_, (first_left, first_right)) = chunks.next().expect("nonempty parallel fader");
            let mut handles = Vec::with_capacity(workers - 1);
            for (index, (left, right)) in chunks {
                let run = &run;
                let owner = self.clone();
                handles.push(
                    std::thread::Builder::new()
                        .name("audio-fader".into())
                        .spawn_scoped(scope, move || {
                            run(&owner, left, right, absolute_origin + index * chunk)
                        })
                        .map_err(|_| {
                            EngineError::new("RESOURCE_LIMIT", "cannot start fader worker")
                        })?,
                );
            }
            let mut result = run(self, first_left, first_right, absolute_origin);
            // Join all workers and retain the first error in frame order.
            for handle in handles {
                let next = handle.join().unwrap_or_else(|_| {
                    Err(EngineError::new("INTERNAL_ERROR", "fader worker failed"))
                });
                if result.is_ok() {
                    result = next;
                }
            }
            result
        })
    }

    /// `absolute_origin` is the physical frame represented by audio index 0.
    /// Latency belongs to this fader's input, excluding any later master stage.
    pub(crate) fn process_range(
        &self,
        audio: &mut DecodedAudio,
        start: usize,
        end: usize,
        absolute_origin: usize,
        latency: usize,
    ) -> Result<()> {
        if audio.sample_rate == 0
            || audio.channels != 2
            || audio.data.len() != 2
            || audio.data[0].len() != audio.data[1].len()
            || start > end
            || end > audio.frames()
            || absolute_origin.checked_add(end).is_none()
        {
            return Err(EngineError::new(
                "INVALID_IR",
                "route fader range is invalid",
            ));
        }
        if let Some((gain, left, right)) = self.constant.filter(|_| {
            self.transition.is_none_or(|ramp| {
                absolute_origin
                    .saturating_add(start)
                    .saturating_sub(latency)
                    >= ramp.end
            })
        }) {
            for sample in &mut audio.data[0][start..end] {
                *sample *= gain * left;
            }
            for sample in &mut audio.data[1][start..end] {
                *sample *= gain * right;
            }
            return Ok(());
        }
        for frame in start..end {
            let project_frame = (absolute_origin + frame).saturating_sub(latency);
            let (gain, left, right) = self.at(audio.sample_rate, project_frame)?;
            audio.data[0][frame] *= gain * left;
            audio.data[1][frame] *= gain * right;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn interactive_fader_edits_preserve_and_interrupt_transitions_at_every_rate() {
        for rate in [44_100, 48_000, 96_000] {
            let make = |gain, pan| {
                RouteFader::new(&RouteValue::Static(gain), &RouteValue::Static(pan)).unwrap()
            };
            let first = make(0.0, 0.0);
            let mut second = make(-6.0, 0.4);
            let start = rate as usize;
            let length = (rate as usize * 3).div_ceil(1000);
            second.set_transition(first.prepare_transition(&second, rate, start).unwrap());
            assert_eq!(
                second.at(rate, start).unwrap(),
                first.at(rate, start).unwrap()
            );
            assert_eq!(
                second.at(rate, start + length).unwrap(),
                coefficients(-6.0, 0.4).unwrap()
            );
            let middle = start + length / 2;
            let mut unchanged = make(-6.0, 0.4);
            unchanged.set_transition(second.prepare_transition(&unchanged, rate, middle).unwrap());
            for frame in middle..start + length + 1 {
                assert_eq!(
                    unchanged.at(rate, frame).unwrap(),
                    second.at(rate, frame).unwrap()
                );
            }
            let mut third = make(-3.0, -0.2);
            third.set_transition(second.prepare_transition(&third, rate, middle).unwrap());
            assert_eq!(
                third.at(rate, middle).unwrap(),
                second.at(rate, middle).unwrap()
            );
            third.clear_transition();
            assert_eq!(
                third.at(rate, middle).unwrap(),
                coefficients(-3.0, -0.2).unwrap()
            );
        }
    }

    #[test]
    fn prepared_fader_matches_serial_bits_at_every_rate_and_cancels() {
        let frames = 32_771;
        for rate in [44_100, 48_000, 96_000] {
            for interpolation in ["linear", "step"] {
                let control = |unit, values: [f64; 3]| {
                    RouteValue::Dynamic(json!({"kind":"control-v1", "control":
                        crate::ir::control::control_json("curve", unit, "project", json!({
                            "interpolation":interpolation, "points":[
                                {"at":{"unit":"ms","value":0},"value":{"unit":unit,"value":values[0]}},
                                {"at":{"unit":"ms","value":83},"value":{"unit":unit,"value":values[1]}},
                                {"at":{"unit":"ms","value":501},"value":{"unit":unit,"value":values[2]}}
                            ]
                        }), vec![])
                    }))
                };
                let fader = RouteFader::new(
                    &control("db-gain", [-12.0, -3.0, -9.0]),
                    &control("bipolar", [-0.7, 0.7, -0.0]),
                )
                .unwrap();
                let source = DecodedAudio {
                    channels: 2,
                    sample_rate: rate,
                    data: (0..2)
                        .map(|channel| {
                            (0..frames)
                                .map(|frame| {
                                    if frame % 13 == 0 {
                                        -0.0
                                    } else {
                                        (frame as f32 * 0.017 + channel as f32 * 0.37).sin() * 0.7
                                    }
                                })
                                .collect()
                        })
                        .collect(),
                };
                for origin in [0, 40_003] {
                    let mut expected = source.clone();
                    fader
                        .process_range(&mut expected, 0, frames, origin, 1852)
                        .unwrap();
                    let mut actual = source.clone();
                    fader
                        .process_prepared_with_workers(&mut actual, origin, 1852, &|| false, 3)
                        .unwrap();
                    for channel in 0..2 {
                        assert!(
                            actual.data[channel]
                                .iter()
                                .zip(&expected.data[channel])
                                .all(|(a, b)| a.to_bits() == b.to_bits()),
                            "rate={rate}, interpolation={interpolation}, origin={origin}, channel={channel}"
                        );
                    }
                }
                let mut cancelled = source.clone();
                assert_eq!(
                    fader
                        .process_prepared_with_workers(&mut cancelled, 0, 1852, &|| true, 3)
                        .unwrap_err()
                        .code,
                    "CANCELLED"
                );
                assert_eq!(cancelled.data, source.data);
                cancelled.data.pop();
                assert_eq!(
                    fader
                        .process_prepared_with_workers(&mut cancelled, 0, 1852, &|| false, 3)
                        .unwrap_err()
                        .code,
                    "INVALID_IR"
                );
            }
        }
    }
}
