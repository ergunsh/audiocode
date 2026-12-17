//! Random-access playback coordinates. A voice retains only its integer age;
//! neither phase nor natural extent accumulates floating-point rounding error.

use crate::audio::resample::PhaseKernel;
use crate::error::{EngineError, Result};
use std::collections::BTreeMap;
use std::sync::Arc;

fn resource(message: &str) -> EngineError {
    EngineError::new("RESOURCE_LIMIT", message)
}

fn gcd(mut a: u128, mut b: u128) -> u128 {
    while b != 0 {
        (a, b) = (b, a % b);
    }
    a
}

fn positive_parts(value: f32) -> Result<(u128, i32)> {
    if !value.is_finite() || value <= 0.0 {
        return Err(EngineError::new(
            "INVALID_INSTRUMENT",
            "sample note and root frequencies must be finite and positive",
        ));
    }
    let bits = value.to_bits();
    let exponent = ((bits >> 23) & 255) as i32;
    let fraction = u128::from(bits & 0x7fffff);
    Ok(if exponent == 0 {
        (fraction, -149)
    } else {
        ((1 << 23) | fraction, exponent - 127 - 23)
    })
}

/// Exact source frames per output frame, including the actual f32 note/root
/// frequencies used by the voice binding. Equal roots retain exact SRC ratios.
#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub(crate) struct PlaybackRate {
    numerator: u128,
    denominator: u128,
}

impl PlaybackRate {
    pub(crate) fn new(source_rate: u32, target_rate: u32, note: f32, root: f32) -> Result<Self> {
        if source_rate == 0 || target_rate == 0 {
            return Err(EngineError::new(
                "INVALID_ASSET",
                "sample rates must be nonzero",
            ));
        }
        let (note, note_exponent) = positive_parts(note)?;
        let (root, root_exponent) = positive_parts(root)?;
        let mut numerator = note * u128::from(source_rate);
        let mut denominator = root * u128::from(target_rate);
        let common = gcd(numerator, denominator);
        numerator /= common;
        denominator /= common;
        let shift = note_exponent - root_exponent;
        if shift > 0 {
            let cancel = denominator.trailing_zeros().min(shift as u32);
            denominator >>= cancel;
            numerator = 1_u128
                .checked_shl(shift as u32 - cancel)
                .and_then(|factor| numerator.checked_mul(factor))
                .ok_or_else(|| resource("sample playback rate exceeds exact coordinate limits"))?;
        } else if shift < 0 {
            let cancel = numerator.trailing_zeros().min((-shift) as u32);
            numerator >>= cancel;
            denominator = 1_u128
                .checked_shl((-shift) as u32 - cancel)
                .and_then(|factor| denominator.checked_mul(factor))
                .ok_or_else(|| resource("sample playback rate exceeds exact coordinate limits"))?;
        }
        Ok(Self {
            numerator,
            denominator,
        })
    }

    pub(crate) fn frames(self, source_frames: usize) -> Result<usize> {
        if source_frames == 0 {
            return Ok(0);
        }
        let extent = (source_frames as u128)
            .checked_mul(self.denominator)
            .and_then(|value| value.checked_add(self.numerator / 2))
            .ok_or_else(|| resource("sample playback extent exceeds exact coordinate limits"))?;
        usize::try_from((extent / self.numerator).max(1))
            .map_err(|_| resource("sample playback extent exceeds addressable frames"))
    }

    fn position(self, frame: usize) -> Result<(usize, u128)> {
        let position = (frame as u128)
            .checked_mul(self.numerator)
            .ok_or_else(|| resource("sample playback position exceeds exact coordinate limits"))?;
        let base = usize::try_from(position / self.denominator)
            .map_err(|_| resource("sample playback position exceeds addressable frames"))?;
        Ok((base, position % self.denominator))
    }

    pub(crate) fn kernel_bytes_bound(self) -> Result<usize> {
        PhaseKernel::ratio_bytes_bound(self.numerator, self.denominator)
    }
}

/// Prepared once and shared across all voices with this rate. No coefficient
/// allocation or asset conversion occurs at NoteOn or during block rendering.
pub(crate) struct PlaybackKernel {
    rate: PlaybackRate,
    sinc: Option<Arc<PhaseKernel>>,
}

const MAX_KERNEL_BYTES: usize = 64 * 1024 * 1024;
// Include the rate Arc and space for the two ordered indexes. Table storage
// (including its Arc counters) is charged separately by ratio_bytes_bound.
const RATE_BYTES: usize = size_of::<PlaybackKernel>() + 2 * size_of::<usize>() + 256;

