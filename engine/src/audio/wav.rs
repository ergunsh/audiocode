//! RIFF/WAV encode and decode for the v0.1 asset and render output formats
//! (16/24/32-bit PCM and 32-bit IEEE float, mono or stereo).

use super::buffer::DecodedAudio;
use crate::error::{EngineError, Result};

pub(crate) fn encode_wav(audio: &DecodedAudio, encoding: &str) -> Result<Vec<u8>> {
    let bits = if encoding == "wav-f32" {
        32_u16
    } else {
        24_u16
    };
    let format = if encoding == "wav-f32" { 3_u16 } else { 1_u16 };
    let bytes_per_sample = usize::from(bits / 8);
    let data_size = audio
        .frames()
        .checked_mul(audio.channels)
        .and_then(|v| v.checked_mul(bytes_per_sample))
        .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "WAV size overflow"))?;
    let mut out = Vec::with_capacity(44 + data_size);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36_u32 + data_size as u32).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16_u32.to_le_bytes());
    out.extend_from_slice(&format.to_le_bytes());
    out.extend_from_slice(&(audio.channels as u16).to_le_bytes());
    out.extend_from_slice(&audio.sample_rate.to_le_bytes());
    let byte_rate = audio.sample_rate * audio.channels as u32 * bytes_per_sample as u32;
    out.extend_from_slice(&byte_rate.to_le_bytes());
    out.extend_from_slice(&((audio.channels * bytes_per_sample) as u16).to_le_bytes());
    out.extend_from_slice(&bits.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&(data_size as u32).to_le_bytes());
    for frame in 0..audio.frames() {
        for channel in 0..audio.channels {
            let sample = audio.data[channel][frame];
            if format == 3 {
                out.extend_from_slice(&sample.to_le_bytes());
            } else {
                let integer =
                    (sample.clamp(-1.0, 1.0 - 1.0 / 8_388_608.0) * 8_388_608.0).round() as i32;
                let bytes = integer.to_le_bytes();
                out.extend_from_slice(&bytes[..3]);
            }
        }
    }
    Ok(out)
}

pub(crate) fn decode_wav(bytes: &[u8]) -> Result<DecodedAudio> {
    decode_wav_frames(bytes, |_, frames| 0..frames)
}

