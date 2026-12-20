//! Versioned immutable-asset conversion. A symmetric windowed-sinc kernel
//! reads held source endpoints at an exact rational output-frame coordinate.
//! Preparation compensates the FIR delay; no render-time history or extra tail
//! is introduced. Later rate-controlled players can reuse the phase kernel.

use super::buffer::DecodedAudio;
use crate::error::{EngineError, Result};
use std::f64::consts::PI;
use std::sync::{OnceLock, mpsc};

pub(crate) const RESAMPLER_VERSION: &str = "kaiser-sinc-radius64-beta12-v1";
const MAX_TABLE_BYTES: usize = 32 * 1024 * 1024;
const MAX_CONVERTED_BYTES: usize = 512 * 1024 * 1024;
const INTERPOLATED_PHASES: usize = 1024;

fn resource(message: &str) -> EngineError {
    EngineError::new("RESOURCE_LIMIT", message)
}

fn bessel_i0(x: f64) -> f64 {
    let mut term = 1.0;
    let mut sum = 1.0;
    for k in 1..=64 {
        term *= (x / (2.0 * f64::from(k))).powi(2);
        sum += term;
        if term < sum * 1e-17 {
            break;
        }
    }
    sum
}

fn gcd(mut a: u32, mut b: u32) -> u32 {
    while b != 0 {
        (a, b) = (b, a % b);
    }
    a
}

/// Exact rational phases for ordinary audio rates; a bounded interpolated
/// table for coprime/unusual rates. Coefficients are shared by both channels.
pub(crate) struct PhaseKernel {
    radius: usize,
    phases: Vec<Vec<f64>>,
    phase_count: usize,
    exact: bool,
}

struct PhaseJob {
    radius: usize,
    count: usize,
    phase_count: usize,
    cutoff: f64,
    denominator: f64,
    start: usize,
    end: usize,
    result: mpsc::SyncSender<Vec<Vec<f64>>>,
}

// Two process-lifetime helpers compute only immutable FIR coefficients. They
// never receive project audio, events or transport state. One queued descriptor
// per helper bounds the pool; seeks never create workers or prerender history.
fn coefficient_workers() -> Result<&'static [mpsc::SyncSender<PhaseJob>]> {
    static WORKERS: OnceLock<std::result::Result<Vec<mpsc::SyncSender<PhaseJob>>, String>> =
        OnceLock::new();
    WORKERS
        .get_or_init(|| {
            (0..2)
                .map(|index| {
                    let (sender, receiver) = mpsc::sync_channel::<PhaseJob>(1);
                    std::thread::Builder::new()
                        .name(format!("audio-coefficients-{index}"))
                        .spawn(move || {
                            while let Ok(job) = receiver.recv() {
                                let phases = phase_rows(
                                    job.radius,
                                    job.count,
                                    job.phase_count,
                                    job.cutoff,
                                    job.denominator,
                                    job.start,
                                    job.end,
                                );
                                let _ = job.result.send(phases);
                            }
                        })
                        .map_err(|error| error.to_string())?;
                    Ok(sender)
                })
                .collect()
        })
        .as_deref()
        .map_err(|reason| {
            EngineError::new(
                "RESOURCE_LIMIT",
                format!("coefficient workers unavailable: {reason}"),
            )
        })
}

#[allow(clippy::too_many_arguments)]
fn phase_rows(
    radius: usize,
    count: usize,
    phase_count: usize,
    cutoff: f64,
    denominator: f64,
    start: usize,
    end: usize,
) -> Vec<Vec<f64>> {
    let mut phases = Vec::with_capacity(end - start);
    for phase in start..end {
        let fraction = phase as f64 / phase_count as f64;
        let mut weights = Vec::with_capacity(count);
        for tap in 0..count {
            let distance = tap as f64 - radius as f64 - fraction;
            let weight = if distance.abs() > radius as f64 {
                0.0
            } else {
                let window =
                    bessel_i0(12.0 * (1.0 - (distance / radius as f64).powi(2)).max(0.0).sqrt())
                        / denominator;
                let sinc = if distance == 0.0 {
                    2.0 * cutoff
                } else {
                    (2.0 * PI * cutoff * distance).sin() / (PI * distance)
                };
                window * sinc
            };
            weights.push(weight);
        }
        // Fixed FIR DC gain, independent of signal content.
        let sum: f64 = weights.iter().sum();
        for weight in &mut weights {
            *weight /= sum;
        }
        phases.push(weights);
    }
    phases
}

