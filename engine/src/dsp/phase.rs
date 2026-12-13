//! Incremental phase integration at canonical sample boundaries. Config, scope
//! and rate dependency ownership belong to the prepared control plan.
use crate::error::{EngineError, Result};
use serde::{Deserialize, Serialize};

const HISTORY: usize = 129; // Maximum admitted control depth plus the current sample.
pub(crate) const MAX_REPLAY_FRAMES: u64 = 345_600_000; // one hour at 96 kHz
#[derive(Clone, Copy)]
pub(crate) struct Phase {
    origin: u64,
    cursor: u64,
    value: f64,
    history: [u64; HISTORY],
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Checkpoint {
    origin: u64,
    cursor: u64,
    phase_bits: u64,
    history: Vec<u64>,
}
impl Phase {
    pub(crate) fn new(origin: u64) -> Self {
        Self {
            origin,
            cursor: origin,
            value: 0.0,
            history: [0; HISTORY],
        }
    }
    pub(crate) fn at(
        &mut self,
        frame: u64,
        mut increment: impl FnMut(u64) -> Result<f64>,
    ) -> Result<f64> {
        let frame = frame.max(self.origin);
        if frame - self.origin > MAX_REPLAY_FRAMES {
            return Err(EngineError::new(
                "RESOURCE_LIMIT",
                "LFO phase replay exceeds one-hour sample history",
            ));
        }
        if frame < self.cursor && self.cursor - frame < HISTORY as u64 {
            return Ok(f64::from_bits(self.history[frame as usize % HISTORY]));
        }
        let mut candidate = if frame < self.cursor {
            Self::new(self.origin)
        } else {
            *self
        };
        while candidate.cursor < frame {
            let cycles = increment(candidate.cursor)?;
            if !cycles.is_finite() || cycles < 0.0 {
                return Err(EngineError::new(
                    "INVALID_CONTROL",
                    "LFO phase increment must be finite and nonnegative",
                ));
            }
            candidate.value = (candidate.value + cycles.rem_euclid(1.0)).rem_euclid(1.0);
            candidate.cursor += 1;
            candidate.history[candidate.cursor as usize % HISTORY] = candidate.value.to_bits();
        }
        *self = candidate;
        Ok(self.value)
    }
    pub(crate) fn origin(&self) -> u64 {
        self.origin
    }
    pub(crate) fn checkpoint(&self) -> Checkpoint {
        Checkpoint {
            origin: self.origin,
            cursor: self.cursor,
            phase_bits: self.value.to_bits(),
            history: self.history.to_vec(),
        }
    }
    pub(crate) fn restore(&mut self, saved: &Checkpoint) -> Result<()> {
        let value = f64::from_bits(saved.phase_bits);
        if saved.origin != self.origin
            || saved.cursor < saved.origin
            || saved.cursor - saved.origin > MAX_REPLAY_FRAMES
            || !value.is_finite()
            || !(0.0..1.0).contains(&value)
            || saved.history.len() != HISTORY
            || saved.history.iter().any(|bits| {
                let v = f64::from_bits(*bits);
                !v.is_finite() || !(0.0..1.0).contains(&v)
            })
            || saved.history[saved.cursor as usize % HISTORY] != saved.phase_bits
        {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "LFO phase origin, cursor or value differs",
            ));
        }
        self.cursor = saved.cursor;
        self.value = value;
        self.history.copy_from_slice(&saved.history);
        Ok(())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn changing_rate_integrates_continuously_and_preserves_query_partitions() {
        for rate in [44100u64, 48000, 96000] {
            let increment = |frame| {
                Ok(if frame < rate / 2 {
                    2.0 / rate as f64
                } else {
                    5.0 / rate as f64
                })
            };
            let mut single = Phase::new(0);
            let target = rate * 3 / 4;
            let value = single.at(target, increment).unwrap();
            assert!((value - 0.25).abs() < 1e-10);
            let mut blocks = Phase::new(0);
            for end in (0..target).step_by(127) {
                blocks.at(end, increment).unwrap();
            }
            assert_eq!(
                blocks.at(target, increment).unwrap().to_bits(),
                value.to_bits()
            );
            let before = blocks.at(rate / 2 - 1, increment).unwrap();
            let after = blocks.at(rate / 2, increment).unwrap();
            assert!(((after - before).rem_euclid(1.0) - 2.0 / rate as f64).abs() < 1e-12);
            let phase_after = blocks.at(rate / 2 + 1, increment).unwrap();
            assert!(((phase_after - after).rem_euclid(1.0) - 5.0 / rate as f64).abs() < 1e-12);
        }
    }
    #[test]
    fn ramp_matches_discrete_integral_and_note_origin() {
        let origin = 137;
        let rate = 48000u64;
        let frames = 17321;
        let increment =
            |frame| Ok((2.0 + 3.0 * (frame - origin) as f64 / rate as f64) / rate as f64);
        let expected = (2.0 * frames as f64 / rate as f64
            + 3.0 * (frames * (frames - 1)) as f64 / (2.0 * (rate * rate) as f64))
            .rem_euclid(1.0);
        let mut phase = Phase::new(origin);
        assert!((phase.at(origin + frames, increment).unwrap() - expected).abs() < 1e-11);
        let saved = phase.checkpoint();
        let mut restored = Phase::new(origin);
        restored.restore(&saved).unwrap();
        assert_eq!(
            phase
                .at(origin + frames + 1000, increment)
                .unwrap()
                .to_bits(),
            restored
                .at(origin + frames + 1000, increment)
                .unwrap()
                .to_bits()
        );
        let mut incompatible = Phase::new(origin + 1);
        assert!(incompatible.restore(&saved).is_err());
    }
    #[test]
    fn invalid_rate_and_oversized_replay_do_not_mutate_phase() {
        let mut phase = Phase::new(0);
        phase.at(10, |_| Ok(0.01)).unwrap();
        let before = phase.checkpoint();
        assert!(phase.at(20, |_| Ok(f64::NAN)).is_err());
        assert_eq!(phase.checkpoint().phase_bits, before.phase_bits);
        assert!(
            phase
                .at(MAX_REPLAY_FRAMES + 1, |_| panic!(
                    "admission must precede replay"
                ))
                .is_err()
        );
        let bad = Checkpoint {
            phase_bits: f64::INFINITY.to_bits(),
            ..before
        };
        assert!(phase.restore(&bad).is_err());
    }
}

