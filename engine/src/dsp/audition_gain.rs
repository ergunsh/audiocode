//! Relative audition gain, separate from immutable authored route controls.
use crate::audio::buffer::DecodedAudio;
use crate::error::{EngineError, Result};

#[derive(Clone, Copy)]
pub(crate) struct AuditionGain {
    from: f32,
    target: f32,
    start: usize,
    end: usize,
}

impl Default for AuditionGain {
    fn default() -> Self {
        Self {
            from: 1.0,
            target: 1.0,
            start: 0,
            end: 0,
        }
    }
}

impl AuditionGain {
    pub(crate) fn prepare(
        self,
        trim_db: f64,
        mute: bool,
        rate: u32,
        frame: usize,
        immediate: bool,
    ) -> Result<Self> {
        if !trim_db.is_finite()
            || !(-24.0..=12.0).contains(&trim_db)
            || ![44_100, 48_000, 96_000].contains(&rate)
        {
            return Err(EngineError::new(
                "INVALID_MIX",
                "audition trim must be finite in [-24,12] dB at a supported rate",
            ));
        }
        let target = if mute {
            0.0
        } else if trim_db == 0.0 {
            1.0
        } else {
            10.0_f32.powf(trim_db as f32 / 20.0)
        };
        if immediate {
            return Ok(Self {
                from: target,
                target,
                start: frame,
                end: frame,
            });
        }
        if target == self.target {
            return Ok(self);
        }
        let end = frame
            .checked_add((rate as usize * 3).div_ceil(1000))
            .ok_or_else(|| {
                EngineError::new("RESOURCE_LIMIT", "audition transition frame overflows")
            })?;
        Ok(Self {
            from: self.at(frame),
            target,
            start: frame,
            end,
        })
    }

    pub(crate) fn at(self, frame: usize) -> f32 {
        if frame >= self.end {
            return self.target;
        }
        let amount = frame.saturating_sub(self.start) as f32 / (self.end - self.start) as f32;
        self.from + (self.target - self.from) * amount
    }

    pub(crate) fn settle(&mut self) {
        self.from = self.target;
        self.start = 0;
        self.end = 0;
    }

    pub(crate) fn is_neutral(self, frame: usize) -> bool {
        self.target == 1.0 && (self.from == 1.0 || frame >= self.end)
    }

    pub(crate) fn process(self, audio: &mut DecodedAudio, start: usize) {
        // Preserve neutral float operations, including signed zero, bit-for-bit.
        if self.is_neutral(start) {
            return;
        }
        for frame in 0..audio.frames() {
            let gain = self.at(start.saturating_add(frame));
            for channel in &mut audio.data {
                channel[frame] *= gain;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn audition_gain_neutral_is_bit_exact_and_live_ramps_compose_from_current_value() {
        for rate in [44_100, 48_000, 96_000] {
            let mut audio = DecodedAudio {
                channels: 2,
                sample_rate: rate,
                data: vec![vec![-0.0, 0.25, -0.5], vec![0.0, -0.25, 0.5]],
            };
            let before = audio
                .data
                .iter()
                .flatten()
                .map(|value| value.to_bits())
                .collect::<Vec<_>>();
            AuditionGain::default().process(&mut audio, 0);
            assert_eq!(
                before,
                audio
                    .data
                    .iter()
                    .flatten()
                    .map(|value| value.to_bits())
                    .collect::<Vec<_>>()
            );
            let gain = AuditionGain::default()
                .prepare(-6.0, false, rate, 100, false)
                .unwrap();
            assert_eq!(gain.at(100), 1.0);
            assert_eq!(gain.at(gain.end), 10.0_f32.powf(-0.3));
            let halfway = 100 + (gain.end - 100) / 2;
            let interrupted = gain.prepare(12.0, true, rate, halfway, false).unwrap();
            assert_eq!(interrupted.at(halfway), gain.at(halfway));
            assert_eq!(interrupted.at(interrupted.end), 0.0);
            let reset = interrupted
                .prepare(0.0, false, rate, interrupted.end, false)
                .unwrap();
            assert_eq!(reset.at(reset.end), 1.0);
        }
    }
    #[test]
    fn audition_gain_rejects_invalid_values_before_mutation() {
        for value in [f64::NAN, f64::INFINITY, -24.01, 12.01] {
            assert!(
                AuditionGain::default()
                    .prepare(value, false, 48000, 0, false)
                    .is_err()
            );
        }
        assert!(
            AuditionGain::default()
                .prepare(-3.0, false, 48000, usize::MAX, false)
                .is_err()
        );
    }
}
