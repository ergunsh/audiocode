//! Bounded, canonical base64 for lossless little-endian checkpoint words.
//! The caller supplies the trusted decoded extent before any allocation.
use crate::error::{EngineError, Result};

const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const MAX_FIELD_BYTES: usize = super::processor::MAX_CHECKPOINT_STATE_BYTES;

fn invalid() -> EngineError {
    EngineError::new(
        "INVALID_CHECKPOINT",
        "packed sample state is not canonical or has an incompatible extent",
    )
}

pub(crate) fn encode(bytes: &[u8]) -> String {
    let mut output = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let a = chunk[0];
        let b = *chunk.get(1).unwrap_or(&0);
        let c = *chunk.get(2).unwrap_or(&0);
        output.push(TABLE[(a >> 2) as usize] as char);
        output.push(TABLE[(((a & 3) << 4) | (b >> 4)) as usize] as char);
        output.push(if chunk.len() > 1 {
            TABLE[(((b & 15) << 2) | (c >> 6)) as usize] as char
        } else {
            '='
        });
        output.push(if chunk.len() > 2 {
            TABLE[(c & 63) as usize] as char
        } else {
            '='
        });
    }
    output
}

pub(crate) fn decode(text: &str, expected: usize) -> Result<Vec<u8>> {
    if expected > MAX_FIELD_BYTES || text.len() != expected.div_ceil(3) * 4 {
        return Err(invalid());
    }
    let value = |byte: u8| -> Result<u8> {
        match byte {
            b'A'..=b'Z' => Ok(byte - b'A'),
            b'a'..=b'z' => Ok(byte - b'a' + 26),
            b'0'..=b'9' => Ok(byte - b'0' + 52),
            b'+' => Ok(62),
            b'/' => Ok(63),
            _ => Err(invalid()),
        }
    };
    let mut output = Vec::with_capacity(expected);
    for (index, chunk) in text.as_bytes().chunks_exact(4).enumerate() {
        let remaining = expected - index * 3;
        let a = value(chunk[0])?;
        let b = value(chunk[1])?;
        let c = if remaining > 1 {
            value(chunk[2])?
        } else {
            if chunk[2] != b'=' || b & 15 != 0 {
                return Err(invalid());
            }
            0
        };
        let d = if remaining > 2 {
            value(chunk[3])?
        } else {
            if chunk[3] != b'=' || c & 3 != 0 {
                return Err(invalid());
            }
            0
        };
        output.push((a << 2) | (b >> 4));
        if remaining > 1 {
            output.push((b << 4) | (c >> 2));
        }
        if remaining > 2 {
            output.push((c << 6) | d);
        }
    }
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn known_vectors_and_all_remainders_round_trip() {
        for (bytes, text) in [
            (b"".as_slice(), ""),
            (b"f", "Zg=="),
            (b"fo", "Zm8="),
            (b"foo", "Zm9v"),
            (b"foob", "Zm9vYg=="),
            (b"fooba", "Zm9vYmE="),
            (b"foobar", "Zm9vYmFy"),
        ] {
            assert_eq!(encode(bytes), text);
            assert_eq!(decode(text, bytes.len()).unwrap(), bytes);
        }
        for length in 0..1001 {
            let bytes: Vec<u8> = (0..length).map(|n| (n * 193 + length) as u8).collect();
            assert_eq!(decode(&encode(&bytes), length).unwrap(), bytes);
        }
    }
    #[test]
    fn rejects_noncanonical_padding_alphabet_extent_and_unbounded_input() {
        for (text, length) in [
            ("AB==", 1),
            ("AAB=", 2),
            ("AA=+", 1),
            ("AA==", 2),
            ("AAAA", 4),
            ("====", 1),
            ("AA\n=", 1),
            ("AAA=", 1),
            ("AA-_", 3),
            ("é==", 1),
        ] {
            assert!(decode(text, length).is_err(), "accepted {text:?}");
        }
        assert!(decode("", usize::MAX).is_err());
        assert!(decode("", MAX_FIELD_BYTES + 1).is_err());
    }
}
