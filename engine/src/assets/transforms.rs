//! Immutable sample transforms (slice/reverse/fade/trim) applied to decoded
//! buffer content in transform-list order. Pure audio manipulation — no I/O.

use crate::audio::buffer::DecodedAudio;
use crate::error::{EngineError, Result};
use crate::value::{round_ties_even, unit_value};
use serde_json::Value;

pub(crate) fn apply_transforms(audio: &mut DecodedAudio, transforms: &Value) -> Result<()> {
    let list = transforms
        .as_array()
        .ok_or_else(|| EngineError::new("INVALID_IR", "sample transforms must be an array"))?;
    for transform in list {
        match transform
            .get("type")
            .and_then(Value::as_str)
            .ok_or_else(|| EngineError::new("INVALID_IR", "sample transform type missing"))?
        {
            "slice" => {
                let start = transform
                    .pointer("/range/start/value")
                    .and_then(Value::as_f64)
                    .ok_or_else(|| EngineError::new("INVALID_TIME_RANGE", "slice start missing"))?;
                let end = transform
                    .pointer("/range/end/value")
                    .and_then(Value::as_f64)
                    .ok_or_else(|| EngineError::new("INVALID_TIME_RANGE", "slice end missing"))?;
                let start_frame = round_ties_even(start * f64::from(audio.sample_rate))? as usize;
                let end_frame = round_ties_even(end * f64::from(audio.sample_rate))? as usize;
                if end_frame > audio.frames() || end_frame <= start_frame {
                    return Err(EngineError::new(
                        "INVALID_TIME_RANGE",
                        "sample slice lies outside decoded content",
                    ));
                }
                for channel in &mut audio.data {
                    *channel = channel[start_frame..end_frame].to_vec();
                }
            }
            "reverse" => {
                for channel in &mut audio.data {
                    channel.reverse();
                }
            }
            "fade" => {
                let fade_in = (unit_value(transform, "in", "ms")? / 1000.0
                    * f64::from(audio.sample_rate))
                .round() as usize;
                let fade_out = (unit_value(transform, "out", "ms")? / 1000.0
                    * f64::from(audio.sample_rate))
                .round() as usize;
                if fade_in > audio.frames() || fade_out > audio.frames() {
                    return Err(EngineError::new(
                        "INVALID_CLIP_DURATION",
                        "fade exceeds sample duration",
                    ));
                }
                for channel in &mut audio.data {
                    for (index, sample) in channel.iter_mut().enumerate().take(fade_in) {
                        *sample *= index as f32 / fade_in.max(1) as f32;
                    }
                    for index in 0..fade_out {
                        let frame = channel.len() - 1 - index;
                        channel[frame] *= index as f32 / fade_out.max(1) as f32;
                    }
                }
            }
            "trim" => {
                let threshold =
                    10.0_f32.powf(unit_value(transform, "threshold", "dbfs")? as f32 / 20.0);
                let head = transform
                    .get("head")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                let tail = transform
                    .get("tail")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                let active = |frame: usize, audio: &DecodedAudio| {
                    audio
                        .data
                        .iter()
                        .any(|channel| channel[frame].abs() >= threshold)
                };
                let mut start = 0;
                let mut end = audio.frames();
                if head {
                    while start < end && !active(start, audio) {
                        start += 1;
                    }
                }
                if tail {
                    while end > start && !active(end - 1, audio) {
                        end -= 1;
                    }
                }
                for channel in &mut audio.data {
                    *channel = channel[start..end].to_vec();
                }
            }
            other => {
                return Err(EngineError::new(
                    "UNSUPPORTED_CONVERSION",
                    format!("unsupported buffer transform: {other}"),
                ));
            }
        }
    }
    Ok(())
}
