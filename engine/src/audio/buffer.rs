//! Fixed-size block buffers and decoded PCM storage. No filesystem access,
//! no IR types, no DSP behavior — just the shapes the runtime moves audio
//! through and the hashing of raw PCM content.

use sha2::{Digest, Sha256};

use crate::error::{EngineError, Result};

pub(crate) const BLOCK_SIZE: usize = 512;

#[derive(Clone)]
pub(crate) struct AudioBlock {
    pub(crate) left: Vec<f32>,
    pub(crate) right: Vec<f32>,
}

impl AudioBlock {
    pub(crate) fn new() -> Self {
        Self {
            left: vec![0.0; BLOCK_SIZE],
            right: vec![0.0; BLOCK_SIZE],
        }
    }

    pub(crate) fn clear(&mut self, frames: usize) {
        self.left[..frames].fill(0.0);
        self.right[..frames].fill(0.0);
    }
}

#[derive(Clone)]
pub(crate) struct DecodedAudio {
    pub(crate) channels: usize,
    pub(crate) sample_rate: u32,
    pub(crate) data: Vec<Vec<f32>>,
}

impl DecodedAudio {
    pub(crate) fn frames(&self) -> usize {
        self.data.first().map_or(0, Vec::len)
    }
}

pub(crate) fn hash_pcm(audio: &DecodedAudio) -> String {
    let mut hasher = Sha256::new();
    // Hash the same channel-major little-endian bytes in bounded chunks. A
    // four-byte hasher call for every sample defeats the bulk SHA path.
    let mut bytes = [0_u8; 4096];
    for channel in &audio.data {
        for samples in channel.chunks(bytes.len() / 4) {
            for (sample, encoded) in samples.iter().zip(bytes.chunks_exact_mut(4)) {
                encoded.copy_from_slice(&sample.to_le_bytes());
            }
            hasher.update(&bytes[..samples.len() * 4]);
        }
    }
    format!("sha256:{:x}", hasher.finalize())
}

/// Canonical native PCM object bytes: every channel as contiguous little-
/// endian f32 samples, in channel order. This is exactly the byte sequence
/// hashed by `hash_pcm` and deliberately differs from interleaved WAV data.
pub(crate) fn encode_planar_pcm(audio: &DecodedAudio) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(audio.frames() * audio.channels * 4);
    for channel in &audio.data {
        for sample in channel {
            bytes.extend_from_slice(&sample.to_le_bytes());
        }
    }
    bytes
}

pub(crate) fn decode_planar_pcm(
    bytes: &[u8],
    channels: usize,
    sample_rate: u32,
    frames: usize,
) -> Result<DecodedAudio> {
    let expected = channels
        .checked_mul(frames)
        .and_then(|samples| samples.checked_mul(4))
        .ok_or_else(|| EngineError::new("RESOURCE_LIMIT", "cached PCM size is too large"))?;
    if channels == 0 || sample_rate == 0 || bytes.len() != expected {
        return Err(EngineError::new(
            "CACHE_CORRUPT",
            "cached native PCM shape is invalid",
        ));
    }
    let mut data = Vec::with_capacity(channels);
    for channel in 0..channels {
        let mut samples = Vec::with_capacity(frames);
        let start = channel * frames * 4;
        for frame in 0..frames {
            let offset = start + frame * 4;
            let sample = f32::from_le_bytes(bytes[offset..offset + 4].try_into().unwrap());
            if !sample.is_finite() {
                return Err(EngineError::new(
                    "CACHE_CORRUPT",
                    "cached native PCM contains a non-finite sample",
                ));
            }
            samples.push(sample);
        }
        data.push(samples);
    }
    Ok(DecodedAudio {
        channels,
        sample_rate,
        data,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chunked_pcm_hash_preserves_scalar_bytes_at_partial_boundaries() {
        for frames in [0, 1, 1023, 1024, 1025, 8193] {
            let audio = DecodedAudio {
                channels: 2,
                sample_rate: 48000,
                data: (0..2)
                    .map(|channel| {
                        (0..frames)
                            .map(|i| {
                                [
                                    -0.0,
                                    0.0,
                                    f32::MIN_POSITIVE,
                                    -0.573,
                                    0.125,
                                    f32::from_bits(1),
                                ][(i + channel) % 6]
                            })
                            .collect()
                    })
                    .collect(),
            };
            let mut expected = Sha256::new();
            for channel in &audio.data {
                for sample in channel {
                    expected.update(sample.to_le_bytes());
                }
            }
            assert_eq!(
                hash_pcm(&audio),
                format!("sha256:{:x}", expected.finalize())
            );
        }
    }

    #[test]
    fn planar_cache_bytes_round_trip_and_are_the_native_hash_input() {
        let audio = DecodedAudio {
            channels: 2,
            sample_rate: 48_000,
            data: vec![vec![0.0, 0.25, -0.5], vec![0.1, -0.2, 0.3]],
        };
        let bytes = encode_planar_pcm(&audio);
        assert_eq!(
            hash_pcm(&audio),
            crate::ir::canonical::sha256_prefixed(&bytes)
        );
        let decoded = decode_planar_pcm(&bytes, 2, 48_000, 3).unwrap();
        assert_eq!(decoded.data, audio.data);
    }
}
