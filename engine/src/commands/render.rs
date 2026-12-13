//! The `render` command: load and validate a project and its render
//! options, then hand off to `render::engine`.

use crate::artifact::{cache::storage, paths::require_absolute_root};
use crate::error::Result;
use crate::ir::load::load_project;
use crate::render::engine::{RenderOutput, render};
use crate::render::request::{RenderOptions, validate_render_options};
use std::fs;
use std::path::PathBuf;
use std::time::Instant;

pub struct RenderCommand {
    pub ir_path: PathBuf,
    pub target: String,
    pub project_root: PathBuf,
    pub artifact_root: PathBuf,
    pub options_path: PathBuf,
}

pub(crate) fn run(command: RenderCommand) -> Result<RenderOutput> {
    let started = Instant::now();
    require_absolute_root(&command.project_root, "project root")?;
    require_absolute_root(&command.artifact_root, "artifact root")?;
    let (project, _, project_hash) = load_project(&command.ir_path)?;
    let options: RenderOptions = serde_json::from_slice(&fs::read(&command.options_path)?)?;
    validate_render_options(&options)?;
    let limit = storage::limit()?;
    let mut output = render(
        &project,
        &project_hash,
        &options,
        &command.target,
        &command.artifact_root,
        started,
    )?;
    // The per-render lock is released. Maintenance must never invalidate a
    // successfully written WAV or wait for another active publisher.
    if let Err(error) = storage::trim(&command.artifact_root, limit) {
        output.diagnostics.push(serde_json::json!({
          "severity":"warning","code":"CACHE_MAINTENANCE","message":error.message
        }));
    }
    Ok(output)
}
