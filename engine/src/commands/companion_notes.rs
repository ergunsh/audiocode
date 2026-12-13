//! Internal bounded companion queries. Waveforms prepare source PCM; no public SDK API.
use crate::error::{EngineError, Result};
use crate::ir::load::load_prepared_project;
use crate::ir::types::ProjectIr;
use crate::render::engine::companion::notes;
use crate::render::engine::companion_grid::grid;
use crate::render::engine::companion_timeline::timeline;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::io::{BufRead, Read, Write};
use std::path::{Path, PathBuf};

const REQUEST_BYTES: usize = 16 * 1024;
const RESPONSE_BYTES: usize = 1024 * 1024;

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
    input
        .take(REQUEST_BYTES as u64 + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() > REQUEST_BYTES {
        return Err(EngineError::new(
            "RESOURCE_LIMIT",
            "companion query exceeds 16 KiB",
        ));
    }
    let options: Q = serde_json::from_slice(&bytes)?;
    let (project, _, hash) = load_prepared_project(&command.ir_path)?;
    let output = serde_json::to_value(execute(&project, &hash, options)?)?;
    encode(&output)?;
    Ok(output)
}

fn encode(output: &serde_json::Value) -> Result<Vec<u8>> {
    let bytes = serde_json::to_vec(output)?;
    if bytes.len() > RESPONSE_BYTES {
        return Err(EngineError::new(
            "RESOURCE_LIMIT",
            "companion response exceeds 1 MiB",
        ));
    }
    Ok(bytes)
}

fn page(project: &ProjectIr, hash: &str, bytes: &[u8]) -> Result<Vec<u8>> {
    #[derive(Deserialize)]
    struct Header<'a> {
        version: &'a str,
    }
    // Deserialize the entire request with the same strict, revision-bound
    // query types as the one-shot commands. No audio or cache access here.
    let value = match serde_json::from_slice::<Header>(bytes)?.version {
        "companion-notes-v1" => {
            serde_json::to_value(notes(project, hash, serde_json::from_slice(bytes)?)?)?
        }
        "companion-timeline-v1" => {
            serde_json::to_value(timeline(project, hash, serde_json::from_slice(bytes)?)?)?
        }
        "companion-grid-v1" => {
            serde_json::to_value(grid(project, hash, serde_json::from_slice(bytes)?)?)?
        }
        _ => {
            return Err(EngineError::new(
                "INVALID_COMPANION_QUERY",
                "unsupported metadata query",
            ));
        }
    };
    encode(&value)
}

fn send(output: &mut impl Write, response: Result<Vec<u8>>) -> Result<()> {
    let bytes = match response {
        Ok(bytes) => bytes,
        Err(error) => {
            let failure = serde_json::json!({"ok":false, "error":{"code":error.code,"message":error.message}});
            encode(&failure)?
        }
    };
    output.write_all(&bytes)?;
    output.write_all(b"\n")?;
    output.flush()?;
    Ok(())
}

/// One validated, read-only snapshot for an ordered burst of viewport reads.
/// The coordinator owns both the deadline of each page and idle retirement.
pub(crate) fn serve(path: &Path) -> Result<()> {
    let mut input = std::io::stdin().lock();
    let mut output = std::io::stdout().lock();
    let (project, _, hash) = match load_prepared_project(path) {
        Ok(snapshot) => snapshot,
        Err(error) => return send(&mut output, Err(error)),
    };
    let mut buffer = Vec::new();
    loop {
        buffer.clear();
        let length = input
            .by_ref()
            .take(REQUEST_BYTES as u64 + 1)
            .read_until(b'\n', &mut buffer)?;
        if length == 0 {
            return Ok(());
        }
        let complete = buffer.last() == Some(&b'\n');
        let response = if complete {
            page(&project, &hash, &buffer[..length - 1])
        } else {
            Err(EngineError::new(
                "RESOURCE_LIMIT",
                "expected a metadata line of at most 16 KiB",
            ))
        };
        send(&mut output, response)?;
        // A truncated or oversized frame cannot safely be resynchronized.
        if !complete {
            return Ok(());
        }
    }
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
