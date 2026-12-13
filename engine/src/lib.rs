//! `audio-engine`: the v0.1 native renderer, as a reusable library with a
//! thin process/CLI shell (`main.rs` / `cli`) on top.
//!
//! Dependency direction (see `docs/implementation/architecture.md`):
//!
//! ```text
//! cli -> commands -> render (orchestration)
//!                       -> ir (validation + planning)
//!                       -> dsp (runtime)
//!                       -> assets (audio formats, registry)
//!                       -> analysis (measurements)
//!                       -> artifact (I/O)
//! shared leaves: error, ir::canonical, value
//! ```

pub(crate) const VERSION: &str = "0.1.0";
pub(crate) const COMPILER_VERSION: &str = "0.1.6";

pub(crate) mod analysis;
pub(crate) mod artifact;
pub(crate) mod assets;
pub(crate) mod audio;
pub mod cli;
pub(crate) mod commands;
pub mod dev_session;
pub(crate) mod dsp;
pub(crate) mod error;
pub(crate) mod instrument;
pub(crate) mod ir;
pub(crate) mod render;
pub(crate) mod scheduler;
pub(crate) mod value;

pub use commands::build::{BuildCommand, BuildOutput, GraphSummary};
pub use commands::contributors::ContributorsCommand;
pub use commands::dynamics::DynamicsCommand;
pub use commands::estimate::EstimateCommand;
pub use commands::import::ImportCommand;
pub use commands::occupancy::OccupancyCommand;
pub use commands::phase_correlation::PhaseCorrelationCommand;
pub use commands::render::RenderCommand;
pub use commands::spectral_overlap::SpectralOverlapCommand;
pub use commands::transients::TransientsCommand;
pub use error::{EngineError, Result};
pub use ir::types::AssetIr;
pub use render::engine::{Cache, RenderEstimateOutput, RenderOutput};

/// Validates and reports the shape of a project IR without rendering it.
pub fn build(request: BuildCommand) -> Result<BuildOutput> {
    commands::build::run(request)
}

/// Renders a target to a WAV artifact plus manifest under the given
/// artifact root, returning content hashes, measurements, and paths.
pub fn render(request: RenderCommand) -> Result<RenderOutput> {
    commands::render::run(request)
}

/// Estimates a render using the native planner and read-only cache inspection.
pub fn estimate(request: EstimateCommand) -> Result<RenderEstimateOutput> {
    commands::estimate::run(request)
}

/// Decodes and stores a WAV source as a content-addressed asset object,
/// recording it in the project's `manifest.lock`.
pub fn import_sample(request: ImportCommand) -> Result<AssetIr> {
    commands::import::run(request)
}