#[derive(Default)]
pub(crate) struct KernelCache {
    rates: BTreeMap<(PlaybackRate, bool), Arc<PlaybackKernel>>,
    tables: BTreeMap<(u64, usize), (Arc<PhaseKernel>, usize)>,
    bytes: usize,
}

impl KernelCache {
    pub(crate) fn bytes(&self) -> usize {
        self.bytes
    }

    #[cfg(test)]
    pub(crate) fn get(&mut self, rate: PlaybackRate, sinc: bool) -> Result<Arc<PlaybackKernel>> {
        self.get_checked(rate, sinc, |_| Ok(()))
    }

    pub(crate) fn get_checked(
        &mut self,
        rate: PlaybackRate,
        sinc: bool,
        admit: impl FnOnce(usize) -> Result<()>,
    ) -> Result<Arc<PlaybackKernel>> {
        if let Some(kernel) = self.rates.get(&(rate, sinc)) {
            return Ok(kernel.clone());
        }
        // Validate every exact coordinate, even when the coefficient builder
        // has already run for this scale and phase count at a different rate.
        let table_bytes = if sinc { rate.kernel_bytes_bound()? } else { 0 };
        let key =
            (table_bytes != 0).then(|| PhaseKernel::ratio_key(rate.numerator, rate.denominator));
        let shared = key.and_then(|key| self.tables.get(&key));
        let charge = RATE_BYTES + if shared.is_some() { 0 } else { table_bytes };
        let total = self
            .bytes
            .checked_add(charge)
            .filter(|&bytes| bytes <= MAX_KERNEL_BYTES)
            .ok_or_else(|| EngineError {
                code: "RESOURCE_LIMIT",
                message: "prepared sample kernels exceed 64 MiB".into(),
                details: Some(serde_json::json!({
                    "reason": "sample-kernel-limit", "reservedBytes": self.bytes,
                    "requestedBytes": charge, "limitBytes": MAX_KERNEL_BYTES,
                    "rates": self.rates.len(), "tables": self.tables.len(),
                })),
            })?;
        admit(total)?;
        let phases = match (key, shared) {
            (None, _) => None,
            (_, Some((table, _))) => Some(table.clone()),
            (Some(key), None) => {
                let table = Arc::new(PhaseKernel::from_ratio(rate.numerator, rate.denominator)?);
                self.tables.insert(key, (table.clone(), table_bytes));
                Some(table)
            }
        };
        let kernel = Arc::new(PlaybackKernel { rate, sinc: phases });
        self.rates.insert((rate, sinc), kernel.clone());
        self.bytes = total;
        Ok(kernel)
    }

    pub(crate) fn retire_unreferenced(&mut self) -> Result<usize> {
        // Drop rate owners first. A table survives until its last rate retires,
        // regardless of the order in which active and candidate plans finish.
        let before = self.rates.len();
        self.rates.retain(|_, kernel| Arc::strong_count(kernel) > 1);
        let mut released = (before - self.rates.len()) * RATE_BYTES;
        self.tables.retain(|_, (table, bytes)| {
            if Arc::strong_count(table) > 1 {
                return true;
            }
            released += *bytes;
            false
        });
        self.bytes = self.bytes.checked_sub(released).ok_or_else(|| {
            EngineError::new("INVALID_ASSET", "retired kernels exceed their reservation")
        })?;
        Ok(released)
    }
}

impl PlaybackKernel {
    #[cfg(test)]
    pub(crate) fn new(rate: PlaybackRate, sinc: bool) -> Result<Self> {
        let sinc = if sinc && rate.numerator != rate.denominator {
            Some(Arc::new(PhaseKernel::from_ratio(
                rate.numerator,
                rate.denominator,
            )?))
        } else {
            None
        };
        Ok(Self { rate, sinc })
    }

    /// Admission validates the largest coordinate; every smaller age is then
    /// safe to evaluate without a fallible operation in the inner sample loop.
    pub(crate) fn admit(&self, source_frames: usize) -> Result<usize> {
        let frames = self.rate.frames(source_frames)?;
        if frames > 0 {
            self.rate.position(frames - 1)?;
        }
        Ok(frames)
    }

