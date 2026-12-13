//! Deterministic stochastic-control primitives. Time/rate conversion and scope
//! ownership belong to the control evaluator; this module never reads a clock,
//! voice slot, process-global RNG, or block cursor.
use crate::error::{EngineError, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub(crate) const MAX_WALK_STEPS: u64 = 1_000_000;

/// Length-delimited identities avoid collisions between differently partitioned
/// stream names. A local seed overrides the render seed. Project scope omits
/// note identity; voice scope passes the stable authored/scheduled note ID.
pub(crate) fn stream_seed(
    root_seed: i64,
    local_seed: Option<i64>,
    stream: &str,
    note: Option<&str>,
) -> u64 {
    let mut hash = Sha256::new();
    hash.update(b"audiocode-stochastic-control-v1");
    hash.update(local_seed.unwrap_or(root_seed).to_le_bytes());
    hash.update((stream.len() as u64).to_le_bytes());
    hash.update(stream.as_bytes());
    match note {
        Some(note) => {
            hash.update([1]);
            hash.update((note.len() as u64).to_le_bytes());
            hash.update(note.as_bytes());
        }
        None => hash.update([0]),
    }
    let digest = hash.finalize();
    u64::from_le_bytes(digest[..8].try_into().expect("eight-byte digest prefix"))
}

/// Counter-based SplitMix64. Every interval has an independent address, so
/// sample-and-hold has no mutable RNG history to chase after a seek.
pub(crate) fn unipolar(seed: u64, interval: u64) -> f64 {
    let mut value = seed.wrapping_add(interval.wrapping_add(1).wrapping_mul(0x9e37_79b9_7f4a_7c15));
    value = (value ^ (value >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    value = (value ^ (value >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    value ^= value >> 31;
    (value >> 11) as f64 * (1.0 / 9_007_199_254_740_992.0)
}

pub(crate) fn bipolar(seed: u64, interval: u64) -> f64 {
    2.0 * unipolar(seed, interval) - 1.0
}

#[derive(Clone, Copy)]
pub(crate) enum Interpolation {
    Step,
    Linear,
    Smooth,
}

impl Interpolation {
    fn blend(self, from: f64, to: f64, fraction: f64) -> Result<f64> {
        if !fraction.is_finite() || !(0.0..1.0).contains(&fraction) {
            return Err(EngineError::new(
                "INVALID_CONTROL",
                "stochastic interval fraction must be in [0,1)",
            ));
        }
        let weight = match self {
            Self::Step => 0.0,
            Self::Linear => fraction,
            Self::Smooth => fraction * fraction * (3.0 - 2.0 * fraction),
        };
        Ok(from + (to - from) * weight)
    }
}

pub(crate) fn sample_hold(
    seed: u64,
    interval: u64,
    fraction: f64,
    interpolation: Interpolation,
) -> Result<f64> {
    interpolation.blend(
        bipolar(seed, interval),
        bipolar(seed, interval.wrapping_add(1)),
        fraction,
    )
}

fn reflect(value: f64) -> f64 {
    if value > 1.0 {
        2.0 - value
    } else if value < -1.0 {
        -2.0 - value
    } else {
        value
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct WalkCheckpoint {
    version: u8,
    seed: u64,
    step_bits: u64,
    interval: u64,
    value_bits: u64,
}

/// Each runtime scope owns one of these per walk. A forward evaluation performs
/// only new update steps; a backwards query reconstructs from the origin. This
/// is true recurrence with bounded replay, never a pre-authored curve or noise
/// sample mislabeled as a walk.
#[derive(Debug, Clone)]
pub(crate) struct Walk {
    seed: u64,
    step: f64,
    interval: u64,
    value: f64,
}

impl Walk {
    pub(crate) fn new(seed: u64, step: f64) -> Result<Self> {
        if !step.is_finite() || !(0.0..=1.0).contains(&step) {
            return Err(EngineError::new(
                "INVALID_CONTROL",
                "random walk step must be in [0,1]",
            ));
        }
        Ok(Self {
            seed,
            step,
            interval: 0,
            value: 0.0,
        })
    }

    pub(crate) fn at(&mut self, interval: u64) -> Result<f64> {
        if interval > MAX_WALK_STEPS {
            return Err(EngineError::new(
                "RESOURCE_LIMIT",
                "random walk exceeds one million update steps",
            ));
        }
        if interval < self.interval {
            self.interval = 0;
            self.value = 0.0;
        }
        while self.interval < interval {
            self.interval += 1;
            let next = self.value + self.step * bipolar(self.seed, self.interval);
            // step <= 1 and current value in [-1,1] require at most one
            // reflection. Reflection avoids accumulating probability at clamps.
            self.value = reflect(next);
        }
        Ok(self.value)
    }

    pub(crate) fn sample(
        &mut self,
        interval: u64,
        fraction: f64,
        interpolation: Interpolation,
    ) -> Result<f64> {
        // Invalid requests leave recurrence untouched, including expensive late
        // intervals and invalid fractional coordinates.
        interpolation.blend(0.0, 0.0, fraction)?;
        if interval == MAX_WALK_STEPS
            && fraction > 0.0
            && !matches!(interpolation, Interpolation::Step)
        {
            return Err(EngineError::new(
                "RESOURCE_LIMIT",
                "random walk interpolation exceeds its update horizon",
            ));
        }
        let current = self.at(interval)?;
        // Peek at the next point without advancing recurrence. Repeated sample
        // evaluations inside the same interval must not cause backwards replay.
        let next = reflect(current + self.step * bipolar(self.seed, interval + 1));
        interpolation.blend(current, next, fraction)
    }

    pub(crate) fn checkpoint(&self) -> WalkCheckpoint {
        WalkCheckpoint {
            version: 1,
            seed: self.seed,
            step_bits: self.step.to_bits(),
            interval: self.interval,
            value_bits: self.value.to_bits(),
        }
    }

    pub(crate) fn restore(&mut self, saved: WalkCheckpoint) -> Result<()> {
        let value = f64::from_bits(saved.value_bits);
        if saved.version != 1
            || saved.seed != self.seed
            || saved.step_bits != self.step.to_bits()
            || saved.interval > MAX_WALK_STEPS
            || !value.is_finite()
            || !(-1.0..=1.0).contains(&value)
            || (saved.interval == 0 && saved.value_bits != 0)
        {
            return Err(EngineError::new(
                "INVALID_CHECKPOINT",
                "invalid random-walk checkpoint",
            ));
        }
        self.interval = saved.interval;
        self.value = value;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn streams_are_root_local_and_note_scoped_without_slot_or_query_order() {
        let shared = stream_seed(3, None, "corona", None);
        assert_eq!(shared, stream_seed(3, None, "corona", None));
        assert_ne!(shared, stream_seed(4, None, "corona", None));
        assert_ne!(shared, stream_seed(3, None, "petal", None));
        assert_ne!(
            stream_seed(3, None, "corona", Some("note-a")),
            stream_seed(3, None, "corona", Some("note-b"))
        );
        assert_eq!(
            stream_seed(3, Some(7), "corona", Some("note-a")),
            stream_seed(99, Some(7), "corona", Some("note-a"))
        );
        for index in [100, 0, 11, 3, u64::MAX, 1] {
            let value = unipolar(shared, index);
            assert!((0.0..1.0).contains(&value));
            assert_eq!(value.to_bits(), unipolar(shared, index).to_bits());
            assert!((-1.0..1.0).contains(&bipolar(shared, index)));
        }
        // Standard SplitMix64 seed-zero vector, independent of stream hashing.
        assert_eq!(
            unipolar(0, 0),
            (0xe220_a839_7b1d_cdafu64 >> 11) as f64 / 9_007_199_254_740_992.0
        );
    }

    #[test]
    fn reflected_walk_matches_reference_and_exact_restored_or_reordered_queries() {
        for step in [0.0, 0.01, 0.5, 1.0] {
            let mut walk = Walk::new(17, step).unwrap();
            let mut reference = 0.0;
            let mut values = vec![0.0_f64];
            let mut reflected = false;
            for index in 1..2000 {
                reference += step * bipolar(17, index);
                if !(-1.0..=1.0).contains(&reference) {
                    reflected = true;
                }
                // Independent triangle-fold reference for arbitrary excursions.
                reference = 1.0 - ((reference + 1.0).rem_euclid(4.0) - 2.0).abs();
                let actual = walk.at(index).unwrap();
                assert!((actual - reference).abs() < 2e-14);
                assert!((-1.0..=1.0).contains(&actual));
                values.push(actual);
            }
            if step >= 0.5 {
                assert!(reflected);
            }
            for index in [1930, 0, 50, 999, 1, 1999] {
                assert_eq!(
                    walk.at(index).unwrap().to_bits(),
                    values[index as usize].to_bits()
                );
            }
            walk.at(71).unwrap();
            let saved = walk.checkpoint();
            let mut restored = Walk::new(17, step).unwrap();
            restored.restore(saved).unwrap();
            assert_eq!(restored.at(1999).unwrap().to_bits(), values[1999].to_bits());
        }
    }

    #[test]
    fn explicit_smoothing_is_bounded_continuous_and_does_not_advance_the_walk() {
        let mut walk = Walk::new(82, 0.7).unwrap();
        for interval in 0..1000 {
            let from = walk.at(interval).unwrap();
            let next = reflect(from + 0.7 * bipolar(82, interval + 1));
            assert_eq!(
                walk.sample(interval, 0.6, Interpolation::Step).unwrap(),
                from
            );
            for fraction in [0.0, 0.125, 0.5, 0.9, 0.999999] {
                let linear = walk
                    .sample(interval, fraction, Interpolation::Linear)
                    .unwrap();
                assert_eq!(linear, from + (next - from) * fraction);
                let smooth = walk
                    .sample(interval, fraction, Interpolation::Smooth)
                    .unwrap();
                assert!(smooth >= from.min(next) && smooth <= from.max(next));
                assert_eq!(walk.checkpoint().interval, interval);
                let held = sample_hold(82, interval, fraction, Interpolation::Step).unwrap();
                assert_eq!(held.to_bits(), bipolar(82, interval).to_bits());
            }
            assert!(
                (walk
                    .sample(interval, 0.999999, Interpolation::Smooth)
                    .unwrap()
                    - next)
                    .abs()
                    < 3e-12
            );
            assert_eq!(
                walk.sample(interval + 1, 0.0, Interpolation::Smooth)
                    .unwrap(),
                next
            );
        }
        for fraction in [-0.1, 1.0, f64::NAN] {
            assert!(sample_hold(0, 0, fraction, Interpolation::Smooth).is_err());
        }
    }

    #[test]
    fn walk_bounds_fail_before_advancing_and_bad_checkpoints_are_rejected() {
        let mut walk = Walk::new(7, 0.4).unwrap();
        walk.at(13).unwrap();
        let before = walk.checkpoint();
        assert_eq!(
            walk.at(MAX_WALK_STEPS + 1).unwrap_err().code,
            "RESOURCE_LIMIT"
        );
        assert_eq!(walk.checkpoint().value_bits, before.value_bits);
        assert_eq!(walk.checkpoint().interval, before.interval);
        for (seed, step) in [(8, 0.4), (7, 0.5)] {
            let mut other = Walk::new(seed, step).unwrap();
            assert_eq!(
                other.restore(before).unwrap_err().code,
                "INVALID_CHECKPOINT"
            );
        }
        for fraction in [-0.1, 1.0, f64::NAN, f64::EPSILON] {
            assert!(
                walk.sample(MAX_WALK_STEPS, fraction, Interpolation::Smooth)
                    .is_err()
            );
            assert_eq!(walk.checkpoint().interval, before.interval);
            assert_eq!(walk.checkpoint().value_bits, before.value_bits);
        }
        let final_value = walk
            .sample(MAX_WALK_STEPS, 0.0, Interpolation::Smooth)
            .unwrap();
        assert_eq!(
            walk.sample(MAX_WALK_STEPS, 0.5, Interpolation::Step)
                .unwrap()
                .to_bits(),
            final_value.to_bits()
        );
        for step in [f64::NAN, f64::INFINITY, -0.1, 1.01] {
            assert!(Walk::new(0, step).is_err());
        }
        for saved in [
            WalkCheckpoint {
                interval: 0,
                value_bits: 1.0_f64.to_bits(),
                ..before
            },
            WalkCheckpoint {
                interval: 10,
                value_bits: f64::NAN.to_bits(),
                ..before
            },
            WalkCheckpoint {
                interval: MAX_WALK_STEPS + 1,
                value_bits: 0,
                ..before
            },
        ] {
            assert_eq!(walk.restore(saved).unwrap_err().code, "INVALID_CHECKPOINT");
        }
    }
}
