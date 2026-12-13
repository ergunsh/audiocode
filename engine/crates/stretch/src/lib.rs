//! Deterministic finite time stretching. Pitch transposition is composed by
//! the engine from this operation and its separately qualified sinc converter.
//! The C++ implementation is private, seeded, and receives checked slices only.

use std::fmt;

pub const ALGORITHM_VERSION: &str = "signalsmith-1.3.2-seed0-finite-v1";
const MAX_WORKSPACE_BYTES: usize = 256 * 1024 * 1024;
// Conservative allowance for FFT plans, spectral state, padding and temporary
// arrays at two channels and the maximum admitted sample rate.
const DSP_WORKSPACE_BYTES: usize = 32 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Quality {
    Preview,
    Final,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Error {
    InvalidInput,
    ResourceLimit,
    ProcessingFailed,
    NonFiniteOutput,
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::InvalidInput => "stretch requires finite aligned nonempty mono/stereo PCM, positive output length and 8000..192000 Hz",
            Self::ResourceLimit => "finite stretch workspace exceeds 256 MiB or allocation failed",
            Self::ProcessingFailed => "native stretch processing failed",
            Self::NonFiniteOutput => "native stretch produced non-finite PCM",
        })
    }
}
impl std::error::Error for Error {}

unsafe extern "C" {
    fn audiocode_stretch_finite(
        input: *const *const f32,
        input_frames: i32,
        output: *const *mut f32,
        output_frames: i32,
        channels: i32,
        sample_rate: i32,
        preview: bool,
    ) -> i32;
}

// A stereo source which is exactly a panned mono signal has only one spectral
// degree of freedom. Process that component once and restore its authored
// channel gains; separate floating-point phase estimates must not widen it.
// No tolerance is used: decorrelated or approximately correlated input keeps
// the ordinary joint stereo analysis.
fn mono_component(input: &[Vec<f32>]) -> Option<(usize, f64)> {
    if input.len() != 2 {
        return None;
    }
    let mut peak = (0, 0, 0.0_f32);
    for (channel, values) in input.iter().enumerate() {
        for (frame, &value) in values.iter().enumerate() {
            if value.abs() > peak.2 {
                peak = (channel, frame, value.abs());
            }
        }
    }
    if peak.2 == 0.0 {
        return Some((0, 0.0));
    }
    let reference = peak.0;
    let gain = f64::from(input[1 - reference][peak.1]) / f64::from(input[reference][peak.1]);
    input[reference]
        .iter()
        .zip(&input[1 - reference])
        .all(|(&a, &b)| (f64::from(a) * gain) as f32 == b)
        .then_some((reference, gain))
}

/// Bound retained input, Rust output, C++ output/latency storage and DSP state
/// before allocating or entering C++. Callers can include this in their own
/// aggregate resource admission; this is not a claim about total process RSS.
pub fn workspace_bytes(
    input_frames: usize,
    output_frames: usize,
    channels: usize,
    sample_rate: u32,
) -> Result<usize, Error> {
    if input_frames == 0
        || output_frames == 0
        || !(1..=2).contains(&channels)
        || !(8_000..=192_000).contains(&sample_rate)
    {
        return Err(Error::InvalidInput);
    }
    if input_frames > i32::MAX as usize || output_frames > i32::MAX as usize {
        return Err(Error::ResourceLimit);
    }
    let padding_bound = (u128::from(sample_rate) * 12).div_ceil(100) * input_frames as u128
        / output_frames as u128
        + 1;
    if padding_bound + input_frames as u128 > i32::MAX as u128 {
        return Err(Error::ResourceLimit);
    }
    // Seeking centres the analysis at frame zero, so the retained prefix is
    // output latency only. It does not grow with the stretch ratio.
    input_frames
        .checked_add(output_frames.checked_mul(2).ok_or(Error::ResourceLimit)?)
        .and_then(|frames| frames.checked_mul(channels))
        .and_then(|samples| samples.checked_mul(size_of::<f32>()))
        .and_then(|bytes| bytes.checked_add(DSP_WORKSPACE_BYTES))
        .filter(|&bytes| bytes <= MAX_WORKSPACE_BYTES)
        .ok_or(Error::ResourceLimit)
}

