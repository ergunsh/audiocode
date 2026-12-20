//! Deterministic full-detail spectrum profile: local radix-2 FFT, periodic
//! Hann 4096-frame windows at 2048-frame hops, one-sided Parseval-normalized
//! power, and fixed 20 Hz–20 kHz aggregate metrics.

use super::measurements::{FrequencyBand, Metric, Spectrum, SpectrumBand, UnitValue};
use crate::audio::buffer::DecodedAudio;
use crate::ir::canonical::sha256_prefixed;
use serde::{Deserialize, Serialize};
use std::f64::consts::PI;

pub(crate) const FFT_SIZE: usize = 4096;
pub(crate) const HOP_SIZE: usize = 2048;
const MIN_HZ: f64 = 20.0;
const MAX_HZ: f64 = 20_000.0;
const MAX_CONTRIBUTOR_BYTES: usize = 16 * 1024 * 1024;
const MAX_PHASE_BYTES: usize = 64 * 1024 * 1024;
pub(crate) const CONTRIBUTOR_VERSION: &str = "stereo-periodic-hann4096-hop2048-f64-power-grid-v1";
pub(crate) const PHASE_VERSION: &str = "stereo-periodic-hann4096-hop2048-f64-complex-grid-v1";
pub(crate) const BANDS: [(f64, f64); 10] = [
    (20.0, 60.0),
    (60.0, 120.0),
    (120.0, 250.0),
    (250.0, 500.0),
    (500.0, 1_000.0),
    (1_000.0, 2_000.0),
    (2_000.0, 4_000.0),
    (4_000.0, 8_000.0),
    (8_000.0, 16_000.0),
    (16_000.0, 20_000.0),
];

#[derive(Clone, Copy, Default, Debug)]
struct Complex {
    re: f64,
    im: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ContributorSpectrumReference {
    pub(crate) status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) reason: Option<String>,
    pub(crate) algorithm_version: String,
    pub(crate) fft_size: usize,
    pub(crate) hop_frames: usize,
    pub(crate) first_bin: usize,
    pub(crate) bin_count: usize,
    pub(crate) windows: usize,
    pub(crate) payload_hash: String,
    pub(crate) payload_bytes: usize,
}

pub(crate) struct ContributorSpectrumPayload {
    pub(crate) reference: ContributorSpectrumReference,
    pub(crate) bytes: Vec<u8>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PhaseSpectrumReference {
    pub(crate) status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) reason: Option<String>,
    pub(crate) algorithm_version: String,
    pub(crate) fft_size: usize,
    pub(crate) hop_frames: usize,
    pub(crate) first_bin: usize,
    pub(crate) bin_count: usize,
    pub(crate) windows: usize,
    pub(crate) channels: usize,
    pub(crate) components: usize,
    pub(crate) payload_hash: String,
    pub(crate) payload_bytes: usize,
}

pub(crate) struct PhaseSpectrumPayload {
    pub(crate) reference: PhaseSpectrumReference,
    pub(crate) bytes: Vec<u8>,
}

pub(crate) struct SpectralPayloads {
    pub(crate) contributor: ContributorSpectrumPayload,
    pub(crate) phase: PhaseSpectrumPayload,
}

impl Complex {
    fn norm_sqr(self) -> f64 {
        self.re * self.re + self.im * self.im
    }
}

// Every analysis window uses the same radix-2 stages. Generate each
// stage by the original recurrence once so all bins retain their bits.
fn twiddles() -> &'static [Complex] {
    static TABLE: std::sync::OnceLock<Vec<Complex>> = std::sync::OnceLock::new();
    TABLE.get_or_init(|| {
        let mut table = vec![Complex::default(); FFT_SIZE];
        let mut length = 2;
        while length <= FFT_SIZE {
            let angle = -2.0 * PI / length as f64;
            let step = Complex {
                re: angle.cos(),
                im: angle.sin(),
            };
            let mut value = Complex { re: 1.0, im: 0.0 };
            for entry in &mut table[length / 2..length] {
                *entry = value;
                value = Complex {
                    re: value.re * step.re - value.im * step.im,
                    im: value.re * step.im + value.im * step.re,
                };
            }
            length *= 2;
        }
        table
    })
}

