//! The `transients` command over one explicit immutable render context.

use crate::analysis::transient_query::{TransientQueryOptions, TransientQueryOutput};
use crate::artifact::paths::require_absolute_root;
use crate::error::Result;
use crate::ir::load::load_project;
use std::fs;
use std::path::PathBuf;

pub struct TransientsCommand {
    pub ir_path: PathBuf,
    pub render_hash: String,
    pub project_root: PathBuf,
    pub artifact_root: PathBuf,
    pub options_path: PathBuf,
}

pub(crate) fn run(command: TransientsCommand) -> Result<TransientQueryOutput> {
    require_absolute_root(&command.project_root, "project root")?;
    require_absolute_root(&command.artifact_root, "artifact root")?;
    let (project, _, project_hash) = load_project(&command.ir_path)?;
    let options: TransientQueryOptions = serde_json::from_slice(&fs::read(&command.options_path)?)?;
    crate::analysis::transient_query::run(
        &project,
        &project_hash,
        &command.render_hash,
        options,
        &command.artifact_root,
    )
}
