//! Project-local disk maintenance. Stable renders, the source registry,
//! lock files, quarantine, and unrecognized layouts are never candidates.
use super::{OBJECT_COUNTER, ObjectKind};
use crate::artifact::paths::require_absolute_root;
use crate::error::{EngineError, Result};
use serde_json::{Value, json};
use std::fs::{self, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::time::SystemTime;

const MIB: u64 = 1 << 20;
const KINDS: &[ObjectKind] = &[
    ObjectKind::Render,
    ObjectKind::DecodedAsset,
    ObjectKind::Materialization,
    ObjectKind::Checkpoint,
    ObjectKind::AnalysisTap,
    ObjectKind::Dependency,
    ObjectKind::SourceQuery,
    ObjectKind::ClipPreparation,
];

pub(crate) fn limit() -> Result<u64> {
    let Some(value) = std::env::var_os("AUDIOCODE_RENDER_CACHE_MIB") else {
        return Ok(512 * MIB);
    };
    value
        .to_str()
        .and_then(|v| v.parse::<u64>().ok())
        .and_then(|n| n.checked_mul(MIB))
        .ok_or_else(|| {
            EngineError::new(
                "INVALID_CACHE_LIMIT",
                "AUDIOCODE_RENDER_CACHE_MIB must be a nonnegative whole number of MiB",
            )
        })
}

#[derive(PartialEq, Eq)]
struct Entry {
    path: PathBuf,
    lock: PathBuf,
    kind: &'static str,
    bytes: u64,
    used: SystemTime,
}

fn real_dir(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| m.is_dir())
}

fn hash(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}

fn directories(parent: &Path) -> io::Result<Vec<(String, PathBuf)>> {
    if !real_dir(parent) {
        return Ok(vec![]);
    }
    let mut result = vec![];
    for child in fs::read_dir(parent)? {
        let child = child?;
        if child.file_type()?.is_dir()
            && let Ok(name) = child.file_name().into_string()
        {
            result.push((name, child.path()));
        }
    }
    Ok(result)
}

// Only complete, flat objects with the engine's exact known file sets.
// Recognize the old three-file render form for cleanup across upgrades.
fn inspect(path: &Path, kind: &'static str, lock: &Path) -> io::Result<Option<Entry>> {
    let meta = fs::symlink_metadata(path)?;
    if !meta.is_dir() {
        return Ok(None);
    }
    let mut files = vec![];
    let mut bytes = 0;
    for file in fs::read_dir(path)? {
        let file = file?;
        let meta = fs::symlink_metadata(file.path())?;
        if !meta.is_file() {
            return Ok(None);
        }
        bytes += meta.len();
        files.push(file.file_name().to_string_lossy().into_owned());
    }
    files.sort();
    let known = match kind {
        "renders" if files == ["audio.wav", "manifest.json", "native.pcm"] => true,
        "renders" | "assets" | "materializations" | "dependencies" | "clip-preparations" => {
            files == ["manifest.json", "native.pcm"]
        }
        "states" => files == ["manifest.json", "state.json"],
        "analysis-taps" => {
            files
                == [
                    "contributor-spectrum.f64le",
                    "phase-spectrum.f64le",
                    "report.json",
                ]
        }
        "source-queries" => files == ["report.json"],
        _ => false,
    };
    Ok(known.then(|| Entry {
        path: path.to_owned(),
        lock: lock.to_owned(),
        kind,
        bytes,
        used: meta.modified().unwrap_or(SystemTime::UNIX_EPOCH),
    }))
}

