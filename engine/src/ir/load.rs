//! Deserializing a project IR file into its typed form alongside the raw
//! JSON `Value` and canonical project hash, then running native validation.

use super::canonical::project_digest;
use super::types::ProjectIr;
use super::validate::validate_project;
use crate::audio::playback_cache::InputBudget;
use crate::error::Result;
use crate::render::preparation;
use serde::Deserialize;
use serde_json::Value;
use std::fs;
use std::io::Read;
use std::path::Path;

pub(crate) fn load_project(path: &Path) -> Result<(ProjectIr, Value, String)> {
    let bytes = fs::read(path)?;
    decode_project(&bytes)
}

pub(crate) fn load_companion_project(path: &Path) -> Result<(ProjectIr, String)> {
    let bytes = read_bounded(path, None)?;
    let mut snapshot = preparation::preflight_companion_json(&bytes)?;
    let (project, _, hash) = decode_project(&bytes)?;
    snapshot.reserve(preparation::source_event_bytes(&project)?)?;
    Ok((project, hash))
}

pub(crate) fn load_live_project(
    path: &Path,
    budget: InputBudget,
) -> Result<(ProjectIr, Value, String)> {
    let bytes = read_bounded(path, Some(budget))?;
    preparation::preflight_json(&bytes, Some(budget))?;
    decode_project(&bytes)
}

fn read_bounded(path: &Path, budget: Option<InputBudget>) -> Result<Vec<u8>> {
    let limit = budget.map_or(preparation::DEFAULT_PLAN_BYTES, InputBudget::available);
    let file = fs::File::open(path)?;
    if let Some(budget) = budget {
        budget.check(usize::try_from(file.metadata()?.len()).unwrap_or(usize::MAX))?;
    }
    let mut bytes = Vec::new();
    file.take(limit as u64 + 1).read_to_end(&mut bytes)?;
    if let Some(budget) = budget {
        budget.check(bytes.len())?;
    } else if bytes.len() > limit {
        return Err(crate::error::EngineError::new(
            "RESOURCE_LIMIT",
            "Companion IR input exceeds 64 MiB",
        ));
    }
    Ok(bytes)
}

pub(crate) fn decode_project(bytes: &[u8]) -> Result<(ProjectIr, Value, String)> {
    let value: Value = serde_json::from_slice(bytes)?;
    let validate = || -> Result<ProjectIr> {
        let project = ProjectIr::deserialize(&value)?;
        validate_project(&project)?;
        Ok(project)
    };
    // Read the same checked tree on both branches. Keep small scores
    // synchronous and avoid starting any additional pools for edits.
    let (hash, project) = if bytes.len() >= 512 * 1024 && crate::render::workers::count() > 1 {
        let (hash, project) =
            crate::render::workers::install(|| rayon::join(|| project_digest(&value), validate))?;
        (hash?, project?)
    } else {
        (project_digest(&value)?, validate()?)
    };
    Ok((project, value, hash))
}
