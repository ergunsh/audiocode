//! Per-voice instrument DSP.  This layer deliberately has no IR or timeline
//! dependency: `render::engine` compiles a validated instrument voice graph
//! into a `SubtractiveSpec` (`template`), then drives the resulting voice pool
//! (`voice`) with stable note IDs supplied by `scheduler`.

mod nonlinear;
mod program;
mod sample;
mod sample_template;
mod template;
mod voice;

pub(crate) use program::{InstrumentProgram, VoiceLifetime};
pub(crate) use sample::{PreparedSampleEvent, SampleProgram};
pub(crate) use sample_template::{SampleSource, SampleTemplate};
pub(crate) use template::{VoiceTemplate, compile_voice_template};
pub(crate) use voice::{NoteBinding, SubtractiveSpec, stable_voice_seed, voice_workspace_bytes};
