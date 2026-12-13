//! Validation of capability-root paths (project root, artifact root) passed
//! in from outside the engine process.

use crate::error::{EngineError, Result};
use std::path::Path;

pub(crate) fn require_absolute_root(path: &Path, label: &str) -> Result<()> {
    if !path.is_absolute() {
        Err(EngineError::new(
            "INVALID_CAPABILITY_ROOT",
            format!("{label} must be absolute"),
        ))
    } else {
        Ok(())
    }
}