fn fft(values: &mut [Complex]) {
    debug_assert!(values.len().is_power_of_two());
    let mut reversed = 0_usize;
    for index in 1..values.len() {
        let mut bit = values.len() >> 1;
        while reversed & bit != 0 {
            reversed ^= bit;
            bit >>= 1;
        }
        reversed ^= bit;
        if index < reversed {
            values.swap(index, reversed);
        }
    }
    let table = twiddles();
    let mut length = 2;
    while length <= values.len() {
        let stage = &table[length / 2..length];
        for block in values.chunks_exact_mut(length) {
            let (left, right) = block.split_at_mut(length / 2);
            for ((even, odd), twiddle) in left.iter_mut().zip(right).zip(stage) {
                let rotated = Complex {
                    re: odd.re * twiddle.re - odd.im * twiddle.im,
                    im: odd.re * twiddle.im + odd.im * twiddle.re,
                };
                *odd = Complex {
                    re: even.re - rotated.re,
                    im: even.im - rotated.im,
                };
                even.re += rotated.re;
                even.im += rotated.im;
            }
        }
        length *= 2;
    }
}

fn unit(value: f64, unit: &'static str) -> UnitValue {
    UnitValue { unit, value }
}

fn unavailable(reason: &'static str) -> Spectrum {
    Spectrum {
        centroid: Metric::unavailable(reason),
        bands: BANDS
            .iter()
            .map(|&(low, high)| SpectrumBand {
                band: FrequencyBand {
                    kind: "frequency-band",
                    low: unit(low, "hz"),
                    high: unit(high, "hz"),
                },
                energy: Metric::unavailable(reason),
            })
            .collect(),
        tilt_per_octave: Metric::unavailable(reason),
        flatness: Metric::unavailable(reason),
    }
}

fn db_power(power: f64) -> Option<f64> {
    (power > 0.0).then(|| 10.0 * power.log10())
}

pub(crate) fn contributor_bin_extent(sample_rate: u32) -> (usize, usize) {
    let bin_hz = f64::from(sample_rate) / FFT_SIZE as f64;
    let first_bin = (MIN_HZ / bin_hz).ceil() as usize;
    let last_bin = ((MAX_HZ / bin_hz).floor() as usize).min(FFT_SIZE / 2);
    (first_bin, last_bin.saturating_sub(first_bin) + 1)
}

