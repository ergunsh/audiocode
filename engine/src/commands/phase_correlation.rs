//! The `phase-correlation` command over one explicit immutable render context.

use crate::analysis::phase_correlation::{PhaseCorrelationOptions, PhaseCorrelationOutput};
use crate::artifact::paths::require_absolute_root;
use crate::error::Result;
use crate::ir::load::load_project;
use std::fs;
use std::path::PathBuf;

pub struct PhaseCorrelationCommand {
    pub ir_path: PathBuf,
    pub render_hash: String,
    pub project_root: PathBuf,
    pub artifact_root: PathBuf,
    pub options_path: PathBuf,
}

pub(crate) fn run(command: PhaseCorrelationCommand) -> Result<PhaseCorrelationOutput> {
    require_absolute_root(&command.project_root, "project root")?;
    require_absolute_root(&command.artifact_root, "artifact root")?;
    let (project, _, project_hash) = load_project(&command.ir_path)?;
    let options: PhaseCorrelationOptions =
        serde_json::from_slice(&fs::read(&command.options_path)?)?;
    crate::analysis::phase_correlation::run(
        &project,
        &project_hash,
        &command.render_hash,
        options,
        &command.artifact_root,
    )
}