    pub(crate) fn admit_output_frames(&self, frames: usize) -> Result<()> {
        if frames > 0 {
            let (base, _) = self.rate.position(frames - 1)?;
            let padding = self
                .sinc
                .as_ref()
                .map_or(1, |kernel| kernel.index_padding());
            base.checked_add(padding).ok_or_else(|| {
                resource("sample loop filter coordinates exceed addressable frames")
            })?;
        }
        Ok(())
    }

    pub(crate) fn sample_region(
        &self,
        input: &[f32],
        age: usize,
        region: &crate::audio::sample_region::SampleRegion,
    ) -> f32 {
        if !region.is_looped() {
            return self.sample(region.input(input), age);
        }
        if self.rate.numerator == self.rate.denominator {
            return region.sample(input, age);
        }
        let position = age as u128 * self.rate.numerator;
        let base = (position / self.rate.denominator) as usize;
        let remainder = position % self.rate.denominator;
        if let Some(kernel) = &self.sinc {
            kernel.sample_ratio_mapped(base, remainder, self.rate.denominator, |index| {
                region.sample(input, index)
            })
        } else {
            let left = f64::from(region.sample(input, base));
            let right = f64::from(region.sample(input, base + 1));
            (left + (right - left) * (remainder as f64 / self.rate.denominator as f64)) as f32
        }
    }