#[cfg(test)]
mod nested_query_tests {
    use super::*;
    #[test]
    fn overlapping_nested_queries_do_not_reintegrate_the_project_prefix() {
        let mut phase = Phase::new(0);
        let mut increments = 0usize;
        for frame in 0..512 {
            phase
                .at(frame, |_| {
                    increments += 1;
                    Ok(0.003)
                })
                .unwrap();
            phase
                .at(frame.saturating_sub(1), |_| {
                    increments += 1;
                    Ok(0.003)
                })
                .unwrap();
        }
        assert_eq!(
            increments, 511,
            "shared inner LFO must advance only once per sample"
        );
    }
    #[test]
    fn nested_query_window_survives_checkpoint_and_rejects_malformed_history() {
        let origin = 137;
        let mut phase = Phase::new(origin);
        let values = (0..512)
            .map(|frame| phase.at(origin + frame, |_| Ok(0.003)).unwrap())
            .collect::<Vec<_>>();
        let saved = phase.checkpoint();
        let mut restored = Phase::new(origin);
        restored.restore(&saved).unwrap();
        for lag in 0..129 {
            let frame = 511 - lag;
            assert_eq!(
                restored
                    .at(origin + frame as u64, |_| panic!(
                        "recent nested phase must not replay"
                    ))
                    .unwrap(),
                values[frame]
            );
        }
        let mut truncated = saved.clone();
        truncated.history.pop();
        assert_eq!(
            restored.restore(&truncated).unwrap_err().code,
            "INVALID_CHECKPOINT"
        );
        let mut nonfinite = saved;
        nonfinite.history[0] = f64::NAN.to_bits();
        assert_eq!(
            restored.restore(&nonfinite).unwrap_err().code,
            "INVALID_CHECKPOINT"
        );
    }
}
