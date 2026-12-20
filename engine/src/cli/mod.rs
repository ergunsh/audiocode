//! Argument parsing and command dispatch only. Every subcommand's actual
//! behavior lives in `commands`; this module's job ends at building a typed
//! command struct and converting its typed output to the one JSON value the
//! binary prints.

pub(crate) mod args;

use crate::commands::{
    build, companion_notes, contributors, dynamics, estimate, import, occupancy, phase_correlation,
    render, source_info, source_slices, spectral_overlap, transients,
};
use crate::error::{EngineError, Result};
use serde_json::Value;
use std::env;

pub fn run_companion_metadata() -> Result<()> {
    let options = self::args::parse_args(env::args().skip(2).collect())?;
    companion_notes::serve(&self::args::required_path(&options, "--ir")?)
}

pub fn run() -> Result<Value> {
    let mut args = env::args().skip(1);
    let command = args.next().ok_or_else(|| {
        EngineError::new(
            "INVALID_COMMAND",
            "expected build, cache, render, estimate, contributors, spectral-overlap, occupancy, transients, dynamics, phase-correlation, source-info, source-slices, or import",
        )
    })?;
    let options = self::args::parse_args(args.collect())?;
    let output = match command.as_str() {
        "audition" => crate::commands::audition::run(
            self::args::required(&options, "--options")?,
            &self::args::required_path(&options, "--output")?,
        )?,
        "cache" => crate::artifact::cache::storage::command(
            &self::args::required_path(&options, "--artifact-root")?,
            self::args::required(&options, "--action")?,
        )?,
        "companion-waveform" => companion_notes::run_waveform(
            companion_notes::CompanionNotesCommand {
                ir_path: self::args::required_path(&options, "--ir")?,
                options_path: self::args::required_path(&options, "--options")?,
            },
            self::args::required_path(&options, "--artifact-root")?,
        )?,
        "companion-grid" => companion_notes::run_grid(companion_notes::CompanionNotesCommand {
            ir_path: self::args::required_path(&options, "--ir")?,
            options_path: self::args::required_path(&options, "--options")?,
        })?,
        "companion-timeline" => {
            companion_notes::run_timeline(companion_notes::CompanionNotesCommand {
                ir_path: self::args::required_path(&options, "--ir")?,
                options_path: self::args::required_path(&options, "--options")?,
            })?
        }
        "companion-notes" => companion_notes::run(companion_notes::CompanionNotesCommand {
            ir_path: self::args::required_path(&options, "--ir")?,
            options_path: self::args::required_path(&options, "--options")?,
        })?,
        "build" => serde_json::to_value(build::run(build::BuildCommand {
            ir_path: self::args::required_path(&options, "--ir")?,
        })?)?,
        "render" => serde_json::to_value(render::run(render::RenderCommand {
            ir_path: self::args::required_path(&options, "--ir")?,
            target: self::args::required(&options, "--target")?.to_owned(),
            project_root: self::args::required_path(&options, "--project-root")?,
            artifact_root: self::args::required_path(&options, "--artifact-root")?,
            options_path: self::args::required_path(&options, "--options")?,
        })?)?,
        "dev-prepare" => serde_json::to_value(estimate::prepare(estimate::EstimateCommand {
            ir_path: self::args::required_path(&options, "--ir")?,
            target: self::args::required(&options, "--target")?.to_owned(),
            project_root: self::args::required_path(&options, "--project-root")?,
            artifact_root: self::args::required_path(&options, "--artifact-root")?,
            options_path: self::args::required_path(&options, "--options")?,
        })?)?,
        "estimate" => serde_json::to_value(estimate::run(estimate::EstimateCommand {
            ir_path: self::args::required_path(&options, "--ir")?,
            target: self::args::required(&options, "--target")?.to_owned(),
            project_root: self::args::required_path(&options, "--project-root")?,
            artifact_root: self::args::required_path(&options, "--artifact-root")?,
            options_path: self::args::required_path(&options, "--options")?,
        })?)?,
        "contributors" => {
            serde_json::to_value(contributors::run(contributors::ContributorsCommand {
                ir_path: self::args::required_path(&options, "--ir")?,
                render_hash: self::args::required(&options, "--render-hash")?.to_owned(),
                project_root: self::args::required_path(&options, "--project-root")?,
                artifact_root: self::args::required_path(&options, "--artifact-root")?,
                options_path: self::args::required_path(&options, "--options")?,
            })?)?
        }
        "spectral-overlap" => serde_json::to_value(spectral_overlap::run(
            spectral_overlap::SpectralOverlapCommand {
                ir_path: self::args::required_path(&options, "--ir")?,
                render_hash: self::args::required(&options, "--render-hash")?.to_owned(),
                project_root: self::args::required_path(&options, "--project-root")?,
                artifact_root: self::args::required_path(&options, "--artifact-root")?,
                options_path: self::args::required_path(&options, "--options")?,
            },
        )?)?,
        "occupancy" => serde_json::to_value(occupancy::run(occupancy::OccupancyCommand {
            ir_path: self::args::required_path(&options, "--ir")?,
            render_hash: self::args::required(&options, "--render-hash")?.to_owned(),
            project_root: self::args::required_path(&options, "--project-root")?,
            artifact_root: self::args::required_path(&options, "--artifact-root")?,
            options_path: self::args::required_path(&options, "--options")?,
        })?)?,
        "transients" => serde_json::to_value(transients::run(transients::TransientsCommand {
            ir_path: self::args::required_path(&options, "--ir")?,
            render_hash: self::args::required(&options, "--render-hash")?.to_owned(),
            project_root: self::args::required_path(&options, "--project-root")?,
            artifact_root: self::args::required_path(&options, "--artifact-root")?,
            options_path: self::args::required_path(&options, "--options")?,
        })?)?,
        "dynamics" => serde_json::to_value(dynamics::run(dynamics::DynamicsCommand {
            ir_path: self::args::required_path(&options, "--ir")?,
            render_hash: self::args::required(&options, "--render-hash")?.to_owned(),
            project_root: self::args::required_path(&options, "--project-root")?,
            artifact_root: self::args::required_path(&options, "--artifact-root")?,
            options_path: self::args::required_path(&options, "--options")?,
        })?)?,
        "phase-correlation" => serde_json::to_value(phase_correlation::run(
            phase_correlation::PhaseCorrelationCommand {
                ir_path: self::args::required_path(&options, "--ir")?,
                render_hash: self::args::required(&options, "--render-hash")?.to_owned(),
                project_root: self::args::required_path(&options, "--project-root")?,
                artifact_root: self::args::required_path(&options, "--artifact-root")?,
                options_path: self::args::required_path(&options, "--options")?,
            },
        )?)?,
        "source-slices" => source_slices::run(source_slices::SourceSlicesCommand {
            source: source_info::SourceInfoCommand {
                read_only: false,
                ir_path: self::args::required_path(&options, "--ir")?,
                source_ir_path: self::args::required_path(&options, "--source-ir")?,
                project_root: self::args::required_path(&options, "--project-root")?,
                artifact_root: self::args::required_path(&options, "--artifact-root")?,
            },
            options_path: self::args::required_path(&options, "--options")?,
        })?,
        "source-info" => source_info::run(source_info::SourceInfoCommand {
            read_only: match options.get("--read-only").map(String::as_str) {
                None | Some("false") => false,
                Some("true") => true,
                _ => {
                    return Err(EngineError::new(
                        "INVALID_COMMAND",
                        "--read-only requires true or false",
                    ));
                }
            },
            ir_path: self::args::required_path(&options, "--ir")?,
            source_ir_path: self::args::required_path(&options, "--source-ir")?,
            project_root: self::args::required_path(&options, "--project-root")?,
            artifact_root: self::args::required_path(&options, "--artifact-root")?,
        })?,
        "import" => serde_json::to_value(import::run(import::ImportCommand {
            source: self::args::required_path(&options, "--source")?,
            logical_name: self::args::required(&options, "--as")?.to_owned(),
            project_root: self::args::required_path(&options, "--project-root")?,
            artifact_root: self::args::required_path(&options, "--artifact-root")?,
        })?)?,
        other => {
            return Err(EngineError::new(
                "INVALID_COMMAND",
                format!("unknown command: {other}"),
            ));
        }
    };
    Ok(output)
}