fn inventory(root: &Path, renders_only: bool) -> Result<Vec<Entry>> {
    require_absolute_root(root, "artifact root")?;
    if fs::symlink_metadata(root).is_ok_and(|m| !m.is_dir())
        || fs::symlink_metadata(root.join("cache")).is_ok_and(|m| !m.is_dir())
    {
        return Err(EngineError::new(
            "INVALID_CAPABILITY_ROOT",
            "cache root must be a real directory",
        ));
    }
    let mut entries = vec![];
    for (schema, dir) in directories(&root.join("cache"))? {
        if !schema.strip_prefix("schema-").is_some_and(|s| {
            s.split('_')
                .all(|n| !n.is_empty() && n.bytes().all(|c| c.is_ascii_digit()))
        }) {
            continue;
        }
        for (profile, base) in directories(&dir)? {
            if !profile.strip_prefix("profile-").is_some_and(hash) || !real_dir(&base.join("locks"))
            {
                continue;
            }
            for object in KINDS {
                let kind = object.directory();
                if renders_only && kind != "renders" {
                    continue;
                }
                for (id, path) in directories(&base.join(kind))? {
                    if !hash(&id) {
                        continue;
                    }
                    let lock = base.join("locks").join(format!("{kind}-{id}.lock"));
                    if !fs::symlink_metadata(&lock).is_ok_and(|m| m.is_file()) {
                        continue;
                    }
                    match inspect(&path, kind, &lock) {
                        Ok(Some(entry)) => entries.push(entry),
                        Ok(None) => {}
                        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                        Err(e) => return Err(e.into()),
                    }
                }
            }
        }
    }
    Ok(entries)
}

impl Entry {
    fn remove(&self, dry: bool) -> io::Result<bool> {
        // Match the publisher's OS lock and never wait for in-flight work.
        let mut options = OpenOptions::new();
        options.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NOFOLLOW);
        }
        let lock = options.open(&self.lock)?;
        if lock.try_lock().is_err() {
            return Ok(false);
        }
        if inspect(&self.path, self.kind, &self.lock)?.as_ref() != Some(self) {
            return Ok(false);
        }
        if !dry {
            let name = self.path.file_name().unwrap().to_string_lossy();
            let retired = self.path.with_file_name(format!(
                ".{name}.tmp-evict-{}-{}",
                std::process::id(),
                OBJECT_COUNTER.fetch_add(1, Ordering::Relaxed)
            ));
            fs::rename(&self.path, &retired)?;
            // A killed process leaves an ordinary abandoned publication,
            // recoverable by the next same-key writer.
            fs::remove_dir_all(retired)?;
        }
        Ok(true)
    }
}

fn sweep(entries: &mut [Entry], budget: u64, dry: bool) -> Result<(u64, usize, usize)> {
    let total: u64 = entries.iter().map(|e| e.bytes).sum();
    let mut freed = 0;
    let mut count = 0;
    let mut busy = 0;
    if total > budget {
        entries.sort_by_key(|e| e.used);
        for entry in entries {
            if total - freed <= budget {
                break;
            }
            match entry.remove(dry) {
                Ok(true) => {
                    freed += entry.bytes;
                    count += 1;
                }
                Ok(false) => busy += 1,
                Err(e) if e.kind() == io::ErrorKind::NotFound => busy += 1,
                Err(e) => return Err(e.into()),
            }
        }
    }
    Ok((freed, count, busy))
}

pub(crate) fn trim(root: &Path, budget: u64) -> Result<()> {
    sweep(&mut inventory(root, true)?, budget, false)?;
    Ok(())
}

pub(crate) fn command(root: &Path, action: &str) -> Result<Value> {
    let budget = limit()?;
    let mut entries = inventory(root, false)?;
    let total: u64 = entries.iter().map(|e| e.bytes).sum();
    let renders: u64 = entries
        .iter()
        .filter(|e| e.kind == "renders")
        .map(|e| e.bytes)
        .sum();
    let (eligible, count, busy) = match action {
        "inspect" => (0, 0, 0),
        "clean" | "dry-run" => sweep(&mut entries, 0, action == "dry-run")?,
        _ => return Err(EngineError::new("INVALID_COMMAND", "unknown cache action")),
    };
    let removed = if action == "clean" { eligible } else { 0 };
    Ok(
        json!({"ok":true,"action":action,"directory":root.join("cache"),"renderLimitBytes":budget,
        "renderBytes":renders,"bytesBefore":total,"objectsBefore":entries.len(),
        "selectedObjects":count,"selectedBytes":eligible,"skippedBusy":busy,
        "removedBytes":removed,"bytesAfter":total-removed}),
    )
}