    pub(crate) fn sample(&self, input: &[f32], age: usize) -> f32 {
        if input.is_empty() {
            return 0.0;
        }
        if self.rate.numerator == self.rate.denominator {
            return input[age.min(input.len() - 1)];
        }
        // The immutable source/rate pair and its finite extent are admitted
        // before the program starts. Restored ages are independently checked.
        let position = age as u128 * self.rate.numerator;
        let base = (position / self.rate.denominator) as usize;
        let remainder = position % self.rate.denominator;
        if let Some(kernel) = &self.sinc {
            kernel.sample_ratio(input, base, remainder, self.rate.denominator)
        } else {
            let left = f64::from(input[base.min(input.len() - 1)]);
            let right = f64::from(input[base.saturating_add(1).min(input.len() - 1)]);
            (left + (right - left) * (remainder as f64 / self.rate.denominator as f64)) as f32
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_phase_tables_preserve_rate_coordinates_and_independent_pcm_bits() {
        let first_rate = PlaybackRate {
            numerator: 2000,
            denominator: 3001,
        };
        let mut cache = KernelCache::default();
        let first = cache.get(first_rate, true).unwrap();
        let input = (0..257)
            .map(|i| (i as f32 * 0.173).sin() * 0.7)
            .collect::<Vec<_>>();
        for rate in [
            PlaybackRate {
                numerator: 2300,
                denominator: 3101,
            },
            PlaybackRate {
                numerator: 3500,
                denominator: 3101,
            },
            PlaybackRate {
                numerator: 147,
                denominator: 160,
            },
        ] {
            let shared = cache.get(rate, true).unwrap();
            let independent = PlaybackKernel::new(rate, true).unwrap();
            let should_share = rate.numerator == 2300;
            assert_eq!(
                Arc::ptr_eq(shared.sinc.as_ref().unwrap(), first.sinc.as_ref().unwrap()),
                should_share
            );
            assert_eq!(
                shared.admit(input.len()).unwrap(),
                independent.admit(input.len()).unwrap()
            );
            for frame in 0..shared.admit(input.len()).unwrap() {
                assert_eq!(
                    shared.sample(&input, frame).to_bits(),
                    independent.sample(&input, frame).to_bits()
                );
            }
        }
        let invalid = PlaybackRate {
            numerator: 1,
            denominator: u128::MAX,
        };
        assert!(cache.get(invalid, true).is_err());
    }

    #[test]
    fn coefficient_reservations_follow_last_live_rate_and_refuse_before_allocation() {
        let mut cache = KernelCache::default();
        let rate = |n| PlaybackRate {
            numerator: n,
            denominator: 3001,
        };
        let table = rate(1500).kernel_bytes_bound().unwrap();
        let active = cache.get(rate(1500), true).unwrap();
        let candidates: Vec<_> = (1501..1601)
            .map(|n| cache.get(rate(n), true).unwrap())
            .collect();
        assert_eq!(cache.tables.len(), 1);
        assert_eq!(cache.bytes(), table + 101 * RATE_BYTES);
        drop(active);
        assert_eq!(cache.retire_unreferenced().unwrap(), RATE_BYTES);
        assert_eq!(cache.bytes(), table + 100 * RATE_BYTES);
        let reused = cache.get(rate(1500), true).unwrap();
        assert!(Arc::ptr_eq(
            reused.sinc.as_ref().unwrap(),
            candidates[0].sinc.as_ref().unwrap()
        ));
        drop(candidates);
        assert_eq!(cache.retire_unreferenced().unwrap(), 100 * RATE_BYTES);
        drop(reused);
        assert_eq!(cache.retire_unreferenced().unwrap(), table + RATE_BYTES);
        assert_eq!(cache.bytes(), 0);
        assert!(cache.tables.is_empty());

        cache.bytes = MAX_KERNEL_BYTES - table - RATE_BYTES;
        let last = cache.get(rate(1500), true).unwrap();
        assert_eq!(cache.bytes(), MAX_KERNEL_BYTES);
        for n in [1501, 3500] {
            let error = cache.get(rate(n), true).err().unwrap();
            assert_eq!(error.code, "RESOURCE_LIMIT");
            assert_eq!(error.details.unwrap()["reason"], "sample-kernel-limit");
            assert_eq!(cache.bytes(), MAX_KERNEL_BYTES);
            assert_eq!((cache.rates.len(), cache.tables.len()), (1, 1));
        }
        assert!(Arc::ptr_eq(&last, &cache.get(rate(1500), true).unwrap()));
    }

    #[test]
    fn exact_rates_positions_and_octaves_match_integer_references() {
        let rates = [
            8000, 11025, 22050, 32000, 44100, 48000, 88200, 96000, 192000, 384000,
        ];
        for source in rates {
            for target in rates {
                let rate = PlaybackRate::new(source, target, 440.0, 440.0).unwrap();
                for frames in [0_usize, 1, 2, 3, 17, 127, 799, 800, 801, 4096, 1_000_003] {
                    let expected = if frames == 0 {
                        0
                    } else {
                        ((frames as u128 * u128::from(target) + u128::from(source) / 2)
                            / u128::from(source))
                        .max(1) as usize
                    };
                    assert_eq!(rate.frames(frames).unwrap(), expected);
                }
                for frame in [0_usize, 1, 2, 127, 511, 799, 800, 801, 8191, 1_000_003] {
                    let (base, remainder) = rate.position(frame).unwrap();
                    let original = frame as u128 * u128::from(source);
                    assert_eq!(base, (original / u128::from(target)) as usize);
                    assert_eq!(
                        remainder * u128::from(target),
                        (original % u128::from(target)) * rate.denominator
                    );
                }
                for octave in -8_i32..=8 {
                    let rate = PlaybackRate::new(source, target, 440.0 * 2_f32.powi(octave), 440.0)
                        .unwrap();
                    let numerator = u128::from(source) * if octave >= 0 { 1 << octave } else { 1 };
                    let denominator =
                        u128::from(target) * if octave < 0 { 1 << (-octave) } else { 1 };
                    assert_eq!(rate.numerator * denominator, rate.denominator * numerator);
                }
            }
        }
    }

    #[test]
    fn invalid_frequencies_and_unrepresentable_extents_refuse_structurally() {
        for bad in [0.0, -1.0, f32::NAN, f32::INFINITY] {
            assert_eq!(
                PlaybackRate::new(48000, 48000, bad, 440.0)
                    .unwrap_err()
                    .code,
                "INVALID_INSTRUMENT"
            );
            assert_eq!(
                PlaybackRate::new(48000, 48000, 440.0, bad)
                    .unwrap_err()
                    .code,
                "INVALID_INSTRUMENT"
            );
        }
        let tiny = f32::from_bits(1);
        assert_eq!(
            PlaybackRate::new(48000, 48000, tiny, tiny).unwrap(),
            PlaybackRate {
                numerator: 1,
                denominator: 1
            }
        );
        for (note, root) in [(tiny, f32::MAX), (f32::MAX, tiny)] {
            assert_eq!(
                PlaybackRate::new(48000, 48000, note, root)
                    .unwrap_err()
                    .code,
                "RESOURCE_LIMIT"
            );
        }
        let rate = PlaybackRate::new(48000, 48000, 1.0, 2_f32.powi(100)).unwrap();
        assert_eq!(rate.frames(usize::MAX).unwrap_err().code, "RESOURCE_LIMIT");
    }

    #[test]
    fn bypass_preserves_bits_and_linear_matches_two_sample_reference() {
        let samples = [-0.0, f32::MIN_POSITIVE, 0.12345678, -0.75, 0.25];
        for sinc in [false, true] {
            let kernel =
                PlaybackKernel::new(PlaybackRate::new(48000, 48000, 440.0, 440.0).unwrap(), sinc)
                    .unwrap();
            assert_eq!(kernel.admit(samples.len()).unwrap(), samples.len());
            for (age, expected) in samples.iter().enumerate() {
                assert_eq!(kernel.sample(&samples, age).to_bits(), expected.to_bits());
            }
            assert_eq!(kernel.admit(0).unwrap(), 0);
            assert_eq!(kernel.sample(&[], 0), 0.0);
        }
        for (numerator, denominator) in [(1, 2), (2, 1), (147, 160)] {
            let kernel = PlaybackKernel::new(
                PlaybackRate {
                    numerator,
                    denominator,
                },
                false,
            )
            .unwrap();
            for age in 0..kernel.admit(samples.len()).unwrap() {
                let position = age as f64 * numerator as f64 / denominator as f64;
                let base = position.floor() as usize;
                let left = f64::from(samples[base.min(samples.len() - 1)]);
                let right = f64::from(samples[(base + 1).min(samples.len() - 1)]);
                assert_eq!(
                    kernel.sample(&samples, age),
                    (left + (right - left) * position.fract()) as f32
                );
            }
        }
    }

    #[test]
    fn unit_pitch_matches_asset_conversion_and_pitched_sinc_rejects_aliases() {
        use crate::audio::buffer::DecodedAudio;
        for source_rate in [44100, 48000, 96000] {
            for target_rate in [44100, 48000, 96000] {
                let input = (0..1025)
                    .map(|frame| {
                        (0.25 * (frame as f64 * 0.371).sin() + 0.125 * (frame as f64 * 0.127).cos())
                            as f32
                    })
                    .collect::<Vec<_>>();
                let audio = DecodedAudio {
                    channels: 1,
                    sample_rate: source_rate,
                    data: vec![input.clone()],
                };
                let converted = crate::audio::resample::resample(&audio, target_rate).unwrap();
                let rate = PlaybackRate::new(source_rate, target_rate, 440.0, 440.0).unwrap();
                let kernel = PlaybackKernel::new(rate, true).unwrap();
                assert_eq!(kernel.admit(input.len()).unwrap(), converted.frames());
                for age in 0..converted.frames() {
                    assert_eq!(
                        kernel.sample(&input, age).to_bits(),
                        converted.data[0][age].to_bits(),
                        "{source_rate}/{target_rate}/{age}"
                    );
                }
            }
        }
        let input = (0..8192)
            .map(|frame| (0.25 * (std::f64::consts::TAU * 0.3 * frame as f64).sin()) as f32)
            .collect::<Vec<_>>();
        let rate = PlaybackRate::new(48000, 48000, 880.0, 440.0).unwrap();
        let kernel = PlaybackKernel::new(rate, true).unwrap();
        let frames = kernel.admit(input.len()).unwrap();
        let energy: f64 = (256..frames - 256)
            .map(|age| f64::from(kernel.sample(&input, age)).powi(2))
            .sum();
        let residual_db =
            10.0 * (energy / (frames - 512) as f64 / (0.25_f64.powi(2) / 2.0)).log10();
        assert!(residual_db <= -80.0, "pitched stopband: {residual_db} dB");
        assert!(rate.kernel_bytes_bound().unwrap() < 32 * 1024 * 1024);
    }

    #[test]
    fn original_rate_pitch_down_retains_above_destination_nyquist_content() {
        // A 30 kHz source at 96 kHz becomes 15 kHz when played an octave down
        // at 48 kHz. Converting to 48 kHz before pitching would erase it.
        let input = (0..8192)
            .map(|frame| {
                (0.25 * (std::f64::consts::TAU * 30000.0 / 96000.0 * frame as f64).sin()) as f32
            })
            .collect::<Vec<_>>();
        let rate = PlaybackRate::new(96000, 48000, 220.0, 440.0).unwrap();
        let kernel = PlaybackKernel::new(rate, true).unwrap();
        assert_eq!(kernel.admit(input.len()).unwrap(), input.len());
        let mut power = 0.0;
        for (age, &expected) in input.iter().enumerate() {
            let actual = kernel.sample(&input, age);
            assert_eq!(actual.to_bits(), expected.to_bits());
            power += f64::from(actual).powi(2);
        }
        assert!((power / input.len() as f64 - 0.25_f64.powi(2) / 2.0).abs() < 1e-8);
    }
}