impl PhaseKernel {
    fn new(source_rate: u32, target_rate: u32) -> Result<Self> {
        let scale = (f64::from(target_rate) / f64::from(source_rate)).min(1.0);
        let rational_phases = (target_rate / gcd(source_rate, target_rate)) as usize;
        Self::build(scale, rational_phases)
    }

    fn build(scale: f64, rational_phases: usize) -> Result<Self> {
        let radius = (64.0 / scale).ceil() as usize;
        let count = radius
            .checked_mul(2)
            .and_then(|n| n.checked_add(2))
            .ok_or_else(|| resource("resampling kernel is too large"))?;
        let exact = rational_phases <= INTERPOLATED_PHASES;
        let phase_count = rational_phases.min(INTERPOLATED_PHASES);
        let entries = if exact { phase_count } else { phase_count + 1 };
        let bytes = count.checked_mul(entries).and_then(|n| n.checked_mul(8));
        if bytes.is_none_or(|n| n > MAX_TABLE_BYTES) {
            return Err(resource("resampling kernel exceeds 32 MiB"));
        }
        let cutoff = 0.475 * scale;
        let denominator = bessel_i0(12.0);
        let phases = if entries >= 64 {
            let workers = coefficient_workers()?;
            let stride = entries.div_ceil(workers.len() + 1);
            let mut results = Vec::with_capacity(workers.len());
            for (index, worker) in workers.iter().enumerate() {
                let (result, receiver) = mpsc::sync_channel(1);
                worker
                    .send(PhaseJob {
                        radius,
                        count,
                        phase_count,
                        cutoff,
                        denominator,
                        start: index * stride,
                        end: ((index + 1) * stride).min(entries),
                        result,
                    })
                    .map_err(|_| {
                        EngineError::new("RESOURCE_LIMIT", "coefficient worker stopped")
                    })?;
                results.push(receiver);
            }
            let last = phase_rows(
                radius,
                count,
                phase_count,
                cutoff,
                denominator,
                workers.len() * stride,
                entries,
            );
            let mut phases = Vec::with_capacity(entries);
            for receiver in results {
                phases.extend(receiver.recv().map_err(|_| {
                    EngineError::new("RESOURCE_LIMIT", "coefficient preparation failed")
                })?);
            }
            phases.extend(last);
            phases
        } else {
            phase_rows(radius, count, phase_count, cutoff, denominator, 0, entries)
        };
        Ok(Self {
            radius,
            phases,
            phase_count,
            exact,
        })
    }

    pub(crate) fn ratio_bytes_bound(numerator: u128, denominator: u128) -> Result<usize> {
        if numerator == 0 || denominator == 0 {
            return Err(EngineError::new(
                "INVALID_INSTRUMENT",
                "sample playback rate must be positive",
            ));
        }
        denominator
            .checked_mul(INTERPOLATED_PHASES as u128)
            .ok_or_else(|| resource("sample phase exceeds exact coordinate limits"))?;
        if numerator == denominator {
            return Ok(0);
        }
        let scale = (denominator as f64 / numerator as f64).min(1.0);
        let radius = (64.0 / scale).ceil() as usize;
        let phases = if denominator <= INTERPOLATED_PHASES as u128 {
            denominator as usize
        } else {
            INTERPOLATED_PHASES + 1
        };
        let weights = radius
            .checked_mul(2)
            .and_then(|value| value.checked_add(2))
            .and_then(|value| value.checked_mul(phases))
            .and_then(|value| value.checked_mul(8))
            .filter(|&value| value <= MAX_TABLE_BYTES)
            .ok_or_else(|| resource("sample playback kernel exceeds 32 MiB"))?;
        Ok(weights
            + phases * std::mem::size_of::<Vec<f64>>()
            + std::mem::size_of::<Self>()
            + 2 * std::mem::size_of::<usize>()) // shared Arc allocation counters
    }

