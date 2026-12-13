use std::cmp::Ordering;

/// Scheduling-domain failure. These errors are intentionally separate from
/// `EngineError`: the IR layer can map them to its public diagnostic codes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ScheduleError {
    pub code: &'static str,
    pub message: &'static str,
}

pub type ScheduleResult<T> = Result<T, ScheduleError>;

const INVALID_BEAT_TIME: ScheduleError = ScheduleError {
    code: "PATTERN_RESOURCE_LIMIT",
    message: "beat-time arithmetic exceeded the supported rational range",
};
const INVALID_TEMPO_MAP: ScheduleError = ScheduleError {
    code: "INVALID_TEMPO_MAP",
    message: "tempo points must start at beat zero and be strictly ordered",
};
const INVALID_TEMPO: ScheduleError = ScheduleError {
    code: "INVALID_TEMPO",
    message: "tempo must be finite, positive, and rational",
};
const INVALID_METER_MAP: ScheduleError = ScheduleError {
    code: "INVALID_METER_MAP",
    message: "meter points must start at zero, be ordered and fall on preceding-meter bar boundaries",
};
const INVALID_SAMPLE_RATE: ScheduleError = ScheduleError {
    code: "INVALID_SAMPLE_RATE",
    message: "sample rate must be positive",
};

/// A canonical rational position measured in quarter-note beats.
///
/// A `BeatTime` always has a positive denominator and is reduced. It therefore
/// has a single representation, suitable for stable IDs and ordering.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct BeatTime {
    numerator: i64,
    denominator: u64,
}

impl BeatTime {
    pub const ZERO: Self = Self {
        numerator: 0,
        denominator: 1,
    };

    pub const ONE: Self = Self {
        numerator: 1,
        denominator: 1,
    };

    pub fn new(numerator: i64, denominator: u64) -> ScheduleResult<Self> {
        if denominator == 0 {
            return Err(INVALID_BEAT_TIME);
        }
        if numerator == 0 {
            return Ok(Self::ZERO);
        }

        let divisor = gcd(unsigned_magnitude(numerator), denominator) as i128;
        Ok(Self {
            numerator: i64::try_from((numerator as i128) / divisor)
                .map_err(|_| INVALID_BEAT_TIME)?,
            denominator: u64::try_from((denominator as i128) / divisor)
                .map_err(|_| INVALID_BEAT_TIME)?,
        })
    }

    pub const fn numerator(self) -> i64 {
        self.numerator
    }

    pub const fn denominator(self) -> u64 {
        self.denominator
    }

    pub const fn is_negative(self) -> bool {
        self.numerator < 0
    }

    /// Parses the canonical decimal-string pair used by the pattern IR.
    pub fn from_decimal_strings(numerator: &str, denominator: &str) -> ScheduleResult<Self> {
        let numerator = numerator.parse::<i64>().map_err(|_| INVALID_BEAT_TIME)?;
        let denominator = denominator.parse::<u64>().map_err(|_| INVALID_BEAT_TIME)?;
        Self::new(numerator, denominator)
    }

    pub fn checked_add(self, rhs: Self) -> ScheduleResult<Self> {
        Fraction::from_beat(self)?
            .checked_add(Fraction::from_beat(rhs)?)?
            .to_beat()
    }

    pub fn checked_sub(self, rhs: Self) -> ScheduleResult<Self> {
        Fraction::from_beat(self)?
            .checked_add(Fraction::new(
                -(rhs.numerator as i128),
                rhs.denominator as i128,
            )?)?
            .to_beat()
    }

    pub fn checked_mul(self, rhs: Self) -> ScheduleResult<Self> {
        let mut numerator = self.numerator as i128;
        let mut denominator = self.denominator as i128;
        multiply_fraction(
            &mut numerator,
            &mut denominator,
            rhs.numerator as i128,
            rhs.denominator as i128,
        )?;
        Fraction::new(numerator, denominator)?.to_beat()
    }

    pub fn checked_div(self, rhs: Self) -> ScheduleResult<Self> {
        if rhs.numerator == 0 {
            return Err(INVALID_BEAT_TIME);
        }
        let sign = if rhs.numerator < 0 { -1 } else { 1 };
        let mut numerator = self.numerator as i128;
        let mut denominator = self.denominator as i128;
        multiply_fraction(
            &mut numerator,
            &mut denominator,
            sign * rhs.denominator as i128,
            (rhs.numerator as i128).abs(),
        )?;
        Fraction::new(numerator, denominator)?.to_beat()
    }
}