/// Parse the full RIFF layout but allocate and convert only the selected
/// source frames. Even an excerpt must reject non-finite float assets.
pub(crate) fn decode_wav_frames(
    bytes: &[u8],
    select: impl FnOnce(u32, usize) -> std::ops::Range<usize>,
) -> Result<DecodedAudio> {
    if bytes.len() < 44 || &bytes[..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return Err(EngineError::new(
            "UNSUPPORTED_ASSET_FORMAT",
            "only RIFF WAV is supported in v0.1",
        ));
    }
    let mut offset = 12;
    let mut format = None;
    let mut data = None;
    while offset + 8 <= bytes.len() {
        let id = &bytes[offset..offset + 4];
        let size = u32::from_le_bytes(bytes[offset + 4..offset + 8].try_into().unwrap()) as usize;
        let start = offset + 8;
        let end = start
            .checked_add(size)
            .ok_or_else(|| EngineError::new("INVALID_ASSET", "chunk size overflow"))?;
        if end > bytes.len() {
            return Err(EngineError::new("INVALID_ASSET", "truncated WAV chunk"));
        }
        if id == b"fmt " {
            format = Some(&bytes[start..end]);
        }
        if id == b"data" {
            data = Some(&bytes[start..end]);
        }
        offset = end + (size % 2);
    }
    let fmt = format.ok_or_else(|| EngineError::new("INVALID_ASSET", "WAV fmt chunk missing"))?;
    let raw = data.ok_or_else(|| EngineError::new("INVALID_ASSET", "WAV data chunk missing"))?;
    if fmt.len() < 16 {
        return Err(EngineError::new("INVALID_ASSET", "WAV fmt chunk is short"));
    }
    let encoding = u16::from_le_bytes(fmt[0..2].try_into().unwrap());
    let channels = u16::from_le_bytes(fmt[2..4].try_into().unwrap()) as usize;
    let sample_rate = u32::from_le_bytes(fmt[4..8].try_into().unwrap());
    let bits = u16::from_le_bytes(fmt[14..16].try_into().unwrap());
    if !(1..=2).contains(&channels) || sample_rate == 0 {
        return Err(EngineError::new(
            "UNSUPPORTED_CHANNEL_LAYOUT",
            "v0.1 WAV assets must be mono or stereo",
        ));
    }
    let bytes_per_sample = usize::from(bits / 8);
    if bytes_per_sample == 0 || raw.len() % (bytes_per_sample * channels) != 0 {
        return Err(EngineError::new(
            "INVALID_ASSET",
            "invalid WAV data alignment",
        ));
    }
    if !matches!((encoding, bits), (1, 16) | (1, 24) | (1, 32) | (3, 32)) {
        return Err(EngineError::new(
            "UNSUPPORTED_ASSET_FORMAT",
            format!("unsupported WAV encoding {encoding}/{bits}"),
        ));
    }
    let stride = bytes_per_sample * channels;
    let range = select(sample_rate, raw.len() / stride);
    if range.start > range.end || range.end > raw.len() / stride {
        return Err(EngineError::new(
            "INVALID_TIME_RANGE",
            "invalid WAV frame range",
        ));
    }
    let start = range.start * stride;
    let end = range.end * stride;
    if encoding == 3
        && raw[..start]
            .chunks_exact(4)
            .chain(raw[end..].chunks_exact(4))
            .any(|sample| !f32::from_le_bytes(sample.try_into().unwrap()).is_finite())
    {
        return Err(EngineError::new(
            "INVALID_ASSET",
            "WAV contains non-finite samples",
        ));
    }
    let raw = &raw[start..end];
    let frames = range.len();
    // Imported objects are float WAVs. Decode directly into the two planar
    // channels without repeating format dispatch or clearing a scratch copy.
    if encoding == 3 && channels == 2 {
        let mut left = Vec::with_capacity(frames);
        let mut right = Vec::with_capacity(frames);
        for pair in raw.chunks_exact(8) {
            let l = f32::from_le_bytes(pair[..4].try_into().unwrap());
            let r = f32::from_le_bytes(pair[4..].try_into().unwrap());
            if !l.is_finite() || !r.is_finite() {
                return Err(EngineError::new(
                    "INVALID_ASSET",
                    "WAV contains non-finite samples",
                ));
            }
            left.push(l);
            right.push(r);
        }
        return Ok(DecodedAudio {
            channels,
            sample_rate,
            data: vec![left, right],
        });
    }
    let mut output = DecodedAudio {
        channels,
        sample_rate,
        data: vec![vec![0.0; frames]; channels],
    };
    for frame in 0..frames {
        for channel in 0..channels {
            let index = (frame * channels + channel) * bytes_per_sample;
            output.data[channel][frame] = match (encoding, bits) {
                (3, 32) => f32::from_le_bytes(raw[index..index + 4].try_into().unwrap()),
                (1, 16) => {
                    i16::from_le_bytes(raw[index..index + 2].try_into().unwrap()) as f32 / 32_768.0
                }
                (1, 24) => {
                    let mut value = (raw[index] as i32)
                        | ((raw[index + 1] as i32) << 8)
                        | ((raw[index + 2] as i32) << 16);
                    if value & 0x80_0000 != 0 {
                        value |= !0xff_ffff;
                    }
                    value as f32 / 8_388_608.0
                }
                (1, 32) => {
                    i32::from_le_bytes(raw[index..index + 4].try_into().unwrap()) as f32
                        / 2_147_483_648.0
                }
                _ => unreachable!(),
            };
            if !output.data[channel][frame].is_finite() {
                return Err(EngineError::new(
                    "INVALID_ASSET",
                    "WAV contains non-finite samples",
                ));
            }
        }
    }
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio::buffer::hash_pcm;

    #[test]
    fn wav_round_trip_preserves_f32_pcm() {
        let audio = DecodedAudio {
            channels: 2,
            sample_rate: 48_000,
            data: vec![vec![0.0, 0.25, -0.5, 0.75], vec![0.1, -0.2, 0.3, -0.4]],
        };
        let decoded = decode_wav(&encode_wav(&audio, "wav-f32").unwrap()).unwrap();
        assert_eq!(hash_pcm(&audio), hash_pcm(&decoded));
        for index in [0, 1] {
            let mut invalid = audio.clone();
            invalid.data[index][3] = f32::NAN;
            let result = decode_wav(&encode_wav(&invalid, "wav-f32").unwrap());
            assert_eq!(result.err().unwrap().code, "INVALID_ASSET");
            let excerpt = decode_wav_frames(&encode_wav(&invalid, "wav-f32").unwrap(), |_, _| 0..2);
            assert_eq!(excerpt.err().unwrap().code, "INVALID_ASSET");
        }
    }
}