pub(crate) fn spectral_payloads(audio: &DecodedAudio) -> SpectralPayloads {
    let (first_bin, bin_count) = contributor_bin_extent(audio.sample_rate);
    let windows = audio
        .frames()
        .checked_sub(FFT_SIZE)
        .map(|remaining| remaining / HOP_SIZE + 1)
        .unwrap_or(0);
    let payload_bytes = windows
        .checked_mul(bin_count)
        .and_then(|values| values.checked_mul(std::mem::size_of::<f64>()));
    let phase_bytes = payload_bytes.and_then(|bytes| bytes.checked_mul(4));
    if payload_bytes.is_none_or(|bytes| bytes > MAX_CONTRIBUTOR_BYTES)
        || phase_bytes.is_none_or(|bytes| bytes > MAX_PHASE_BYTES)
    {
        return SpectralPayloads {
            contributor: ContributorSpectrumPayload {
                reference: ContributorSpectrumReference {
                    status: "unavailable".to_owned(),
                    reason: Some("resource-limit".to_owned()),
                    algorithm_version: CONTRIBUTOR_VERSION.to_owned(),
                    fft_size: FFT_SIZE,
                    hop_frames: HOP_SIZE,
                    first_bin,
                    bin_count,
                    windows,
                    payload_hash: sha256_prefixed(&[]),
                    payload_bytes: 0,
                },
                bytes: Vec::new(),
            },
            phase: PhaseSpectrumPayload {
                reference: PhaseSpectrumReference {
                    status: "unavailable".to_owned(),
                    reason: Some("resource-limit".to_owned()),
                    algorithm_version: PHASE_VERSION.to_owned(),
                    fft_size: FFT_SIZE,
                    hop_frames: HOP_SIZE,
                    first_bin,
                    bin_count,
                    windows,
                    channels: 2,
                    components: 2,
                    payload_hash: sha256_prefixed(&[]),
                    payload_bytes: 0,
                },
                bytes: Vec::new(),
            },
        };
    }

    let window = (0..FFT_SIZE)
        .map(|index| 0.5 - 0.5 * (2.0 * PI * index as f64 / FFT_SIZE as f64).cos())
        .collect::<Vec<_>>();
    let window_energy = window.iter().map(|value| value * value).sum::<f64>();
    let mut work = vec![Complex::default(); FFT_SIZE];
    let mut contributor_bytes = Vec::with_capacity(payload_bytes.unwrap());
    let mut phase_payload_bytes = Vec::with_capacity(phase_bytes.unwrap());
    for start in (0..windows).map(|window| window * HOP_SIZE) {
        let mut powers = vec![0.0_f64; bin_count];
        let mut coefficients = [
            vec![Complex::default(); bin_count],
            vec![Complex::default(); bin_count],
        ];
        for (samples, channel_coefficients) in
            audio.data.iter().take(2).zip(coefficients.iter_mut())
        {
            for index in 0..FFT_SIZE {
                work[index] = Complex {
                    re: f64::from(samples[start + index]) * window[index],
                    im: 0.0,
                };
            }
            fft(&mut work);
            for ((offset, power), coefficient) in powers
                .iter_mut()
                .enumerate()
                .zip(channel_coefficients.iter_mut())
            {
                let bin = first_bin + offset;
                *coefficient = work[bin];
                let one_sided = if bin == 0 || bin == FFT_SIZE / 2 {
                    1.0
                } else {
                    2.0
                };
                *power +=
                    one_sided * work[bin].norm_sqr() / (FFT_SIZE as f64 * window_energy * 2.0);
            }
        }
        for power in powers {
            contributor_bytes.extend_from_slice(&power.to_le_bytes());
        }
        for (left, right) in coefficients[0].iter().zip(&coefficients[1]) {
            for coefficient in [left, right] {
                phase_payload_bytes.extend_from_slice(&coefficient.re.to_le_bytes());
                phase_payload_bytes.extend_from_slice(&coefficient.im.to_le_bytes());
            }
        }
    }
    SpectralPayloads {
        contributor: ContributorSpectrumPayload {
            reference: ContributorSpectrumReference {
                status: "ok".to_owned(),
                reason: None,
                algorithm_version: CONTRIBUTOR_VERSION.to_owned(),
                fft_size: FFT_SIZE,
                hop_frames: HOP_SIZE,
                first_bin,
                bin_count,
                windows,
                payload_hash: sha256_prefixed(&contributor_bytes),
                payload_bytes: contributor_bytes.len(),
            },
            bytes: contributor_bytes,
        },
        phase: PhaseSpectrumPayload {
            reference: PhaseSpectrumReference {
                status: "ok".to_owned(),
                reason: None,
                algorithm_version: PHASE_VERSION.to_owned(),
                fft_size: FFT_SIZE,
                hop_frames: HOP_SIZE,
                first_bin,
                bin_count,
                windows,
                channels: 2,
                components: 2,
                payload_hash: sha256_prefixed(&phase_payload_bytes),
                payload_bytes: phase_payload_bytes.len(),
            },
            bytes: phase_payload_bytes,
        },
    }
}

#[cfg(test)]
pub(crate) fn contributor_payload(audio: &DecodedAudio) -> ContributorSpectrumPayload {
    spectral_payloads(audio).contributor
}