impl Default for BeatTime {
    fn default() -> Self {
        Self::ZERO
    }
}

impl Ord for BeatTime {
    fn cmp(&self, other: &Self) -> Ordering {
        ((self.numerator as i128) * (other.denominator as i128))
            .cmp(&((other.numerator as i128) * (self.denominator as i128)))
    }
}

impl PartialOrd for BeatTime {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

/// Authored meter changes are located in quarter-note beats. Each change
/// starts a new bar; partial bars may never be silently discarded.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MeterPoint {
    pub at: BeatTime,
    pub numerator: u32,
    pub denominator: u8,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct MeterSegment {
    at: BeatTime,
    bar: BeatTime,
    beats_per_bar: BeatTime,
    numerator: u32,
    denominator: u8,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MeterMap {
    segments: Vec<MeterSegment>,
}

impl MeterMap {
    pub fn new(points: Vec<MeterPoint>) -> ScheduleResult<Self> {
        if points.first().map(|point| point.at) != Some(BeatTime::ZERO) {
            return Err(INVALID_METER_MAP);
        }
        let mut segments: Vec<MeterSegment> = Vec::with_capacity(points.len());
        for point in points {
            if point.numerator == 0 || !matches!(point.denominator, 2 | 4 | 8 | 16) {
                return Err(INVALID_METER_MAP);
            }
            let bar = if let Some(previous) = segments.last() {
                if point.at <= previous.at {
                    return Err(INVALID_METER_MAP);
                }
                let elapsed_bars = point
                    .at
                    .checked_sub(previous.at)?
                    .checked_div(previous.beats_per_bar)?;
                if elapsed_bars.denominator != 1 {
                    return Err(INVALID_METER_MAP);
                }
                previous.bar.checked_add(elapsed_bars)?
            } else {
                BeatTime::ZERO
            };
            segments.push(MeterSegment {
                at: point.at,
                bar,
                numerator: point.numerator,
                denominator: point.denominator,
                beats_per_bar: BeatTime::new(
                    i64::from(point.numerator) * 4,
                    u64::from(point.denominator),
                )?,
            });
        }
        Ok(Self { segments })
    }

    /// Continuous global zero-based bar coordinate, including fractional bars.
    /// Signed preroll extends the first meter, as tempo integration does.
    pub fn bar_at(&self, beat: BeatTime) -> ScheduleResult<BeatTime> {
        let index = self.segments.partition_point(|segment| segment.at <= beat);
        let segment = &self.segments[index.saturating_sub(1)];
        segment.bar.checked_add(
            beat.checked_sub(segment.at)?
                .checked_div(segment.beats_per_bar)?,
        )
    }

    pub fn beat_at_bar(&self, bar: BeatTime) -> ScheduleResult<BeatTime> {
        let index = self.segments.partition_point(|segment| segment.bar <= bar);
        let segment = &self.segments[index.saturating_sub(1)];
        segment.at.checked_add(
            bar.checked_sub(segment.bar)?
                .checked_mul(segment.beats_per_bar)?,
        )
    }

    /// The authored signature, retained separately from its reduced bar length.
    pub fn signature_at_bar(&self, bar: BeatTime) -> (u32, u8) {
        let index = self.segments.partition_point(|segment| segment.bar <= bar);
        let segment = &self.segments[index.saturating_sub(1)];
        (segment.numerator, segment.denominator)
    }

    pub fn continuous_segments(&self) -> Vec<(f64, f64, f64)> {
        self.segments
            .iter()
            .map(|s| {
                (
                    s.at.numerator as f64 / s.at.denominator as f64,
                    s.bar.numerator as f64 / s.bar.denominator as f64,
                    s.beats_per_bar.denominator as f64 / s.beats_per_bar.numerator as f64,
                )
            })
            .collect()
    }
}

/// A positive, canonical rational BPM value.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Tempo {
    numerator: u64,
    denominator: u64,
}

impl Tempo {
    pub fn new(numerator: u64, denominator: u64) -> ScheduleResult<Self> {
        if numerator == 0 || denominator == 0 {
            return Err(INVALID_TEMPO);
        }
        let divisor = gcd(numerator, denominator);
        Ok(Self {
            numerator: numerator / divisor,
            denominator: denominator / divisor,
        })
    }
}

/// A tempo change effective at `at`, using V1's step interpolation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TempoPoint {
    pub at: BeatTime,
    pub tempo: Tempo,
}

/// A validated step-tempo map. Its point storage is created during compilation,
/// never from the audio callback.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TempoMap {
    points: Vec<TempoPoint>,
    seconds: Vec<Fraction>,
}

