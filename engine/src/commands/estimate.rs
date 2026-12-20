//! The `estimate` command: validate the same normalized request as `render`
//! and inspect its immutable plan and cache state without executing DSP.

use crate::artifact::paths::require_absolute_root;
use crate::commands::build::{self, BuildOutput};
use crate::error::Result;
use crate::ir::load::load_project;
use crate::ir::types::ProjectIr;
use crate::render::engine::{RenderEstimateOutput, estimate};
use crate::render::request::{RenderOptions, validate_render_options};
use std::fs;
use std::path::PathBuf;

pub struct EstimateCommand {
    pub ir_path: PathBuf,
    pub target: String,
    pub project_root: PathBuf,
    pub artifact_root: PathBuf,
    pub options_path: PathBuf,
}

pub(crate) fn run(command: EstimateCommand) -> Result<RenderEstimateOutput> {
    let (project, project_hash, options) = load_request(&command)?;
    estimate(
        &project,
        &project_hash,
        &options,
        &command.target,
        &command.artifact_root,
    )
}

#[derive(serde::Serialize)]
pub(crate) struct DevPreparation {
    build: BuildOutput,
    estimate: RenderEstimateOutput,
}

/// Internal coordinator preparation shares native IR validation, while retaining
/// the ordinary build summary and complete read-only estimate/asset inspection.
pub(crate) fn prepare(command: EstimateCommand) -> Result<DevPreparation> {
    let (project, project_hash, options) =
        crate::render::manifest::with_engine_profile(|| load_request(&command))?;
    let build = build::summarize(&project, project_hash.clone())?;
    let estimate = crate::render::engine::estimate_plan(
        &project,
        &project_hash,
        &options,
        &command.target,
        &command.artifact_root,
        true,
    )?;
    Ok(DevPreparation { build, estimate })
}

fn load_request(command: &EstimateCommand) -> Result<(ProjectIr, String, RenderOptions)> {
    require_absolute_root(&command.project_root, "project root")?;
    require_absolute_root(&command.artifact_root, "artifact root")?;
    let (project, _, project_hash) = load_project(&command.ir_path)?;
    let options: RenderOptions = serde_json::from_slice(&fs::read(&command.options_path)?)?;
    validate_render_options(&options)?;
    Ok((project, project_hash, options))
}
