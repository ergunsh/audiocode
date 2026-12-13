//! Deserializing a project IR file into its typed form alongside the raw
//! JSON `Value` and canonical project hash, then running native validation.

use super::canonical::project_digest;
use super::types::ProjectIr;
use super::validate::validate_project;
use crate::error::Result;
use serde::Deserialize;
use serde_json::Value;
use std::fs;
use std::io::Read;
use std::path::Path;

pub(crate) fn load_project(path: &Path) -> Result<(ProjectIr, Value, String)> {
    let bytes = fs::read(path)?;
    decode_project(&bytes)
}

pub(crate) fn load_prepared_project(path: &Path) -> Result<(ProjectIr, Value, String)> {
    let limit = crate::render::preparation::MAX_PLAN_BYTES;
    let mut bytes = Vec::new();
    fs::File::open(path)?
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() > limit {
        return Err(crate::error::EngineError::new(
            "RESOURCE_LIMIT",
            "Interactive IR input exceeds 64 MiB",
        ));
    }
    crate::render::preparation::preflight_json(&bytes)?;
    decode_project(&bytes)
}

pub(crate) fn decode_project(bytes: &[u8]) -> Result<(ProjectIr, Value, String)> {
    let value: Value = serde_json::from_slice(bytes)?;
    let hash = project_digest(&value)?;
    let project = ProjectIr::deserialize(&value)?;
    validate_project(&project)?;
    Ok((project, value, hash))
}
