//! The `build` command: load and validate a project IR, report its shape.
//! This is the typed request/response pair both the CLI and the library's
//! `build` entry point share.

use crate::error::{EngineError, Result};
use crate::ir::load::load_project;
use crate::ir::types::{BusInputIr, ProjectIr};
use serde::Serialize;
use serde_json::Value;
use std::path::PathBuf;

pub struct BuildCommand {
    pub ir_path: PathBuf,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphSummary {
    pub nodes: usize,
    pub instruments: usize,
    pub patterns: usize,
    pub sections: usize,
    pub buses: usize,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildOutput {
    pub ok: bool,
    pub project_hash: String,
    pub diagnostics: Vec<Value>,
    pub graph_summary: GraphSummary,
}

pub(crate) fn run(command: BuildCommand) -> Result<BuildOutput> {
    let (project, _, project_hash) = load_project(&command.ir_path)?;
    summarize(&project, project_hash)
}

pub(crate) fn summarize(project: &ProjectIr, project_hash: String) -> Result<BuildOutput> {
    let master = project
        .masters
        .get(&project.roots.master)
        .ok_or_else(|| EngineError::new("INVALID_IR", "master root is missing"))?;
    let bus = project
        .buses
        .get(&master.input)
        .ok_or_else(|| EngineError::new("INVALID_IR", "master input bus is missing"))?;
    // Timeline projects own several independent source graphs. The authored
    // bus consumes their arrangement sum, so report every graph that the
    // project carries rather than a former representative graph pointer.
    let nodes = if matches!(
        project.standalone.source_kind.as_str(),
        "playable" | "arrangement"
    ) {
        project
            .dsp_graphs
            .values()
            .map(|graph| graph.nodes.len())
            .sum()
    } else {
        let graph_id = match bus.inputs.first() {
            Some(BusInputIr::Graph { graph, .. }) => graph,
            _ => {
                return Err(EngineError::new(
                    "INVALID_IR",
                    "signal/buffer bus input graph is missing",
                ));
            }
        };
        project
            .dsp_graphs
            .get(graph_id)
            .ok_or_else(|| EngineError::new("INVALID_IR", "bus input graph is missing"))?
            .nodes
            .len()
    };
    Ok(BuildOutput {
        ok: true,
        project_hash,
        diagnostics: vec![],
        graph_summary: GraphSummary {
            nodes,
            instruments: project.instruments.len(),
            patterns: project.patterns.len(),
            sections: project.sections.len(),
            buses: project.buses.len(),
        },
    })
}
