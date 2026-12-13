//! Immutable source-frame regions and bounded forward-loop geometry. A loop is
//! a virtual source, so repeated playback never allocates repeated PCM.
use crate::error::{EngineError, Result};

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct SampleRegion {
    start: usize,
    end: usize,
    loop_range: Option<[usize; 2]>,
    crossfade_frames: usize,
}

impl SampleRegion {
    pub(crate) fn new(
        source_frames: usize,
        region: Option<[usize; 2]>,
        loop_range: Option<[usize; 2]>,
        crossfade_frames: usize,
    ) -> Result<Self> {
        let [start, end] = region.unwrap_or([0, source_frames]);
        if start > end || end > source_frames || (region.is_some() && start == end) {
            return Err(EngineError::new(
                "INVALID_TIME_RANGE",
                "sample region must select nonempty source content",
            ));
        }
        if let Some([loop_start, loop_end]) = loop_range {
            if loop_start >= loop_end
                || loop_end > end - start
                || crossfade_frames > (loop_end - loop_start) / 2
            {
                return Err(EngineError::new(
                    "INVALID_TIME_RANGE",
                    "sample loop must fit its region and crossfade may cover at most half the loop",
                ));
            }
        } else if crossfade_frames != 0 {
            return Err(EngineError::new(
                "INVALID_TIME_RANGE",
                "sample crossfade requires a loop",
            ));
        }
        Ok(Self {
            start,
            end,
            loop_range,
            crossfade_frames,
        })
    }

    pub(crate) fn frames(&self) -> usize {
        self.end - self.start
    }
    pub(crate) fn is_looped(&self) -> bool {
        self.loop_range.is_some()
    }
    pub(crate) fn input<'a>(&self, input: &'a [f32]) -> &'a [f32] {
        &input[self.start..self.end]
    }

    /// Reads one virtual source frame. The prepared PCM extent and the largest
    /// output-age coordinate are admitted before any voice starts.
    pub(crate) fn sample(&self, input: &[f32], virtual_frame: usize) -> f32 {
        if self.frames() == 0 {
            return 0.0;
        }
        let Some([loop_start, loop_end]) = self.loop_range else {
            return input[self.start + virtual_frame.min(self.frames() - 1)];
        };
        let fade = self.crossfade_frames;
        let position = if virtual_frame < loop_end {
            virtual_frame
        } else {
            loop_start + fade + (virtual_frame - loop_end) % (loop_end - loop_start - fade)
        };
        let outgoing = input[self.start + position];
        if fade != 0 && position >= loop_end - fade {
            let offset = position - (loop_end - fade);
            let incoming = input[self.start + loop_start + offset];
            (f64::from(outgoing)
                + (f64::from(incoming) - f64::from(outgoing)) * offset as f64 / fade as f64)
                as f32
        } else {
            outgoing
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn source_prefix_and_crossfade_head_consumption_have_exact_integer_boundaries() {
        let input = (0..12).map(|value| value as f32).collect::<Vec<_>>();
        for (fade, expected) in [
            (0, vec![2., 3., 4., 5., 6., 7., 4., 5., 6., 7., 4., 5.]),
            (1, vec![2., 3., 4., 5., 6., 7., 5., 6., 7., 5., 6., 7.]),
            (2, vec![2., 3., 4., 5., 6., 6., 6., 6., 6., 6., 6., 6.]),
        ] {
            let region = SampleRegion::new(input.len(), Some([2, 10]), Some([2, 6]), fade).unwrap();
            assert_eq!(
                (0..12)
                    .map(|frame| region.sample(&input, frame))
                    .collect::<Vec<_>>(),
                expected
            );
            assert_eq!(region.frames(), 8);
            assert!(region.is_looped());
        }
    }
    #[test]
    fn natural_regions_empty_sources_and_single_frame_loops_remain_bounded() {
        let input = vec![1., 2., 3.];
        let region = SampleRegion::new(3, Some([1, 3]), None, 0).unwrap();
        assert_eq!(region.input(&input), &[2., 3.]);
        assert_eq!(region.sample(&input, usize::MAX), 3.);
        assert!(!region.is_looped());
        let empty = SampleRegion::new(0, None, None, 0).unwrap();
        assert_eq!(empty.sample(&[], usize::MAX), 0.);
        let one = SampleRegion::new(3, None, Some([1, 2]), 0).unwrap();
        assert_eq!(one.sample(&input, usize::MAX), 2.);
        for (range, looping, fade) in [
            (Some([0, 0]), None, 0),
            (Some([2, 1]), None, 0),
            (Some([0, 4]), None, 0),
            (None, Some([1, 1]), 0),
            (None, Some([0, 4]), 0),
            (None, Some([0, 3]), 2),
            (None, None, 1),
        ] {
            assert_eq!(
                SampleRegion::new(3, range, looping, fade).unwrap_err().code,
                "INVALID_TIME_RANGE"
            );
        }
    }
}
