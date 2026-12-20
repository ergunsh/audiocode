//! Clip stretch and transpose share one spectral pass followed by exact sinc tuning.
use super::buffer::DecodedAudio;
use super::resample::PhaseKernel;
use crate::error::{EngineError, Result};
use crate::value::round_ties_even;
use serde::{Deserialize, Serialize};

pub(crate) const VERSION: &str = "signalsmith-1.3.2-finite-sinc-v1";
const MAX_BYTES: usize = 256 * 1024 * 1024;

/// Shared canonical record: IR admission and preparation use the same fields.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ClipAdaptation {
    pub(crate) source_range_ms: Option<[f64; 2]>,
    pub(crate) reverse: bool,
    pub(crate) rate: f64,
    pub(crate) stretch: bool,
    pub(crate) transpose: f64,
    pub(crate) quality: String,
    pub(crate) fade_in_ms: f64,
    pub(crate) fade_out_ms: f64,
}

fn invalid(message: &str) -> EngineError {
    EngineError::new("INVALID_CLIP", message)
}
fn resource() -> EngineError {
    EngineError::new(
        "RESOURCE_LIMIT",
        "clip preparation exceeds its finite workspace bound",
    )
}

impl ClipAdaptation {
    pub(crate) fn validate(&self) -> Result<()> {
        if !self.rate.is_finite()
            || self.rate <= 0.0
            || !self.transpose.is_finite()
            || !matches!(self.quality.as_str(), "preview" | "final")
            || [self.fade_in_ms, self.fade_out_ms]
                .iter()
                .any(|v| !v.is_finite() || *v < 0.0)
            || self
                .source_range_ms
                .is_some_and(|[a, b]| !a.is_finite() || !b.is_finite() || a < 0.0 || b <= a)
        {
            return Err(invalid(
                "clip adaptation values or source range are invalid",
            ));
        }
        let pitch = 2.0_f64.powf(self.transpose / 12.0);
        if !pitch.is_finite() || pitch <= 0.0 {
            return Err(resource());
        }
        Ok(())
    }
}

fn admit(frames: usize, channels: usize) -> Result<()> {
    if frames
        .checked_mul(channels)
        .and_then(|v| v.checked_mul(4))
        .is_none_or(|bytes| bytes > MAX_BYTES)
    {
        return Err(resource());
    }
    Ok(())
}

fn extent(value: f64) -> Result<usize> {
    if !value.is_finite() || value < 0.0 || value > (MAX_BYTES / 4) as f64 {
        return Err(resource());
    }
    Ok((value.round() as usize).max(1))
}

/// Conservative admission before source decoding, nested rendering or DSP.
/// The source extent may be an imported upper bound before Buffer transforms.
/// Count the retained source, selection/rate/output buffers and spectral owner
/// together; this is a preparation workspace bound, not total process RSS.
pub(crate) fn admit_preparation(
    source_frames: usize,
    source_rate: u32,
    channels: usize,
    config: &ClipAdaptation,
    window_frames: usize,
    sample_rate: u32,
) -> Result<()> {
    config.validate()?;
    if source_frames == 0
        || window_frames == 0
        || source_rate == 0
        || !(1..=2).contains(&channels)
        || !(8000..=192000).contains(&sample_rate)
    {
        return Err(invalid(
            "clip preparation requires finite nonempty source geometry",
        ));
    }
    let selected = if let Some([start, end]) = config.source_range_ms {
        extent(((end - start) / 1000.0 * f64::from(source_rate)).ceil() + 1.0)?.min(source_frames)
    } else {
        source_frames
    };
    let rated =
        extent(selected as f64 * f64::from(sample_rate) / f64::from(source_rate) / config.rate)?;
    #[cfg(target_arch = "wasm32")]
    let spectral = browser_workspace(config)?;
    #[cfg(not(target_arch = "wasm32"))]
    let spectral = if config.stretch || config.transpose != 0.0 {
        let natural = if config.stretch { window_frames } else { rated };
        let shifted = extent(natural as f64 * 2.0_f64.powf(config.transpose / 12.0))?;
        workspace_bytes(rated, shifted, channels, sample_rate).map_err(|_| resource())?
    } else {
        0
    };
    source_frames
        .checked_add(selected)
        .and_then(|v| v.checked_add(rated))
        .and_then(|v| v.checked_add(window_frames))
        .and_then(|v| v.checked_mul(channels))
        .and_then(|v| v.checked_mul(4))
        .and_then(|v| v.checked_add(spectral))
        .and_then(|v| v.checked_add(1024 * 1024))
        .filter(|bytes| *bytes <= MAX_BYTES)
        .ok_or_else(resource)?;
    Ok(())
}