    pub(crate) fn ratio_key(numerator: u128, denominator: u128) -> (u64, usize) {
        (
            (denominator as f64 / numerator as f64).min(1.0).to_bits(),
            denominator.min(INTERPOLATED_PHASES as u128 + 1) as usize,
        )
    }

    pub(crate) fn from_ratio(numerator: u128, denominator: u128) -> Result<Self> {
        Self::ratio_bytes_bound(numerator, denominator)?;
        let scale = (denominator as f64 / numerator as f64).min(1.0);
        Self::build(
            scale,
            denominator.min(INTERPOLATED_PHASES as u128 + 1) as usize,
        )
    }

    pub(crate) fn sample_ratio(
        &self,
        input: &[f32],
        base: usize,
        remainder: u128,
        denominator: u128,
    ) -> f32 {
        // Preparation bounds denominator * phase_count and admits source age.
        let position = remainder * self.phase_count as u128;
        let phase = (position / denominator) as usize;
        let fraction = (position % denominator) as f64 / denominator as f64;
        self.sample_phase(input, base, phase, fraction)
    }

    pub(crate) fn index_padding(&self) -> usize {
        self.radius
    }

    pub(crate) fn sample_ratio_mapped(
        &self,
        base: usize,
        remainder: u128,
        denominator: u128,
        read: impl Fn(usize) -> f32,
    ) -> f32 {
        let position = remainder * self.phase_count as u128;
        let phase = (position / denominator) as usize;
        let fraction = (position % denominator) as f64 / denominator as f64;
        self.sample_phase_mapped(base, phase, fraction, read)
    }

    fn sample(&self, input: &[f32], base: usize, remainder: u32, rate: u32) -> f32 {
        let position = u64::from(remainder) * self.phase_count as u64;
        let phase = (position / u64::from(rate)) as usize;
        let fraction = (position % u64::from(rate)) as f64 / f64::from(rate);
        self.sample_phase(input, base, phase, fraction)
    }

    fn sample_phase(&self, input: &[f32], base: usize, phase: usize, fraction: f64) -> f32 {
        // Most notes are away from either edge. A single extent check makes
        // the FIR a contiguous walk, with the original f64 accumulation order.
        // Edges and virtual loops still map every tap individually.
        let lower = &self.phases[phase];
        if let Some(window) = base
            .checked_sub(self.radius)
            .and_then(|start| input.get(start..))
            .and_then(|tail| tail.get(..lower.len()))
        {
            let upper = if self.exact {
                lower
            } else {
                &self.phases[phase + 1]
            };
            let mut sum = 0.0;
            for ((&sample, &left), &right) in window.iter().zip(lower).zip(upper) {
                let weight = left + (right - left) * fraction;
                sum += f64::from(sample) * weight;
            }
            return sum as f32;
        }
        self.sample_phase_mapped(base, phase, fraction, |index| {
            input[index.min(input.len() - 1)]
        })
    }

    fn sample_phase_mapped(
        &self,
        base: usize,
        phase: usize,
        fraction: f64,
        read: impl Fn(usize) -> f32,
    ) -> f32 {
        let lower = &self.phases[phase];
        let upper = if self.exact {
            lower
        } else {
            &self.phases[phase + 1]
        };
        let mut sum = 0.0;
        for (tap, (&left, &right)) in lower.iter().zip(upper).enumerate() {
            let index = base.saturating_add(tap).saturating_sub(self.radius);
            let weight = left + (right - left) * fraction;
            sum += f64::from(read(index)) * weight;
        }
        sum as f32
    }
}

pub(crate) fn resample(audio: &DecodedAudio, sample_rate: u32) -> Result<DecodedAudio> {
    resample_range(audio, sample_rate, None)
}