pub(super) fn measure(audio: &DecodedAudio, silent: bool) -> Spectrum {
    if audio.frames() < FFT_SIZE {
        return unavailable(if silent {
            "silence"
        } else {
            "insufficient-duration"
        });
    }
    let window = (0..FFT_SIZE)
        .map(|index| 0.5 - 0.5 * (2.0 * PI * index as f64 / FFT_SIZE as f64).cos())
        .collect::<Vec<_>>();
    let window_energy = window.iter().map(|value| value * value).sum::<f64>();
    let mut aggregate = vec![0.0_f64; FFT_SIZE / 2 + 1];
    let mut work = vec![Complex::default(); FFT_SIZE];
    let mut windows = 0_usize;
    for start in (0..=audio.frames() - FFT_SIZE).step_by(HOP_SIZE) {
        for channel in 0..2 {
            for index in 0..FFT_SIZE {
                work[index] = Complex {
                    re: f64::from(audio.data[channel][start + index]) * window[index],
                    im: 0.0,
                };
            }
            fft(&mut work);
            for bin in 0..aggregate.len() {
                let one_sided = if bin == 0 || bin == FFT_SIZE / 2 {
                    1.0
                } else {
                    2.0
                };
                aggregate[bin] +=
                    one_sided * work[bin].norm_sqr() / (FFT_SIZE as f64 * window_energy * 2.0);
            }
        }
        windows += 1;
    }
    for power in &mut aggregate {
        *power /= windows as f64;
    }

    let bin_hz = f64::from(audio.sample_rate) / FFT_SIZE as f64;
    let in_range = aggregate
        .iter()
        .enumerate()
        .filter_map(|(bin, &power)| {
            let frequency = bin as f64 * bin_hz;
            (MIN_HZ..=MAX_HZ)
                .contains(&frequency)
                .then_some((frequency, power))
        })
        .collect::<Vec<_>>();
    let total_power = in_range.iter().map(|(_, power)| power).sum::<f64>();
    if total_power <= 0.0 {
        return unavailable("silence");
    }
    let centroid = in_range
        .iter()
        .map(|(frequency, power)| frequency * power)
        .sum::<f64>()
        / total_power;
    let band_powers = BANDS
        .iter()
        .enumerate()
        .map(|(band_index, &(low, high))| {
            in_range
                .iter()
                .filter(|(frequency, _)| {
                    *frequency >= low
                        && if band_index + 1 == BANDS.len() {
                            *frequency <= high
                        } else {
                            *frequency < high
                        }
                })
                .map(|(_, power)| power)
                .sum::<f64>()
        })
        .collect::<Vec<_>>();
    let bands = BANDS
        .iter()
        .zip(&band_powers)
        .map(|(&(low, high), &power)| SpectrumBand {
            band: FrequencyBand {
                kind: "frequency-band",
                low: unit(low, "hz"),
                high: unit(high, "hz"),
            },
            energy: db_power(power)
                .map(|value| Metric::ok(unit(value, "dbfs")))
                .unwrap_or_else(|| Metric::unavailable("silence")),
        })
        .collect();

    let relevant = BANDS
        .iter()
        .zip(&band_powers)
        .filter_map(|(&(low, high), &power)| {
            // Keep FFT round-off and f32 source quantization from turning
            // mathematically empty bands into tilt anchors. This threshold
            // only selects regression points; reported band energies are
            // never clamped to a fabricated floor.
            (power > total_power * 1.0e-12).then_some((
                (low * high).sqrt().log2(),
                10.0 * (power / (high - low)).log10(),
            ))
        })
        .collect::<Vec<_>>();
    let tilt_per_octave = if relevant.len() < 2 {
        Metric::unavailable("zero-variance")
    } else {
        let mean_x = relevant.iter().map(|(x, _)| x).sum::<f64>() / relevant.len() as f64;
        let mean_y = relevant.iter().map(|(_, y)| y).sum::<f64>() / relevant.len() as f64;
        let covariance = relevant
            .iter()
            .map(|(x, y)| (x - mean_x) * (y - mean_y))
            .sum::<f64>();
        let variance = relevant
            .iter()
            .map(|(x, _)| (x - mean_x) * (x - mean_x))
            .sum::<f64>();
        if variance <= 0.0 {
            Metric::unavailable("zero-variance")
        } else {
            Metric::ok(unit(covariance / variance, "db-gain"))
        }
    };

    let arithmetic = total_power / in_range.len() as f64;
    let flatness = if in_range.iter().any(|(_, power)| *power <= 0.0) {
        Metric::ok(unit(0.0, "norm"))
    } else {
        let geometric = (in_range.iter().map(|(_, power)| power.ln()).sum::<f64>()
            / in_range.len() as f64)
            .exp();
        Metric::ok(unit((geometric / arithmetic).clamp(0.0, 1.0), "norm"))
    };
    Spectrum {
        centroid: Metric::ok(unit(centroid, "hz")),
        bands,
        tilt_per_octave,
        flatness,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn direct_dft(input: &[f64]) -> Vec<Complex> {
        (0..input.len())
            .map(|bin| {
                input
                    .iter()
                    .enumerate()
                    .fold(Complex::default(), |sum, (index, value)| {
                        let angle = -2.0 * PI * bin as f64 * index as f64 / input.len() as f64;
                        Complex {
                            re: sum.re + value * angle.cos(),
                            im: sum.im + value * angle.sin(),
                        }
                    })
            })
            .collect()
    }

    fn direct_dft_bin(input: &[f64], bin: usize) -> Complex {
        input
            .iter()
            .enumerate()
            .fold(Complex::default(), |sum, (index, value)| {
                let angle = -2.0 * PI * bin as f64 * index as f64 / input.len() as f64;
                Complex {
                    re: sum.re + value * angle.cos(),
                    im: sum.im + value * angle.sin(),
                }
            })
    }

    fn stereo(left: Vec<f32>, right: Vec<f32>, sample_rate: u32) -> DecodedAudio {
        DecodedAudio {
            channels: 2,
            sample_rate,
            data: vec![left, right],
        }
    }

    fn sine(sample_rate: u32, frequency: f64, amplitude: f64, frames: usize) -> Vec<f32> {
        (0..frames)
            .map(|frame| {
                (amplitude * (2.0 * PI * frequency * frame as f64 / f64::from(sample_rate)).sin())
                    as f32
            })
            .collect()
    }

    fn value(metric: &Metric<UnitValue>) -> f64 {
        metric.value.as_ref().unwrap().value
    }

    #[test]
    fn radix2_fft_matches_an_independent_direct_dft() {
        let input = [0.25, -1.0, 0.5, 0.75, -0.125, 0.0, 0.375, -0.5];
        let expected = direct_dft(&input);
        let mut actual = input
            .iter()
            .map(|value| Complex {
                re: *value,
                im: 0.0,
            })
            .collect::<Vec<_>>();
        fft(&mut actual);
        for (actual, expected) in actual.iter().zip(expected) {
            assert!((actual.re - expected.re).abs() < 1.0e-12);
            assert!((actual.im - expected.im).abs() < 1.0e-12);
        }
    }

    #[test]
    fn bin_tones_map_to_centroid_band_and_parseval_power_at_every_rate() {
        for sample_rate in [44_100, 48_000, 96_000] {
            let bin = 80;
            let frequency = bin as f64 * f64::from(sample_rate) / FFT_SIZE as f64;
            let tone = sine(sample_rate, frequency, 0.5, FFT_SIZE);
            let measured = measure(&stereo(tone.clone(), tone, sample_rate), false);
            assert!((value(&measured.centroid) - frequency).abs() < 1.0e-6);
            let band = measured
                .bands
                .iter()
                .find(|band| frequency >= band.band.low.value && frequency < band.band.high.value)
                .unwrap();
            assert!((value(&band.energy) - 10.0 * (0.5_f64 * 0.5 * 0.5).log10()).abs() < 1.0e-6);
            assert_eq!(measured.tilt_per_octave.reason, Some("zero-variance"));
        }
    }

    #[test]
    fn gain_polarity_channel_order_flatness_and_window_extent_are_pinned() {
        let rate = 48_000;
        let frames = FFT_SIZE + HOP_SIZE;
        let tone = sine(rate, 937.5, 0.5, frames);
        let opposite = tone.iter().map(|sample| -*sample).collect::<Vec<_>>();
        let swapped = measure(&stereo(opposite.clone(), tone.clone(), rate), false);
        let reference = measure(&stereo(tone.clone(), opposite, rate), false);
        assert!((value(&swapped.centroid) - value(&reference.centroid)).abs() < 1.0e-12);
        assert!((value(&swapped.flatness) - value(&reference.flatness)).abs() < 1.0e-12);
        let quiet = tone.iter().map(|sample| *sample * 0.5).collect::<Vec<_>>();
        let quiet = measure(&stereo(quiet.clone(), quiet, rate), false);
        let loud_band = reference
            .bands
            .iter()
            .find(|band| band.band.low.value == 500.0)
            .unwrap();
        let quiet_band = quiet
            .bands
            .iter()
            .find(|band| band.band.low.value == 500.0)
            .unwrap();
        assert!((value(&loud_band.energy) - value(&quiet_band.energy) - 6.0206).abs() < 0.001);
        assert!((value(&quiet.centroid) - value(&reference.centroid)).abs() < 1.0e-9);

        let short = stereo(vec![0.5; FFT_SIZE - 1], vec![0.5; FFT_SIZE - 1], rate);
        assert_eq!(
            measure(&short, false).centroid.reason,
            Some("insufficient-duration")
        );
        let silent = stereo(vec![0.0; FFT_SIZE], vec![0.0; FFT_SIZE], rate);
        assert_eq!(measure(&silent, true).centroid.reason, Some("silence"));
    }

    #[test]
    fn two_tone_centroid_band_ratio_flatness_and_tilt_are_factual() {
        let rate = 48_000;
        let low_frequency = 64.0 * f64::from(rate) / FFT_SIZE as f64;
        let high_frequency = 256.0 * f64::from(rate) / FFT_SIZE as f64;
        let low = sine(rate, low_frequency, 0.5, FFT_SIZE);
        let high = sine(rate, high_frequency, 0.25, FFT_SIZE);
        let mixed = low
            .iter()
            .zip(&high)
            .map(|(low, high)| low + high)
            .collect::<Vec<_>>();
        let measured = measure(&stereo(mixed.clone(), mixed, rate), false);
        let expected_centroid = (low_frequency * 4.0 + high_frequency) / 5.0;
        assert!(
            (value(&measured.centroid) - expected_centroid).abs() < 1.0e-5,
            "actual={} expected={expected_centroid}",
            value(&measured.centroid)
        );
        let low_band = measured
            .bands
            .iter()
            .find(|band| band.band.low.value == 500.0)
            .unwrap();
        let high_band = measured
            .bands
            .iter()
            .find(|band| band.band.low.value == 2_000.0)
            .unwrap();
        assert!((value(&low_band.energy) - value(&high_band.energy) - 6.0206).abs() < 0.001);
        assert!(value(&measured.tilt_per_octave) < 0.0);

        let low = sine(rate, low_frequency, 0.05, FFT_SIZE);
        let high = sine(rate, high_frequency, 0.5, FFT_SIZE);
        let rising = low
            .iter()
            .zip(&high)
            .map(|(low, high)| low + high)
            .collect::<Vec<_>>();
        assert!(
            value(&measure(&stereo(rising.clone(), rising, rate), false).tilt_per_octave) > 0.0
        );

        let mut state = 0x1234_5678_u32;
        let noise = (0..FFT_SIZE * 2)
            .map(|_| {
                state ^= state << 13;
                state ^= state >> 17;
                state ^= state << 5;
                (f64::from(state) / f64::from(u32::MAX) * 2.0 - 1.0) as f32 * 0.25
            })
            .collect::<Vec<_>>();
        let noise_spectrum = measure(&stereo(noise.clone(), noise, rate), false);
        let tone = sine(rate, low_frequency, 0.25, FFT_SIZE * 2);
        let tone_spectrum = measure(&stereo(tone.clone(), tone, rate), false);
        assert!(value(&noise_spectrum.flatness) > value(&tone_spectrum.flatness) * 100.0);
    }

    #[test]
    fn only_complete_windows_at_exact_hops_contribute() {
        let rate = 48_000;
        let low_frequency = 64.0 * f64::from(rate) / FFT_SIZE as f64;
        let high_frequency = 256.0 * f64::from(rate) / FFT_SIZE as f64;
        let first = sine(rate, low_frequency, 0.5, FFT_SIZE);
        let mut incomplete = first.clone();
        incomplete.extend(sine(rate, high_frequency, 0.5, HOP_SIZE - 1));
        let first_measurement = measure(&stereo(first.clone(), first, rate), false);
        let incomplete_measurement = measure(&stereo(incomplete.clone(), incomplete, rate), false);
        assert!(
            (value(&first_measurement.centroid) - value(&incomplete_measurement.centroid)).abs()
                < 1.0e-12
        );

        let mut complete = sine(rate, low_frequency, 0.5, FFT_SIZE);
        complete.extend(sine(rate, high_frequency, 0.5, HOP_SIZE));
        let complete_measurement = measure(&stereo(complete.clone(), complete, rate), false);
        assert!(value(&complete_measurement.centroid) > value(&first_measurement.centroid));
    }

    #[test]
    fn contributor_payload_pins_grid_shape_hash_power_and_peak_bins() {
        let rate = 48_000;
        let bin = 80;
        let frequency = bin as f64 * f64::from(rate) / FFT_SIZE as f64;
        let tone = sine(rate, frequency, 0.5, FFT_SIZE + HOP_SIZE);
        let payload = contributor_payload(&stereo(tone.clone(), tone, rate));
        assert_eq!(payload.reference.status, "ok");
        assert_eq!(payload.reference.reason, None);
        assert_eq!(payload.reference.algorithm_version, CONTRIBUTOR_VERSION);
        assert_eq!(payload.reference.fft_size, FFT_SIZE);
        assert_eq!(payload.reference.hop_frames, HOP_SIZE);
        assert_eq!(payload.reference.windows, 2);
        assert_eq!(payload.reference.payload_bytes, payload.bytes.len());
        assert_eq!(
            payload.reference.payload_hash,
            sha256_prefixed(&payload.bytes)
        );

        for window in 0..payload.reference.windows {
            let powers = (0..payload.reference.bin_count)
                .map(|offset| {
                    let index = (window * payload.reference.bin_count + offset) * 8;
                    f64::from_le_bytes(payload.bytes[index..index + 8].try_into().unwrap())
                })
                .collect::<Vec<_>>();
            let peak_offset = powers
                .iter()
                .enumerate()
                .max_by(|left, right| left.1.total_cmp(right.1))
                .unwrap()
                .0;
            assert_eq!(payload.reference.first_bin + peak_offset, bin);
            assert!((powers.iter().sum::<f64>() - 0.125).abs() < 1.0e-7);
        }
    }

    #[test]
    fn phase_payload_matches_independent_complex_dft_at_every_rate() {
        for rate in [44_100, 48_000, 96_000] {
            let bin = 80;
            let frequency = bin as f64 * f64::from(rate) / FFT_SIZE as f64;
            let sine = sine(rate, frequency, 0.5, FFT_SIZE);
            let cosine = (0..FFT_SIZE)
                .map(|frame| {
                    (0.5 * (2.0 * PI * frequency * frame as f64 / f64::from(rate)).cos()) as f32
                })
                .collect::<Vec<_>>();
            let payloads = spectral_payloads(&stereo(sine.clone(), cosine.clone(), rate));
            let phase = payloads.phase;
            assert_eq!(phase.reference.status, "ok");
            assert_eq!(phase.reference.algorithm_version, PHASE_VERSION);
            assert_eq!(phase.reference.channels, 2);
            assert_eq!(phase.reference.components, 2);
            assert_eq!(phase.reference.payload_hash, sha256_prefixed(&phase.bytes));
            let hann = (0..FFT_SIZE)
                .map(|index| 0.5 - 0.5 * (2.0 * PI * index as f64 / FFT_SIZE as f64).cos())
                .collect::<Vec<_>>();
            for (channel, samples) in [sine, cosine].iter().enumerate() {
                let windowed = samples
                    .iter()
                    .zip(&hann)
                    .map(|(sample, window)| f64::from(*sample) * window)
                    .collect::<Vec<_>>();
                let expected = direct_dft_bin(&windowed, bin);
                let offset = bin - phase.reference.first_bin;
                let index = ((offset * 2 + channel) * 2) * 8;
                let actual_re =
                    f64::from_le_bytes(phase.bytes[index..index + 8].try_into().unwrap());
                let actual_im =
                    f64::from_le_bytes(phase.bytes[index + 8..index + 16].try_into().unwrap());
                assert!((actual_re - expected.re).abs() < 1.0e-8);
                assert!((actual_im - expected.im).abs() < 1.0e-8);
            }
        }
    }

    #[test]
    fn contributor_payload_uses_typed_empty_and_resource_limited_shapes() {
        let rate = 48_000;
        let short = contributor_payload(&stereo(
            vec![0.0; FFT_SIZE - 1],
            vec![0.0; FFT_SIZE - 1],
            rate,
        ));
        assert_eq!(short.reference.status, "ok");
        assert_eq!(short.reference.windows, 0);
        assert!(short.bytes.is_empty());
        assert_eq!(short.reference.payload_hash, sha256_prefixed(&[]));

        let bin_hz = f64::from(rate) / FFT_SIZE as f64;
        let first_bin = (MIN_HZ / bin_hz).ceil() as usize;
        let last_bin = ((MAX_HZ / bin_hz).floor() as usize).min(FFT_SIZE / 2);
        let bin_count = last_bin - first_bin + 1;
        let windows = MAX_CONTRIBUTOR_BYTES / (bin_count * 8) + 1;
        let frames = FFT_SIZE + (windows - 1) * HOP_SIZE;
        let limited = contributor_payload(&stereo(vec![0.0; frames], vec![0.0; frames], rate));
        assert_eq!(limited.reference.status, "unavailable");
        assert_eq!(limited.reference.reason.as_deref(), Some("resource-limit"));
        assert_eq!(limited.reference.windows, windows);
        assert_eq!(limited.reference.payload_bytes, 0);
        assert!(limited.bytes.is_empty());
    }
}
