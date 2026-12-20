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
    load_bounded_project(path, None)
}

pub(crate) fn load_bounded_project(
    path: &Path,
    budget: Option<crate::audio::playback_cache::InputBudget>,
) -> Result<(ProjectIr, Value, String)> {
    let limit = budget.map_or(crate::render::preparation::DEFAULT_PLAN_BYTES, |b| {
        b.available()
    });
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
            "Interactive IR input exceeds 64 MiB",
        ));
    }
    crate::render::preparation::preflight_json(&bytes, budget)?;
    decode_project(&bytes)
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
