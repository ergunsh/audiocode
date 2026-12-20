//! Atomic file publication: write to a temporary sibling file, then rename
//! it into place, so a reader never observes a partially written artifact.

use crate::error::Result;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

static TEMPORARY_COUNTER: AtomicU64 = AtomicU64::new(0);

/// A verified cache hit usually already has both public artifacts. Check
/// their actual bytes, never trusting the name or following a symlink.
pub(crate) fn restore(path: &Path, bytes: &[u8]) -> Result<()> {
    use std::io::Read;
    fn matches(path: &Path, bytes: &[u8]) -> std::io::Result<bool> {
        let metadata = fs::symlink_metadata(path)?;
        if !metadata.is_file() || metadata.len() != bytes.len() as u64 {
            return Ok(false);
        }
        let mut options = OpenOptions::new();
        options.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
        }
        let mut file = options.open(path)?;
        let mut buffer = [0; 32768];
        for chunk in bytes.chunks(buffer.len()) {
            file.read_exact(&mut buffer[..chunk.len()])?;
            if &buffer[..chunk.len()] != chunk {
                return Ok(false);
            }
        }
        Ok(file.read(&mut buffer[..1])? == 0)
    }
    if matches(path, bytes).unwrap_or(false) {
        return Ok(());
    }
    atomic_write(path, bytes)
}

pub(crate) fn atomic_write(path: &Path, bytes: &[u8]) -> Result<()> {
    let parent = path.parent().ok_or_else(|| {
        crate::error::EngineError::new("IO_ERROR", "output has no parent directory")
    })?;
    fs::create_dir_all(parent)?;
    let mut temporary = None;
    for _ in 0..100 {
        let candidate = parent.join(format!(
            ".{}.{}.{}.tmp",
            path.file_name().and_then(|v| v.to_str()).unwrap_or("audio"),
            std::process::id(),
            TEMPORARY_COUNTER.fetch_add(1, Ordering::Relaxed),
        ));
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(file) => {
                temporary = Some((candidate, file));
                break;
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error.into()),
        }
    }
    let (temporary, mut file) = temporary.ok_or_else(|| {
        crate::error::EngineError::new("IO_ERROR", "could not allocate a temporary artifact")
    })?;
    if let Err(error) = (|| -> std::io::Result<()> {
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&temporary, path)?;
        File::open(parent)?.sync_all()?;
        Ok(())
    })() {
        let _ = fs::remove_file(&temporary);
        return Err(error.into());
    }
    Ok(())
}