/// Produce exactly `output_frames`. Identity duration returns an exact copy,
/// including signed zero. All other calls start a fresh explicitly seeded DSP
/// owner; no RNG, pointers, or mutable state escape between preparations.
pub fn stretch(
    input: &[Vec<f32>],
    output_frames: usize,
    sample_rate: u32,
    quality: Quality,
) -> Result<Vec<Vec<f32>>, Error> {
    let frames = input.first().map_or(0, Vec::len);
    workspace_bytes(frames, output_frames, input.len(), sample_rate)?;
    if input
        .iter()
        .any(|channel| channel.len() != frames || channel.iter().any(|v| !v.is_finite()))
    {
        return Err(Error::InvalidInput);
    }
    let mut output = Vec::with_capacity(input.len());
    for channel in input {
        let mut data = Vec::new();
        data.try_reserve_exact(output_frames)
            .map_err(|_| Error::ResourceLimit)?;
        if frames == output_frames {
            data.extend_from_slice(channel);
        } else {
            data.resize(output_frames, 0.0);
        }
        output.push(data);
    }
    if frames == output_frames {
        return Ok(output);
    }
    let component = mono_component(input);
    let mut input_pointers: Vec<_> = input.iter().map(|channel| channel.as_ptr()).collect();
    let mut output_pointers: Vec<_> = output
        .iter_mut()
        .map(|channel| channel.as_mut_ptr())
        .collect();
    if let Some((reference, _)) = component {
        input_pointers = vec![input_pointers[reference]];
        output_pointers = vec![output_pointers[reference]];
    }
    // SAFETY: admission proves 1/2 aligned channels, positive i32 frame counts,
    // and finite input. Every input pointer names `frames` readable floats;
    // every distinct output pointer names `output_frames` writable floats.
    // All owners remain alive for the synchronous call. C++ pads lookahead,
    // retains no pointers and catches every exception before returning.
    let status = unsafe {
        audiocode_stretch_finite(
            input_pointers.as_ptr(),
            frames as i32,
            output_pointers.as_ptr(),
            output_frames as i32,
            input_pointers.len() as i32,
            sample_rate as i32,
            quality == Quality::Preview,
        )
    };
    match status {
        0 => {}
        1 => return Err(Error::ResourceLimit),
        _ => return Err(Error::ProcessingFailed),
    }
    if let Some((reference, gain)) = component {
        let (left, right) = output.split_at_mut(1);
        let (source, destination) = if reference == 0 {
            (&left[0], &mut right[0])
        } else {
            (&right[0], &mut left[0])
        };
        for (&sample, value) in source.iter().zip(destination) {
            *value = (f64::from(sample) * gain) as f32;
        }
    }
    if output.iter().flatten().any(|v| !v.is_finite()) {
        return Err(Error::NonFiniteOutput);
    }
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_malformed_or_unbounded_inputs_before_ffi() {
        for input in [
            vec![],
            vec![vec![]],
            vec![vec![0.0]; 3],
            vec![vec![0.0], vec![0.0; 2]],
            vec![vec![f32::NAN]],
            vec![vec![f32::INFINITY]],
        ] {
            assert_eq!(
                stretch(&input, 3, 48_000, Quality::Final),
                Err(Error::InvalidInput)
            );
        }
        for rate in [0, 7999, 192001, u32::MAX] {
            assert_eq!(
                stretch(&[vec![0.0]], 3, rate, Quality::Final),
                Err(Error::InvalidInput)
            );
        }
        assert_eq!(
            stretch(&[vec![0.0]], 0, 48_000, Quality::Final),
            Err(Error::InvalidInput)
        );
        assert_eq!(
            stretch(&[vec![0.0]], usize::MAX, 48_000, Quality::Final),
            Err(Error::ResourceLimit)
        );
        assert_eq!(
            workspace_bytes(1, 100_000_000, 2, 48_000),
            Err(Error::ResourceLimit)
        );
        assert!(workspace_bytes(1, 1_000_000, 2, 48_000).is_ok());
    }

    #[test]
    fn identity_preserves_every_bit() {
        let input = vec![vec![-0.0, 0.0, f32::MIN_POSITIVE, 0.12345678]];
        for quality in [Quality::Preview, Quality::Final] {
            let result = stretch(&input, 4, 48_000, quality).unwrap();
            assert!(
                input[0]
                    .iter()
                    .zip(&result[0])
                    .all(|(a, b)| a.to_bits() == b.to_bits())
            );
        }
    }

    #[test]
    fn panned_mono_keeps_gain_polarity_and_silent_channels() {
        let source: Vec<f32> = (0..4800)
            .map(|i| (0.2 * (i as f64 * 0.137).sin()) as f32)
            .collect();
        for gain in [-1.0_f64, -0.25, 0.0, 0.5, 1.0] {
            let right = source
                .iter()
                .map(|&v| (f64::from(v) * gain) as f32)
                .collect();
            let input = vec![source.clone(), right];
            let output = stretch(&input, 7200, 48_000, Quality::Final).unwrap();
            for (left, right) in output[0].iter().zip(&output[1]) {
                assert_eq!((f64::from(*left) * gain) as f32, *right);
            }
        }
        let mut almost = vec![source.clone(), source.clone()];
        almost[1][100] += 1e-6;
        assert!(mono_component(&almost).is_none());
    }

    #[test]
    fn independent_stereo_channels_remain_distinct_and_exchangeable() {
        let left: Vec<f32> = (0..4800)
            .map(|i| (0.2 * (i as f64 * 0.137).sin()) as f32)
            .collect();
        let right: Vec<f32> = (0..4800)
            .map(|i| (0.1 * (i as f64 * 0.213).sin()) as f32)
            .collect();
        let input = vec![left.clone(), right.clone()];
        assert!(mono_component(&input).is_none());
        let output = stretch(&input, 7200, 48_000, Quality::Final).unwrap();
        let swapped = stretch(&[right, left], 7200, 48_000, Quality::Final).unwrap();
        assert_ne!(output[0], output[1]);
        assert_eq!(output[0], swapped[1]);
        assert_eq!(output[1], swapped[0]);
    }

    #[test]
    fn short_sources_silence_and_stereo_are_finite_and_repeatable() {
        for rate in [44_100, 48_000, 96_000] {
            for frames in [1, 3, 37, 1000] {
                for quality in [Quality::Preview, Quality::Final] {
                    let mut input = vec![vec![0.0; frames]; 2];
                    input[0][0] = 0.5;
                    input[1][0] = 0.25;
                    let result = stretch(&input, frames * 3, rate, quality).unwrap();
                    let again = stretch(&input, frames * 3, rate, quality).unwrap();
                    assert_eq!(result, again);
                    assert_eq!(result[0].len(), frames * 3);
                    assert!(
                        result[0].iter().any(|s| s.abs() > 0.01),
                        "missing first attack at {rate}/{frames}/{quality:?}"
                    );
                    assert!(
                        result[0]
                            .iter()
                            .zip(&result[1])
                            .all(|(l, r)| (l * 0.5 - r).abs() < 1e-6)
                    );
                    input.iter_mut().for_each(|c| c.fill(0.0));
                    assert!(
                        stretch(&input, frames * 3, rate, quality)
                            .unwrap()
                            .iter()
                            .flatten()
                            .all(|s| *s == 0.0)
                    );
                }
            }
        }
    }
}
