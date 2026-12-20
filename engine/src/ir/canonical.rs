//! Canonical JSON serialization and content hashing. Pure functions over
//! `serde_json::Value`; no dependency on the rest of the IR module or on any
//! other part of the crate, so this is a leaf usable from anywhere.

use crate::error::Result;
use serde_json::Value;
use sha2::{Digest, Sha256};

pub(crate) fn canonical_json(value: &Value) -> Result<String> {
    // serde_json::Value already owns ordered maps and only finite numbers.
    // Share the same representation as project_digest without a sorted clone.
    Ok(serde_json::to_string(value)?)
}

pub(crate) fn sha256_prefixed(bytes: &[u8]) -> String {
    format!("sha256:{:x}", Sha256::digest(bytes))
}

/// Parsed JSON has finite numbers and serde_json's ordered maps. Stream the
/// exact canonical bytes into the digest instead of allocating a sorted copy
/// and serialized string for every project open or compatibility check.
pub(crate) fn project_digest(value: &Value) -> Result<String> {
    use std::io::{BufWriter, Write};
    // JSON emits individual punctuation and string fragments. Feed SHA-256
    // full blocks without retaining a second serialization of the project.
    let mut digest = Sha256::new();
    {
        let mut writer = BufWriter::with_capacity(8192, &mut digest);
        serde_json::to_writer(&mut writer, value)?;
        writer.flush()?;
    }
    Ok(format!("sha256:{:x}", digest.finalize()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn streamed_project_hash_uses_canonical_nested_order_and_number_format() {
        let value: Value = serde_json::from_str(
            r#"{"z":[{"λ":"music\n","a":-0.0},1.0e-8,17,null],"b":true,"a":"é"}"#,
        )
        .unwrap();
        assert_eq!(
            canonical_json(&value).unwrap(),
            r#"{"a":"é","b":true,"z":[{"a":-0.0,"λ":"music\n"},1e-8,17,null]}"#
        );
        assert_eq!(
            project_digest(&value).unwrap(),
            sha256_prefixed(canonical_json(&value).unwrap().as_bytes())
        );
    }
}
