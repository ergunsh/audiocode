//! Internal bounded companion queries. Waveforms prepare source PCM; no public SDK API.
use crate::error::{EngineError, Result};
use crate::ir::load::load_prepared_project;
use crate::ir::types::ProjectIr;
use crate::render::engine::companion::notes;
use crate::render::engine::companion_grid::grid;
use crate::render::engine::companion_timeline::timeline;
use serde::{Serialize, de::DeserializeOwned};
use std::io::Read;
use std::path::PathBuf;

pub(crate) struct CompanionNotesCommand {
    pub ir_path: PathBuf,
    pub options_path: PathBuf,
}

fn query<Q: DeserializeOwned, T: Serialize>(
    command: CompanionNotesCommand,
    execute: impl FnOnce(&ProjectIr, &str, Q) -> Result<T>,
) -> Result<serde_json::Value> {
    let mut bytes = Vec::new();
    let input: Box<dyn Read> = if command.options_path == std::path::Path::new("-") {
        Box::new(std::io::stdin())
    } else {
        Box::new(std::fs::File::open(command.options_path)?)
    };
    input.take(16385).read_to_end(&mut bytes)?;
    if bytes.len() > 16384 {
        return Err(EngineError::new(
            "RESOURCE_LIMIT",
            "companion query exceeds 16 KiB",
        ));
    }
    let options: Q = serde_json::from_slice(&bytes)?;
    let (project, _, hash) = load_prepared_project(&command.ir_path)?;
    let output = serde_json::to_value(execute(&project, &hash, options)?)?;
    if serde_json::to_vec(&output)?.len() > 1024 * 1024 {
        return Err(EngineError::new(
            "RESOURCE_LIMIT",
            "companion response exceeds 1 MiB",
        ));
    }
    Ok(output)
}

pub(crate) fn run(command: CompanionNotesCommand) -> Result<serde_json::Value> {
    query(command, notes)
}

pub(crate) fn run_timeline(command: CompanionNotesCommand) -> Result<serde_json::Value> {
    query(command, timeline)
}

pub(crate) fn run_grid(command: CompanionNotesCommand) -> Result<serde_json::Value> {
    query(command, grid)
}

pub(crate) fn run_waveform(
    command: CompanionNotesCommand,
    artifact_root: PathBuf,
) -> Result<serde_json::Value> {
    query(command, |project, hash, options| {
        crate::render::engine::companion_waveform::waveform(project, hash, options, &artifact_root)
    })
}