impl TempoMap {
    pub fn continuous_segments(&self) -> ScheduleResult<Vec<(f64, f64, f64)>> {
        self.points
            .iter()
            .map(|p| {
                Ok((
                    self.seconds_at(p.at)?,
                    p.at.numerator as f64 / p.at.denominator as f64,
                    p.tempo.numerator as f64 / p.tempo.denominator as f64 / 60.0,
                ))
            })
            .collect()
    }
    #[cfg(test)]
    pub fn constant(tempo: Tempo) -> Self {
        Self::new(vec![TempoPoint {
            at: BeatTime::ZERO,
            tempo,
        }])
        .unwrap()
    }

    pub fn new(points: Vec<TempoPoint>) -> ScheduleResult<Self> {
        if points.first().map(|point| point.at) != Some(BeatTime::ZERO) {
            return Err(INVALID_TEMPO_MAP);
        }
        if points
            .windows(2)
            .any(|pair| pair[0].at >= pair[1].at || pair[1].at.is_negative())
        {
            return Err(INVALID_TEMPO_MAP);
        }
        let mut seconds = vec![Fraction::ZERO];
        for pair in points.windows(2) {
            let elapsed =
                frames_for_segment(pair[1].at.checked_sub(pair[0].at)?, pair[0].tempo, 1)?;
            seconds.push(seconds.last().copied().unwrap().checked_add(elapsed)?);
        }
        Ok(Self { points, seconds })
    }

    /// Converts a beat location to its signed frame position by integrating the
    /// step-tempo segments exactly, then rounding once to nearest-even.
    pub fn frame_at(&self, beat: BeatTime, sample_rate: u32) -> ScheduleResult<i64> {
        self.fractional_frame_at(beat, sample_rate)?
            .round_ties_even()
    }

    /// Seconds are for reports only; sample scheduling uses frame_at directly.
    pub fn seconds_at(&self, beat: BeatTime) -> ScheduleResult<f64> {
        let time = self.fractional_frame_at(beat, 1)?;
        Ok(time.numerator as f64 / time.denominator as f64)
    }

    fn fractional_frame_at(&self, beat: BeatTime, sample_rate: u32) -> ScheduleResult<Fraction> {
        if sample_rate == 0 {
            return Err(INVALID_SAMPLE_RATE);
        }
        let tempo_at_zero = self.points.first().ok_or(INVALID_TEMPO_MAP)?.tempo;
        if beat.is_negative() {
            return frames_for_segment(beat, tempo_at_zero, sample_rate);
        }

        let index = self
            .points
            .partition_point(|point| point.at <= beat)
            .saturating_sub(1);
        let point = self.points[index];
        let total = self.seconds[index].checked_add(frames_for_segment(
            beat.checked_sub(point.at)?,
            point.tempo,
            1,
        )?)?;
        let (mut numerator, mut denominator) = (total.numerator, total.denominator);
        multiply_fraction(&mut numerator, &mut denominator, i128::from(sample_rate), 1)?;
        Fraction::new(numerator, denominator)
    }
}

fn frames_for_segment(beats: BeatTime, tempo: Tempo, sample_rate: u32) -> ScheduleResult<Fraction> {
    // frames = beats * 60 seconds/minute * sample_rate / beats-per-minute.
    let mut numerator = beats.numerator as i128;
    let mut denominator = beats.denominator as i128;
    multiply_fraction(&mut numerator, &mut denominator, 60, 1)?;
    multiply_fraction(&mut numerator, &mut denominator, sample_rate as i128, 1)?;
    multiply_fraction(
        &mut numerator,
        &mut denominator,
        tempo.denominator as i128,
        tempo.numerator as i128,
    )?;
    Fraction::new(numerator, denominator)
}

