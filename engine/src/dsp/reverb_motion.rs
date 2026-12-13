//! Shared project-clock room retuning. Smoothing is owned native sample state.
use crate::error::{EngineError, Result};
use crate::ir::control_bounds::Bounds;
use crate::ir::effect_control::EffectParameter;
use serde::{Deserialize, Serialize};

#[derive(Debug)]
pub(crate) struct Motion {
    pub(crate) size: EffectParameter,
    pub(crate) decay: EffectParameter,
    pub(crate) size_bounds: Bounds,
    pub(crate) decay_bounds: Bounds,
    pub(crate) hash: String,
    pub(crate) rate: u32,
    state: Option<(u64, f64, f64)>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Snapshot {
    hash: String,
    cursor: Option<u64>,
    size_bits: u64,
    decay_bits: u64,
}
fn invalid() -> EngineError {
    EngineError::new(
        "INVALID_CHECKPOINT",
        "room motion configuration, cursor or smoothed values differ",
    )
}
impl Motion {
    pub(crate) fn new(
        size: EffectParameter,
        decay: EffectParameter,
        size_bounds: Bounds,
        decay_bounds: Bounds,
        hash: String,
        rate: u32,
    ) -> Self {
        Self {
            size,
            decay,
            size_bounds,
            decay_bounds,
            hash,
            rate,
            state: None,
        }
    }
    pub(crate) fn reset(&mut self) -> Result<()> {
        self.size.initialize()?;
        self.decay.initialize()?;
        self.state = None;
        Ok(())
    }
    pub(crate) fn at(&mut self, frame: usize) -> Result<(f64, f64)> {
        let frame = frame as u64;
        if frame > super::phase::MAX_REPLAY_FRAMES {
            return Err(EngineError::new(
                "RESOURCE_LIMIT",
                "room smoothing replay exceeds its admitted sample history",
            ));
        }
        let (mut cursor, mut size, mut decay) = match self.state {
            Some(state) if state.0 <= frame => state,
            _ => (0, self.size.at(self.rate, 0)?, self.decay.at(self.rate, 0)?),
        };
        let alpha = 1.0 - (-1.0 / (0.01 * self.rate as f64)).exp();
        while cursor < frame {
            cursor += 1;
            size += alpha * (self.size.at(self.rate, cursor as usize)? - size);
            decay += alpha * (self.decay.at(self.rate, cursor as usize)? - decay);
        }
        self.state = Some((cursor, size, decay));
        Ok((size, decay * 0.001))
    }
    pub(crate) fn snapshot(&self) -> Snapshot {
        Snapshot {
            hash: self.hash.clone(),
            cursor: self.state.map(|s| s.0),
            size_bits: self.state.map_or(0, |s| s.1.to_bits()),
            decay_bits: self.state.map_or(0, |s| s.2.to_bits()),
        }
    }
    pub(crate) fn validate_snapshot(&self, saved: &Snapshot) -> Result<()> {
        let size = f64::from_bits(saved.size_bits);
        let decay = f64::from_bits(saved.decay_bits);
        if saved.hash != self.hash
            || saved
                .cursor
                .is_some_and(|f| f > super::phase::MAX_REPLAY_FRAMES)
            || (saved.cursor.is_none() && (saved.size_bits != 0 || saved.decay_bits != 0))
            || (saved.cursor.is_some()
                && (!size.is_finite()
                    || !decay.is_finite()
                    || !(self.size_bounds.min..=self.size_bounds.max).contains(&size)
                    || !(self.decay_bounds.min..=self.decay_bounds.max).contains(&decay)))
        {
            return Err(invalid());
        }
        Ok(())
    }
    pub(crate) fn restore(&mut self, saved: Snapshot) -> Result<()> {
        self.validate_snapshot(&saved)?;
        self.state = saved.cursor.map(|f| {
            (
                f,
                f64::from_bits(saved.size_bits),
                f64::from_bits(saved.decay_bits),
            )
        });
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ir::control::control_json;
    use crate::ir::effect_control::EffectUnit;
    use serde_json::json;
    fn parameter(unit: &str, first: f64, second: f64, kind: EffectUnit) -> EffectParameter {
        EffectParameter::prepare(&json!({"kind":"control-v1","control":control_json("curve",unit,"project",json!({
            "points":[{"at":{"unit":"ms","value":0},"value":{"unit":unit,"value":first}},
                {"at":{"unit":"ms","value":100},"value":{"unit":unit,"value":second}}],"interpolation":"step"
        }),vec![])}), kind).unwrap()
    }
    fn motion(rate: u32) -> Motion {
        Motion::new(
            parameter("norm", 0.2, 0.8, EffectUnit::Normalized),
            parameter("ms", 100.0, 400.0, EffectUnit::Milliseconds),
            Bounds { min: 0.2, max: 0.8 },
            Bounds {
                min: 100.0,
                max: 400.0,
            },
            "room-test".into(),
            rate,
        )
    }
    #[test]
    fn room_smoother_has_independent_ten_ms_step_response_at_all_rates() {
        for rate in [44_100, 48_000, 96_000] {
            let mut m = motion(rate);
            assert_eq!(m.at(rate as usize / 10 - 1).unwrap(), (0.2, 0.1));
            for elapsed in [1, rate as usize / 100, rate as usize / 20] {
                let frame = rate as usize / 10 + elapsed - 1;
                let (size, decay) = m.at(frame).unwrap();
                let residual = (-(elapsed as f64) / (0.01 * rate as f64)).exp();
                assert!((size - (0.8 - 0.6 * residual)).abs() < 2e-13);
                assert!((decay - (0.4 - 0.3 * residual)).abs() < 2e-13);
            }
        }
    }
    #[test]
    fn room_smoother_partitions_checkpoint_and_backward_queries_are_exact() {
        let mut m = motion(48_000);
        for frame in [0, 1, 4799, 4800, 4817, 6201] {
            m.at(frame).unwrap();
        }
        let snapshot = m.snapshot();
        let expected = m.at(13017).unwrap();
        let mut restored = motion(48_000);
        restored.restore(snapshot.clone()).unwrap();
        assert_eq!(restored.at(13017).unwrap(), expected);
        assert_eq!(motion(48_000).at(13017).unwrap(), expected);
        assert_eq!(restored.at(5031).unwrap(), motion(48_000).at(5031).unwrap());
        for bad in [
            Snapshot {
                hash: "other".into(),
                ..snapshot.clone()
            },
            Snapshot {
                cursor: Some(u64::MAX),
                ..snapshot.clone()
            },
            Snapshot {
                size_bits: f64::NAN.to_bits(),
                ..snapshot.clone()
            },
            Snapshot {
                decay_bits: 0,
                ..snapshot
            },
        ] {
            assert_eq!(
                restored.restore(bad).unwrap_err().code,
                "INVALID_CHECKPOINT"
            );
        }
        assert_eq!(
            motion(48_000)
                .at(super::super::phase::MAX_REPLAY_FRAMES as usize + 1)
                .unwrap_err()
                .code,
            "RESOURCE_LIMIT"
        );
    }
}
