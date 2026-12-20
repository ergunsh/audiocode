//! Canonical JSON serialization and content hashing. Pure functions over
//! `serde_json::Value`; no dependency on the rest of the IR module or on any
//! other part of the crate, so this is a leaf usable from anywhere.

use crate::error::{EngineError, Result};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

pub(crate) fn canonical_json(value: &Value) -> Result<String> {
    fn normalize(value: &Value) -> Result<Value> {
        Ok(match value {
            Value::Object(object) => {
                let mut sorted = Map::new();
                let mut keys = object.keys().collect::<Vec<_>>();
                keys.sort();
                for key in keys {
                    sorted.insert(key.clone(), normalize(&object[key])?);
                }
                Value::Object(sorted)
            }
            Value::Array(values) => {
                Value::Array(values.iter().map(normalize).collect::<Result<Vec<_>>>()?)
            }
            Value::Number(number) => {
                if number.as_f64().is_some_and(|v| !v.is_finite()) {
                    return Err(EngineError::new("INVALID_IR", "non-finite JSON number"));
                }
                value.clone()
            }
            _ => value.clone(),
        })
    }
    Ok(serde_json::to_string(&normalize(value)?)?)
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
            project_digest(&value).unwrap(),
            sha256_prefixed(canonical_json(&value).unwrap().as_bytes())
        );
    }
}