/// Keep absolute rational phase and the complete source on either side of
/// the excerpt. Cutting the input before filtering would change its edges.
pub(crate) fn resample_range(
    audio: &DecodedAudio,
    sample_rate: u32,
    range: Option<std::ops::Range<usize>>,
) -> Result<DecodedAudio> {
    if sample_rate == 0
        || audio.sample_rate == 0
        || !(1..=2).contains(&audio.channels)
        || audio.data.len() != audio.channels
        || audio
            .data
            .iter()
            .any(|channel| channel.len() != audio.frames())
    {
        return Err(EngineError::new(
            "INVALID_ASSET",
            "resampling requires aligned mono/stereo PCM and nonzero rates",
        ));
    }
    // Positive half-up, using integer arithmetic rather than drifting phase or
    // floating-point extent calculations. Empty transformed audio stays empty.
    let numerator = audio.frames() as u128 * u128::from(sample_rate);
    let denominator = u128::from(audio.sample_rate);
    let rounded = (numerator + denominator / 2) / denominator;
    let total = usize::try_from(if audio.frames() == 0 {
        0
    } else {
        rounded.max(1)
    })
    .map_err(|_| resource("converted asset extent is too large"))?;
    let range = range.unwrap_or(0..total);
    if range.start > range.end || range.end > total {
        return Err(EngineError::new(
            "INVALID_TIME_RANGE",
            "excerpt outside converted audio",
        ));
    }
    if range.is_empty() {
        return Ok(DecodedAudio {
            channels: audio.channels,
            sample_rate,
            data: vec![vec![]; audio.channels],
        });
    }
    if sample_rate == audio.sample_rate {
        return Ok(DecodedAudio {
            channels: audio.channels,
            sample_rate,
            data: audio
                .data
                .iter()
                .map(|channel| channel[range.clone()].to_vec())
                .collect(),
        });
    }
    let frames = range.len();
    let bytes = frames
        .checked_mul(audio.channels)
        .and_then(|n| n.checked_mul(4));
    if bytes.is_none_or(|n| n > MAX_CONVERTED_BYTES) {
        return Err(resource("converted asset exceeds 512 MiB"));
    }
    let kernel = PhaseKernel::new(audio.sample_rate, sample_rate)?;
    let mut result = DecodedAudio {
        channels: audio.channels,
        sample_rate,
        data: vec![vec![0.0; frames]; audio.channels],
    };
    for (frame, absolute) in range.enumerate() {
        let position = absolute as u128 * u128::from(audio.sample_rate);
        let base = (position / u128::from(sample_rate)) as usize;
        let remainder = (position % u128::from(sample_rate)) as u32;
        for channel in 0..audio.channels {
            result.data[channel][frame] =
                kernel.sample(&audio.data[channel], base, remainder, sample_rate);
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn excerpt_matches_the_full_conversion_at_nonintegral_offsets() {
        let audio = DecodedAudio {
            channels: 1,
            sample_rate: 44100,
            data: vec![(0..512).map(|i| (i as f32 * 0.13).sin()).collect()],
        };
        for rate in [32000, 44100, 48000] {
            let full = resample(&audio, rate).unwrap();
            for range in [0..31, 123..176, full.frames() - 50..full.frames()] {
                let part = resample_range(&audio, rate, Some(range.clone())).unwrap();
                assert_eq!(part.data[0], full.data[0][range]);
            }
            assert!(resample_range(&audio, rate, Some(0..full.frames() + 1)).is_err());
        }
    }

    #[test]
    fn contiguous_phase_walk_matches_mapped_taps_including_edges() {
        let source = (0..1000)
            .map(|i| (i as f32 * 0.19).sin())
            .collect::<Vec<_>>();
        for (n, d) in [(160, 147), (147, 160), (43877, 30107), (37543, 45113)] {
            let kernel = PhaseKernel::from_ratio(n, d).unwrap();
            for base in 0..source.len() {
                let remainder = (base as u128 * 223) % d;
                let actual = kernel.sample_ratio(&source, base, remainder, d);
                let mapped = kernel.sample_ratio_mapped(base, remainder, d, |index| {
                    source[index.min(source.len() - 1)]
                });
                assert_eq!(actual.to_bits(), mapped.to_bits());
            }
        }
    }

    #[test]
    fn bounded_coefficient_workers_preserve_complete_serial_phase_tables() {
        for scale in [0.37, 0.83, 1.0] {
            for phase_count in [1, 64, 147, 1025] {
                let kernel = PhaseKernel::build(scale, phase_count).unwrap();
                let reference = phase_rows(
                    kernel.radius,
                    kernel.radius * 2 + 2,
                    kernel.phase_count,
                    0.475 * scale,
                    bessel_i0(12.0),
                    0,
                    kernel.phases.len(),
                );
                for (actual, expected) in kernel.phases.iter().zip(reference) {
                    assert_eq!(
                        actual
                            .iter()
                            .map(|value| value.to_bits())
                            .collect::<Vec<_>>(),
                        expected
                            .iter()
                            .map(|value| value.to_bits())
                            .collect::<Vec<_>>()
                    );
                }
            }
        }
        assert_eq!(coefficient_workers().unwrap().len(), 2);
    }

    #[test]
    fn exact_bypass_short_dc_and_empty_transforms_have_finite_extents() {
        for source_rate in [44_100, 48_000, 96_000] {
            for target_rate in [44_100, 48_000, 96_000] {
                for frames in [0, 1, 3] {
                    let audio = DecodedAudio {
                        channels: 2,
                        sample_rate: source_rate,
                        data: vec![vec![0.25; frames], vec![-0.125; frames]],
                    };
                    let output = resample(&audio, target_rate).unwrap();
                    let expected = if frames == 0 {
                        0
                    } else {
                        ((frames as f64 * f64::from(target_rate) / f64::from(source_rate)).round()
                            as usize)
                            .max(1)
                    };
                    assert_eq!(output.frames(), expected);
                    assert!(output.data[0].iter().all(|&x| x == 0.25));
                    assert!(output.data[1].iter().all(|&x| x == -0.125));
                }
            }
        }
        let audio = DecodedAudio {
            channels: 1,
            sample_rate: 48_000,
            data: vec![vec![-0.0, f32::MIN_POSITIVE, 0.12345678]],
        };
        assert_eq!(
            super::super::buffer::encode_planar_pcm(&resample(&audio, 48_000).unwrap()),
            super::super::buffer::encode_planar_pcm(&audio)
        );
    }

    #[test]
    fn formerly_dropped_odd_source_impulse_survives_downsampling() {
        let mut audio = DecodedAudio {
            channels: 1,
            sample_rate: 96_000,
            data: vec![vec![0.0; 1024]],
        };
        audio.data[0][127] = 0.25;
        let output = resample(&audio, 48_000).unwrap();
        let peak = output.data[0]
            .iter()
            .enumerate()
            .max_by(|a, b| a.1.abs().total_cmp(&b.1.abs()))
            .unwrap();
        assert!(*peak.1 > 0.05);
        assert!((peak.0 as f64 - 63.5).abs() <= 0.5);
    }

    #[test]
    fn unusual_rates_use_bounded_phase_tables_and_extreme_requests_refuse() {
        let audio = DecodedAudio {
            channels: 1,
            sample_rate: 44_117,
            data: vec![vec![0.25; 3]],
        };
        assert!(!PhaseKernel::new(44_117, 48_000).unwrap().exact);
        assert!(
            resample(&audio, 48_000).unwrap().data[0]
                .iter()
                .all(|&x| x == 0.25)
        );
        assert!(PhaseKernel::new(u32::MAX, 44_100).is_err());
        let huge = DecodedAudio {
            channels: 1,
            sample_rate: 1,
            data: vec![vec![0.25; 2]],
        };
        assert_eq!(
            resample(&huge, u32::MAX).err().unwrap().code,
            "RESOURCE_LIMIT"
        );
    }
}