fn multiply_fraction(
    numerator: &mut i128,
    denominator: &mut i128,
    other_numerator: i128,
    other_denominator: i128,
) -> ScheduleResult<()> {
    let numerator_gcd = gcd_i128(*numerator, other_denominator);
    let denominator_gcd = gcd_i128(other_numerator, *denominator);
    *numerator = (*numerator / numerator_gcd)
        .checked_mul(other_numerator / denominator_gcd)
        .ok_or(INVALID_BEAT_TIME)?;
    *denominator = (*denominator / denominator_gcd)
        .checked_mul(other_denominator / numerator_gcd)
        .ok_or(INVALID_BEAT_TIME)?;
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Fraction {
    numerator: i128,
    denominator: i128,
}

impl Fraction {
    const ZERO: Self = Self {
        numerator: 0,
        denominator: 1,
    };

    fn new(numerator: i128, denominator: i128) -> ScheduleResult<Self> {
        if denominator <= 0 || numerator == i128::MIN {
            return Err(INVALID_BEAT_TIME);
        }
        if numerator == 0 {
            return Ok(Self::ZERO);
        }
        let divisor = gcd_i128(numerator, denominator);
        Ok(Self {
            numerator: numerator / divisor,
            denominator: denominator / divisor,
        })
    }

    fn from_beat(beat: BeatTime) -> ScheduleResult<Self> {
        Self::new(beat.numerator as i128, beat.denominator as i128)
    }

    fn to_beat(self) -> ScheduleResult<BeatTime> {
        let numerator = i64::try_from(self.numerator).map_err(|_| INVALID_BEAT_TIME)?;
        let denominator = u64::try_from(self.denominator).map_err(|_| INVALID_BEAT_TIME)?;
        BeatTime::new(numerator, denominator)
    }

    fn checked_add(self, other: Self) -> ScheduleResult<Self> {
        let denominator_gcd = gcd_i128(self.denominator, other.denominator);
        let lhs = self
            .numerator
            .checked_mul(other.denominator / denominator_gcd)
            .ok_or(INVALID_BEAT_TIME)?;
        let rhs = other
            .numerator
            .checked_mul(self.denominator / denominator_gcd)
            .ok_or(INVALID_BEAT_TIME)?;
        let numerator = lhs.checked_add(rhs).ok_or(INVALID_BEAT_TIME)?;
        let denominator = (self.denominator / denominator_gcd)
            .checked_mul(other.denominator)
            .ok_or(INVALID_BEAT_TIME)?;
        Self::new(numerator, denominator)
    }

    fn round_ties_even(self) -> ScheduleResult<i64> {
        let negative = self.numerator < 0;
        let magnitude = self.numerator.unsigned_abs();
        let denominator = self.denominator as u128;
        let mut quotient = magnitude / denominator;
        let remainder = magnitude % denominator;
        match remainder
            .checked_mul(2)
            .ok_or(INVALID_BEAT_TIME)?
            .cmp(&denominator)
        {
            Ordering::Greater => quotient += 1,
            Ordering::Equal if quotient % 2 == 1 => quotient += 1,
            _ => {}
        }
        if negative {
            if quotient > (i64::MAX as u128) + 1 {
                return Err(INVALID_BEAT_TIME);
            }
            if quotient == (i64::MAX as u128) + 1 {
                return Ok(i64::MIN);
            }
            Ok(-(quotient as i64))
        } else {
            i64::try_from(quotient).map_err(|_| INVALID_BEAT_TIME)
        }
    }
}

fn unsigned_magnitude(value: i64) -> u64 {
    value.unsigned_abs()
}

fn gcd(mut lhs: u64, mut rhs: u64) -> u64 {
    while rhs != 0 {
        let remainder = lhs % rhs;
        lhs = rhs;
        rhs = remainder;
    }
    lhs
}

fn gcd_i128(lhs: i128, rhs: i128) -> i128 {
    debug_assert_ne!(lhs, i128::MIN);
    let mut lhs = lhs.abs();
    let mut rhs = rhs.abs();
    while rhs != 0 {
        let remainder = lhs % rhs;
        lhs = rhs;
        rhs = remainder;
    }
    lhs
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn beat_time_reduces_and_orders_without_float_rounding() {
        let half = BeatTime::new(4, 8).unwrap();
        assert_eq!(half, BeatTime::new(1, 2).unwrap());
        assert_eq!(
            BeatTime::from_decimal_strings("-9223372036854775808", "9223372036854775808").unwrap(),
            BeatTime::new(-1, 1).unwrap()
        );
        assert!(BeatTime::new(-1, 3).unwrap() < BeatTime::ZERO);
        assert!(BeatTime::new(i64::MAX, u64::MAX).unwrap() < BeatTime::ONE);
    }

    #[test]
    fn constant_tempo_rounds_half_frames_to_even() {
        let map = TempoMap::constant(Tempo::new(120, 1).unwrap());
        // At 120 BPM and 1 Hz, one beat is one half frame.
        assert_eq!(map.frame_at(BeatTime::ONE, 1).unwrap(), 0);
        assert_eq!(map.frame_at(BeatTime::new(3, 1).unwrap(), 1).unwrap(), 2);
        assert_eq!(map.frame_at(BeatTime::new(-1, 1).unwrap(), 1).unwrap(), 0);
        assert_eq!(map.frame_at(BeatTime::new(-3, 1).unwrap(), 1).unwrap(), -2);
    }

    #[test]
    fn step_tempo_integrates_then_rounds_once() {
        let map = TempoMap::new(vec![
            TempoPoint {
                at: BeatTime::ZERO,
                tempo: Tempo::new(120, 1).unwrap(),
            },
            TempoPoint {
                at: BeatTime::new(1, 1).unwrap(),
                tempo: Tempo::new(60, 1).unwrap(),
            },
        ])
        .unwrap();
        // 0.5 + 1.0 = 1.5 frames, which rounds to 2 rather than rounding each segment.
        assert_eq!(map.frame_at(BeatTime::new(2, 1).unwrap(), 1).unwrap(), 2);
    }

    #[test]
    fn tempo_points_must_start_at_zero_and_be_strict() {
        let tempo = Tempo::new(120, 1).unwrap();
        assert!(
            TempoMap::new(vec![TempoPoint {
                at: BeatTime::ONE,
                tempo,
            }])
            .is_err()
        );
        assert!(
            TempoMap::new(vec![
                TempoPoint {
                    at: BeatTime::ZERO,
                    tempo,
                },
                TempoPoint {
                    at: BeatTime::ZERO,
                    tempo,
                },
            ])
            .is_err()
        );
    }

    #[test]
    fn meters_walk_fractional_bars_across_changes() {
        let map = MeterMap::new(vec![
            MeterPoint {
                at: BeatTime::ZERO,
                numerator: 4,
                denominator: 4,
            },
            MeterPoint {
                at: BeatTime::new(8, 1).unwrap(),
                numerator: 3,
                denominator: 4,
            },
            MeterPoint {
                at: BeatTime::new(14, 1).unwrap(),
                numerator: 7,
                denominator: 8,
            },
        ])
        .unwrap();
        for (bar, numerator, denominator) in [
            (0, 0, 1),
            (1, 4, 1),
            (2, 8, 1),
            (3, 11, 1),
            (4, 14, 1),
            (5, 35, 2),
            (6, 21, 1),
        ] {
            let beat = BeatTime::new(numerator, denominator).unwrap();
            let bar = BeatTime::new(bar, 1).unwrap();
            assert_eq!(map.beat_at_bar(bar).unwrap(), beat);
            assert_eq!(map.bar_at(beat).unwrap(), bar);
        }
        assert_eq!(map.signature_at_bar(BeatTime::new(0, 1).unwrap()), (4, 4));
        assert_eq!(map.signature_at_bar(BeatTime::new(2, 1).unwrap()), (3, 4));
        assert_eq!(map.signature_at_bar(BeatTime::new(4, 1).unwrap()), (7, 8));
        assert_eq!(
            map.beat_at_bar(BeatTime::new(7, 2).unwrap()).unwrap(),
            BeatTime::new(25, 2).unwrap()
        );
        assert_eq!(
            map.bar_at(BeatTime::new(63, 4).unwrap()).unwrap(),
            BeatTime::new(9, 2).unwrap()
        );
        assert_eq!(
            map.beat_at_bar(BeatTime::new(-1, 2).unwrap()).unwrap(),
            BeatTime::new(-2, 1).unwrap()
        );
    }

    #[test]
    fn meter_changes_require_complete_preceding_bars() {
        let first = MeterPoint {
            at: BeatTime::ZERO,
            numerator: 4,
            denominator: 4,
        };
        for point in [
            MeterPoint {
                at: BeatTime::new(7, 1).unwrap(),
                numerator: 3,
                denominator: 4,
            },
            MeterPoint {
                at: BeatTime::ZERO,
                numerator: 3,
                denominator: 4,
            },
            MeterPoint {
                at: BeatTime::new(-4, 1).unwrap(),
                numerator: 3,
                denominator: 4,
            },
            MeterPoint {
                at: BeatTime::new(8, 1).unwrap(),
                numerator: 0,
                denominator: 4,
            },
            MeterPoint {
                at: BeatTime::new(8, 1).unwrap(),
                numerator: 3,
                denominator: 3,
            },
        ] {
            assert_eq!(
                MeterMap::new(vec![first, point]).unwrap_err().code,
                "INVALID_METER_MAP"
            );
        }
        assert!(MeterMap::new(vec![]).is_err());
        assert!(
            MeterMap::new(vec![MeterPoint {
                at: BeatTime::ONE,
                ..first
            }])
            .is_err()
        );
    }
}