/// A finite rate conversion on the qualified phase kernel. Using integer
/// source/output extents keeps phase independent of iteration/chunk order.
pub(crate) fn convert_extent(input: &[Vec<f32>], frames: usize) -> Result<Vec<Vec<f32>>> {
    let source_frames = input.first().map_or(0, Vec::len);
    if source_frames == 0
        || frames == 0
        || !(1..=2).contains(&input.len())
        || input
            .iter()
            .any(|channel| channel.len() != source_frames || channel.iter().any(|v| !v.is_finite()))
    {
        return Err(invalid(
            "clip conversion requires aligned nonempty finite PCM",
        ));
    }
    admit(frames, input.len())?;
    if frames == source_frames {
        return Ok(input.to_vec());
    }
    let kernel = PhaseKernel::from_ratio(source_frames as u128, frames as u128)?;
    Ok(input
        .iter()
        .map(|channel| {
            (0..frames)
                .map(|frame| {
                    let position = frame as u128 * source_frames as u128;
                    kernel.sample_ratio(
                        channel,
                        (position / frames as u128) as usize,
                        position % frames as u128,
                        frames as u128,
                    )
                })
                .collect()
        })
        .collect())
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn stretch_pitch(
    input: &[Vec<f32>],
    frames: usize,
    rate: u32,
    semitones: f64,
    quality: &str,
) -> Result<Vec<Vec<f32>>> {
    let intermediate = extent(frames as f64 * 2.0_f64.powf(semitones / 12.0))?;
    admit(frames, input.len())?;
    let quality = match quality {
        "preview" => Quality::Preview,
        "final" => Quality::Final,
        _ => return Err(invalid("unknown clip quality")),
    };
    let stretched = stretch(input, intermediate, rate, quality).map_err(|error| {
        EngineError::new(
            match error {
                audiocode_stretch::Error::ResourceLimit => "RESOURCE_LIMIT",
                _ => "INVALID_CLIP",
            },
            error.to_string(),
        )
    })?;
    if intermediate == frames {
        return Ok(stretched);
    }
    convert_extent(&stretched, frames)
}

pub(crate) fn selection(source: &DecodedAudio, config: &ClipAdaptation) -> Result<[usize; 2]> {
    let [start, end] = if let Some([a, b]) = config.source_range_ms {
        if b > source.frames() as f64 / f64::from(source.sample_rate) * 1000.0 {
            return Err(EngineError::new(
                "INVALID_TIME_RANGE",
                "clip source range lies outside decoded content",
            ));
        }
        [
            round_ties_even(a / 1000.0 * f64::from(source.sample_rate))? as usize,
            round_ties_even(b / 1000.0 * f64::from(source.sample_rate))? as usize,
        ]
    } else {
        [0, source.frames()]
    };
    if start >= end || end > source.frames() {
        return Err(EngineError::new(
            "INVALID_TIME_RANGE",
            "clip source range must select nonempty content",
        ));
    }
    admit(end - start, source.channels)?;
    Ok([start, end])
}

pub(crate) fn prepare(
    source: &DecodedAudio,
    config: &ClipAdaptation,
    window_frames: usize,
    sample_rate: u32,
) -> Result<DecodedAudio> {
    admit_preparation(
        source.frames(),
        source.sample_rate,
        source.channels,
        config,
        window_frames,
        sample_rate,
    )?;
    if source.frames() == 0
        || window_frames == 0
        || source.sample_rate == 0
        || !(8000..=192000).contains(&sample_rate)
        || !(1..=2).contains(&source.channels)
        || source.data.len() != source.channels
        || source.data.iter().any(|channel| {
            channel.len() != source.frames() || channel.iter().any(|sample| !sample.is_finite())
        })
    {
        return Err(invalid("clip source and timeline must be nonempty"));
    }
    let duration_ms = window_frames as f64 / f64::from(sample_rate) * 1000.0;
    // Absolute start/end rounding can shorten the finite window by less
    // than one frame. Canonical admission validates the continuous musical
    // duration; do not reject an exactly full-window authored fade here.
    let rounding_ms = 1000.0 / f64::from(sample_rate);
    if config.fade_in_ms > duration_ms + rounding_ms
        || config.fade_out_ms > duration_ms + rounding_ms
    {
        return Err(invalid("clip fades may not exceed its timeline duration"));
    }
    admit(window_frames, source.channels)?;
    let [start, end] = selection(source, config)?;
    let mut selected = source
        .data
        .iter()
        .map(|channel| channel[start..end].to_vec())
        .collect::<Vec<_>>();
    if config.reverse {
        selected.iter_mut().for_each(|channel| channel.reverse());
    }
    let rate_frames = extent(
        (end - start) as f64 * f64::from(sample_rate) / f64::from(source.sample_rate) / config.rate,
    )?;
    let rated = if config.rate == 1.0 {
        super::resample::resample(
            &DecodedAudio {
                channels: source.channels,
                sample_rate: source.sample_rate,
                data: selected,
            },
            sample_rate,
        )?
        .data
    } else {
        convert_extent(&selected, rate_frames)?
    };
    let natural_frames = if config.stretch {
        window_frames
    } else {
        rated[0].len()
    };
    let mut audio = if config.stretch || config.transpose != 0.0 {
        stretch_pitch(
            &rated,
            natural_frames,
            sample_rate,
            config.transpose,
            &config.quality,
        )?
    } else {
        rated
    };
    for channel in &mut audio {
        channel.resize(window_frames, 0.0);
    }
    let fade_in = (round_ties_even(config.fade_in_ms / 1000.0 * f64::from(sample_rate))? as usize)
        .min(window_frames);
    let fade_out = (round_ties_even(config.fade_out_ms / 1000.0 * f64::from(sample_rate))?
        as usize)
        .min(window_frames);
    fade(&mut audio, fade_in, fade_out);
    Ok(DecodedAudio {
        channels: source.channels,
        sample_rate,
        data: audio,
    })
}

pub(crate) fn fade(audio: &mut [Vec<f32>], fade_in: usize, fade_out: usize) {
    for channel in audio {
        let window_frames = channel.len();
        if fade_in + fade_out <= window_frames {
            for (index, sample) in channel.iter_mut().take(fade_in).enumerate() {
                *sample *= (index as f64 / fade_in as f64) as f32;
            }
            for (index, sample) in channel.iter_mut().rev().take(fade_out).enumerate() {
                *sample *= (index as f64 / fade_out as f64) as f32;
            }
            continue;
        }
        // Overlapping fades have a single f32 rounding after both ramps.
        for (frame, sample) in channel.iter_mut().enumerate() {
            let incoming = if fade_in == 0 {
                1.0
            } else {
                (frame as f64 / fade_in as f64).min(1.0)
            };
            let outgoing = if fade_out == 0 {
                1.0
            } else {
                ((window_frames - 1 - frame) as f64 / fade_out as f64).min(1.0)
            };
            *sample *= (incoming * outgoing) as f32;
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
use audiocode_stretch::{Quality, stretch, workspace_bytes};

#[cfg(target_arch = "wasm32")]
fn browser_stretch_error() -> EngineError {
    EngineError::new(
        "UNSUPPORTED_WEB_SOURCE",
        "Clip stretch and transpose require the native package",
    )
}

#[cfg(target_arch = "wasm32")]
fn browser_workspace(config: &ClipAdaptation) -> Result<usize> {
    if config.stretch || config.transpose != 0.0 {
        return Err(browser_stretch_error());
    }
    Ok(0)
}

#[cfg(target_arch = "wasm32")]
pub(crate) fn stretch_pitch(
    _: &[Vec<f32>],
    _: usize,
    _: u32,
    _: f64,
    _: &str,
) -> Result<Vec<Vec<f32>>> {
    Err(browser_stretch_error())
}