#[cfg(all(test, unix))]
mod tests {
    use super::super::{RenderCacheGuard, RenderObject};
    use super::*;
    use std::os::unix::fs::symlink;
    use std::time::Duration;

    #[test]
    fn clean_recognizes_retired_session_objects_without_a_session_writer() {
        let root = std::env::temp_dir().join(format!(
            "audio-engine-legacy-session-cache-{}-{}",
            std::process::id(),
            OBJECT_COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        let profile = root
            .join("cache/schema-2_28")
            .join(format!("profile-{}", "a".repeat(64)));
        let id = "b".repeat(64);
        fs::create_dir_all(profile.join("locks")).unwrap();
        for (kind, payload) in [("dependencies", "native.pcm"), ("states", "state.json")] {
            let object = profile.join(kind).join(&id);
            fs::create_dir_all(&object).unwrap();
            fs::write(object.join("manifest.json"), b"{}").unwrap();
            fs::write(object.join(payload), b"data").unwrap();
            fs::write(profile.join(format!("locks/{kind}-{id}.lock")), []).unwrap();
        }
        trim(&root, 0).unwrap();
        assert_eq!(command(&root, "dry-run").unwrap()["selectedObjects"], 2);
        assert_eq!(command(&root, "clean").unwrap()["removedBytes"], 12);
        assert_eq!(command(&root, "inspect").unwrap()["objectsBefore"], 0);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn maintenance_respects_identity_access_time_locks_and_unmanaged_files() {
        let root = std::env::temp_dir().join(format!(
            "audio-engine-cache-maintenance-unit-{}-{}",
            std::process::id(),
            OBJECT_COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&root).unwrap();
        assert_eq!(command(&root, "inspect").unwrap()["objectsBefore"], 0);
        assert!(!root.join("cache").exists());
        let make = |profile: &str, id: &str| {
            let guard = RenderCacheGuard::acquire(
                &root,
                "2.28",
                &format!("sha256:{}", profile.repeat(64)),
                &format!("sha256:{}", id.repeat(64)),
            )
            .unwrap();
            guard
                .publish(&RenderObject {
                    pcm: vec![0; 100],
                    manifest: vec![1; 10],
                })
                .unwrap();
            File::open(&guard.0.object_path)
                .unwrap()
                .set_modified(SystemTime::UNIX_EPOCH + Duration::from_secs(60))
                .unwrap();
            guard
        };
        use std::fs::File;
        let old = make("a", "1").0.object_path;
        fs::write(old.join("audio.wav"), [1; 5]).unwrap();
        let recent = make("b", "2");
        recent.touch();
        let fresh = recent.0.object_path.clone();
        drop(recent);
        let busy = make("a", "3");
        let unexpected = make("a", "4").0.object_path;
        fs::write(unexpected.join("keep.wav"), [3]).unwrap();
        let linked = make("a", "5").0.object_path;
        fs::remove_file(linked.join("native.pcm")).unwrap();
        symlink(old.join("native.pcm"), linked.join("native.pcm")).unwrap();
        let source = root.join("assets");
        fs::create_dir(&source).unwrap();
        fs::write(source.join("sample.wav"), [2]).unwrap();
        symlink(&source, root.join("cache/schema-0_1")).unwrap();
        let dry = command(&root, "dry-run").unwrap();
        assert_eq!(dry["selectedBytes"], 225);
        assert_eq!(dry["skippedBusy"], 1);
        assert_eq!(dry["bytesAfter"], 335);
        assert!(old.is_dir());
        trim(&root, 220).unwrap();
        assert!(!old.exists() && fresh.exists() && busy.0.object_path.exists());
        drop(busy);
        let cleaned = command(&root, "clean").unwrap();
        assert_eq!(cleaned["removedBytes"], 220);
        assert_eq!(command(&root, "clean").unwrap()["removedBytes"], 0);
        assert_eq!(fs::read(source.join("sample.wav")).unwrap(), [2]);
        assert!(linked.join("native.pcm").is_symlink() && unexpected.join("keep.wav").is_file());
        fs::remove_dir_all(&root).unwrap();
    }
}
