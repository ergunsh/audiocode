//! Profile/schema-namespaced immutable cache objects.
//!
//! This module owns the shared store protocol: safe names, an OS-released
//! same-key lock, exact object shape, unique flushed temporaries, atomic
//! directory publication, interrupted-write cleanup, and quarantine. Object
//! consumers remain responsible for semantic validation of their bytes.

pub(crate) mod storage;

use crate::artifact::atomic::atomic_write;
use crate::error::{EngineError, Result};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

static OBJECT_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Default)]
pub(crate) struct CacheReport {
    hits: BTreeSet<String>,
    misses: BTreeSet<String>,
    diagnostics: Vec<Value>,
}

impl CacheReport {
    pub(crate) fn hit(&mut self, key: String) {
        if !self.misses.contains(&key) {
            self.hits.insert(key);
        }
    }

    pub(crate) fn miss(&mut self, key: String) {
        self.hits.remove(&key);
        self.misses.insert(key);
    }

    pub(crate) fn corrupt(&mut self, key: &str, reason: String, quarantine: &Path) {
        self.miss(key.to_owned());
        self.diagnostics.push(json!({
            "severity": "warning",
            "code": "CACHE_CORRUPT",
            "message": "a corrupt cache object was quarantined before rebuild",
            "details": {
                "cacheKey": key,
                "reason": reason,
                "quarantinePath": quarantine,
            },
        }));
    }

    pub(crate) fn hits(&self) -> Vec<String> {
        self.hits.iter().cloned().collect()
    }

    pub(crate) fn misses(&self) -> Vec<String> {
        self.misses.iter().cloned().collect()
    }

    pub(crate) fn diagnostics(&self) -> Vec<Value> {
        self.diagnostics.clone()
    }
}

pub(crate) struct CacheContext<'a> {
    /// Interactive readiness must not wait for optional decoded-asset publication.
    pub(crate) decoded_assets_read_only: bool,
    /// Interactive frozen sources use verified objects or session-owned PCM.
    pub(crate) materializations_read_only: bool,
    pub(crate) preparation: Option<crate::render::preparation::PlanReservation>,
    /// One immutable configuration per instrument in this project. Placements
    /// keep their own prepared events, allocators and mutable playback state.
    pub(crate) voice_templates:
        std::collections::BTreeMap<String, crate::instrument::VoiceTemplate>,
    artifact_root: &'a Path,
    schema: &'a str,
    profile_hash: &'a str,
    pub(crate) report: CacheReport,
    pub(crate) playback: crate::audio::playback_cache::SharedPlaybackCache,
    pub(crate) clip_source_hashes: BTreeMap<std::sync::Arc<str>, String>,
}

impl<'a> CacheContext<'a> {
    pub(crate) fn new(artifact_root: &'a Path, schema: &'a str, profile_hash: &'a str) -> Self {
        Self {
            artifact_root,
            schema,
            profile_hash,
            preparation: None,
            decoded_assets_read_only: false,
            materializations_read_only: false,
            voice_templates: std::collections::BTreeMap::new(),
            report: CacheReport::default(),
            playback: crate::audio::playback_cache::SharedPlaybackCache::default(),
            clip_source_hashes: BTreeMap::new(),
        }
    }

    pub(crate) fn artifact_root(&self) -> &Path {
        self.artifact_root
    }

    pub(crate) fn schema(&self) -> &str {
        self.schema
    }

    pub(crate) fn profile_hash(&self) -> &str {
        self.profile_hash
    }

    pub(crate) fn render_guard(&self, render_hash: &str) -> Result<RenderCacheGuard> {
        RenderCacheGuard::acquire(
            self.artifact_root,
            self.schema,
            self.profile_hash,
            render_hash,
        )
    }

    pub(crate) fn decoded_asset_guard(&self, pcm_hash: &str) -> Result<DecodedAssetCacheGuard> {
        DecodedAssetCacheGuard::acquire(
            self.artifact_root,
            self.schema,
            self.profile_hash,
            pcm_hash,
        )
    }

    pub(crate) fn materialization_guard(
        &self,
        materialization_hash: &str,
    ) -> Result<MaterializationCacheGuard> {
        MaterializationCacheGuard::acquire(
            self.artifact_root,
            self.schema,
            self.profile_hash,
            materialization_hash,
        )
    }

    pub(crate) fn checkpoint_guard(&self, checkpoint_hash: &str) -> Result<CheckpointCacheGuard> {
        CheckpointCacheGuard::acquire(
            self.artifact_root,
            self.schema,
            self.profile_hash,
            checkpoint_hash,
        )
    }

    pub(crate) fn analysis_tap_guard(&self, tap_hash: &str) -> Result<AnalysisTapCacheGuard> {
        AnalysisTapCacheGuard::acquire(self.artifact_root, self.schema, self.profile_hash, tap_hash)
    }

    pub(crate) fn source_query_guard(&self, query_hash: &str) -> Result<SourceQueryCacheGuard> {
        Ok(SourceQueryCacheGuard(ObjectGuard::acquire(
            self.artifact_root,
            self.schema,
            self.profile_hash,
            query_hash,
            ObjectKind::SourceQuery,
        )?))
    }

    pub(crate) fn clip_preparation_guard(&self, hash: &str) -> Result<ClipPreparationGuard> {
        Ok(ClipPreparationGuard(ObjectGuard::acquire(
            self.artifact_root,
            self.schema,
            self.profile_hash,
            hash,
            ObjectKind::ClipPreparation,
        )?))
    }

    pub(crate) fn dependency_guard(&self, dependency_hash: &str) -> Result<DependencyCacheGuard> {
        DependencyCacheGuard::acquire(
            self.artifact_root,
            self.schema,
            self.profile_hash,
            dependency_hash,
        )
    }
}

pub(crate) struct RenderObject {
    pub(crate) pcm: Vec<u8>,
    pub(crate) manifest: Vec<u8>,
}

pub(crate) struct DecodedAssetObject {
    pub(crate) pcm: Vec<u8>,
    pub(crate) manifest: Vec<u8>,
}

pub(crate) struct MaterializationObject {
    pub(crate) pcm: Vec<u8>,
    pub(crate) manifest: Vec<u8>,
}

pub(crate) struct CheckpointObject {
    pub(crate) state: Vec<u8>,
    pub(crate) manifest: Vec<u8>,
}

pub(crate) struct AnalysisTapObject {
    pub(crate) report: Vec<u8>,
    pub(crate) contributor_spectrum: Vec<u8>,
    pub(crate) phase_spectrum: Vec<u8>,
}

pub(crate) struct DependencyObject {
    pub(crate) pcm: Vec<u8>,
    pub(crate) manifest: Vec<u8>,
}

pub(crate) enum Lookup<T> {
    Miss,
    Hit(T),
    Corrupt(String),
}

#[derive(Clone, Copy)]
enum ObjectKind {
    Render,
    DecodedAsset,
    Materialization,
    Checkpoint,
    AnalysisTap,
    Dependency,
    SourceQuery,
    ClipPreparation,
}

impl ObjectKind {
    fn directory(self) -> &'static str {
        match self {
            Self::Render => "renders",
            Self::DecodedAsset => "assets",
            Self::Materialization => "materializations",
            Self::Checkpoint => "states",
            Self::AnalysisTap => "analysis-taps",
            Self::Dependency => "dependencies",
            Self::SourceQuery => "source-queries",
            Self::ClipPreparation => "clip-preparations",
        }
    }

    fn key_prefix(self) -> &'static str {
        match self {
            Self::Render => "render",
            Self::DecodedAsset => "decoded-asset",
            Self::Materialization => "materialization",
            Self::Checkpoint => "checkpoint",
            Self::AnalysisTap => "analysis-tap",
            Self::Dependency => "dependency",
            Self::SourceQuery => "source-query",
            Self::ClipPreparation => "clip-preparation",
        }
    }
}

struct ObjectGuard {
    object_path: PathBuf,
    objects_path: PathBuf,
    quarantine_path: PathBuf,
    digest: String,
    kind: ObjectKind,
    _lock: File,
}

fn digest<'a>(value: &'a str, label: &str) -> Result<&'a str> {
    let value = value
        .strip_prefix("sha256:")
        .ok_or_else(|| EngineError::new("INVALID_IR", format!("{label} hash is malformed")))?;
    if value.len() != 64
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    {
        return Err(EngineError::new(
            "INVALID_IR",
            format!("{label} hash is malformed"),
        ));
    }
    Ok(value)
}

fn schema_namespace(schema: &str) -> Result<String> {
    if schema.is_empty()
        || !schema
            .bytes()
            .all(|byte| byte.is_ascii_digit() || byte == b'.')
    {
        return Err(EngineError::new(
            "INVALID_IR",
            "schema version is malformed",
        ));
    }
    Ok(format!("schema-{}", schema.replace('.', "_")))
}

fn create_directory(path: &Path) -> Result<()> {
    fs::create_dir_all(path)?;
    let metadata = fs::symlink_metadata(path)?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(EngineError::new(
            "CACHE_CORRUPT",
            format!("cache path is not a real directory: {}", path.display()),
        ));
    }
    Ok(())
}

#[cfg(unix)]
fn lock_exclusive(file: &File) -> Result<()> {
    use std::os::fd::AsRawFd;
    let result = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX) };
    if result == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error().into())
    }
}

#[cfg(not(unix))]
fn lock_exclusive(_file: &File) -> Result<()> {
    Err(EngineError::new(
        "UNSUPPORTED_PLATFORM",
        "cache locking is not available on this platform",
    ))
}

impl ObjectGuard {
    fn acquire(
        artifact_root: &Path,
        schema: &str,
        profile_hash: &str,
        object_hash: &str,
        kind: ObjectKind,
    ) -> Result<Self> {
        let profile = digest(profile_hash, "engine profile")?;
        let object = digest(object_hash, kind.key_prefix())?.to_owned();
        let cache_path = artifact_root.join("cache");
        create_directory(&cache_path)?;
        let schema_path = cache_path.join(schema_namespace(schema)?);
        create_directory(&schema_path)?;
        let namespace = schema_path.join(format!("profile-{profile}"));
        create_directory(&namespace)?;
        let objects_path = namespace.join(kind.directory());
        let locks_path = namespace.join("locks");
        let quarantine_path = namespace.join("quarantine");
        create_directory(&objects_path)?;
        create_directory(&locks_path)?;
        create_directory(&quarantine_path)?;
        let mut lock_options = OpenOptions::new();
        lock_options
            .read(true)
            .write(true)
            .create(true)
            .truncate(false);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            lock_options.custom_flags(libc::O_NOFOLLOW);
        }
        let lock =
            lock_options.open(locks_path.join(format!("{}-{object}.lock", kind.directory())))?;
        lock_exclusive(&lock)?;
        let guard = Self {
            object_path: objects_path.join(&object),
            objects_path,
            quarantine_path,
            digest: object,
            kind,
            _lock: lock,
        };
        guard.remove_abandoned_temporaries()?;
        Ok(guard)
    }

    fn cache_key(&self) -> String {
        format!("{}:sha256:{}", self.kind.key_prefix(), self.digest)
    }

    fn remove_abandoned_temporaries(&self) -> Result<()> {
        let prefix = format!(".{}.tmp-", self.digest);
        for entry in fs::read_dir(&self.objects_path)? {
            let entry = entry?;
            if entry.file_name().to_string_lossy().starts_with(&prefix) {
                let path = entry.path();
                let metadata = fs::symlink_metadata(&path)?;
                if metadata.file_type().is_symlink() || !metadata.is_dir() {
                    fs::remove_file(path)?;
                } else {
                    fs::remove_dir_all(path)?;
                }
            }
        }
        Ok(())
    }

    fn read_regular(path: &Path) -> std::result::Result<Vec<u8>, String> {
        let metadata =
            fs::symlink_metadata(path).map_err(|error| format!("{}: {error}", path.display()))?;
        if metadata.file_type().is_symlink() || !metadata.is_file() {
            return Err(format!("{} is not a regular file", path.display()));
        }
        fs::read(path).map_err(|error| format!("{}: {error}", path.display()))
    }

    fn lookup_selected(
        &self,
        expected_names: &[&str],
        selected_names: &[&str],
    ) -> Result<Lookup<BTreeMap<String, Vec<u8>>>> {
        let metadata = match fs::symlink_metadata(&self.object_path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok(Lookup::Miss);
            }
            Err(error) => return Err(error.into()),
        };
        if metadata.file_type().is_symlink() || !metadata.is_dir() {
            return Ok(Lookup::Corrupt("cache object is not a directory".into()));
        }
        let mut names = fs::read_dir(&self.object_path)?
            .map(|entry| entry.map(|entry| entry.file_name().to_string_lossy().into_owned()))
            .collect::<std::io::Result<Vec<_>>>()?;
        names.sort();
        let mut expected = expected_names.to_vec();
        expected.sort();
        if names.iter().map(String::as_str).collect::<Vec<_>>() != expected {
            return Ok(Lookup::Corrupt(
                "cache object does not contain exactly the required files".into(),
            ));
        }
        let mut files = BTreeMap::new();
        for name in expected_names {
            let path = self.object_path.join(name);
            let metadata = match fs::symlink_metadata(&path) {
                Ok(metadata) => metadata,
                Err(error) => return Ok(Lookup::Corrupt(format!("{}: {error}", path.display()))),
            };
            if metadata.file_type().is_symlink() || !metadata.is_file() {
                return Ok(Lookup::Corrupt(format!(
                    "{} is not a regular file",
                    path.display()
                )));
            }
            if selected_names.contains(name) {
                match Self::read_regular(&path) {
                    Ok(bytes) => {
                        files.insert((*name).to_owned(), bytes);
                    }
                    Err(reason) => return Ok(Lookup::Corrupt(reason)),
                }
            }
        }
        Ok(Lookup::Hit(files))
    }

    fn lookup(&self, expected_names: &[&str]) -> Result<Lookup<BTreeMap<String, Vec<u8>>>> {
        self.lookup_selected(expected_names, expected_names)
    }

    fn quarantine(&self, reason: &str) -> Result<PathBuf> {
        let suffix = format!(
            "{}-{}-{}-{}",
            self.kind.directory(),
            self.digest,
            std::process::id(),
            OBJECT_COUNTER.fetch_add(1, Ordering::Relaxed),
        );
        let destination = self.quarantine_path.join(&suffix);
        fs::rename(&self.object_path, &destination)?;
        let recorded_at = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis();
        atomic_write(
            &self.quarantine_path.join(format!("{suffix}.json")),
            format!(
                "{}\n",
                serde_json::to_string(&json!({
                    "code": "CACHE_CORRUPT",
                    "object": self.cache_key(),
                    "reason": reason,
                    "recordedAtUnixMs": recorded_at,
                }))?
            )
            .as_bytes(),
        )?;
        Ok(destination)
    }

    fn publish(&self, files: &[(&str, &[u8])]) -> Result<()> {
        if self.object_path.exists() {
            return Err(EngineError::new(
                "CACHE_CORRUPT",
                "cache object appeared during locked publication",
            ));
        }
        let temporary = self.objects_path.join(format!(
            ".{}.tmp-{}-{}",
            self.digest,
            std::process::id(),
            OBJECT_COUNTER.fetch_add(1, Ordering::Relaxed),
        ));
        fs::create_dir(&temporary)?;
        let result = (|| -> Result<()> {
            for (name, bytes) in files {
                atomic_write(&temporary.join(name), bytes)?;
            }
            File::open(&temporary)?.sync_all()?;
            fs::rename(&temporary, &self.object_path)?;
            File::open(&self.objects_path)?.sync_all()?;
            Ok(())
        })();
        if result.is_err() {
            let _ = fs::remove_dir_all(&temporary);
        }
        result
    }

    fn retire(&self) -> Result<bool> {
        let metadata = match fs::symlink_metadata(&self.object_path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
            Err(error) => return Err(error.into()),
        };
        if metadata.file_type().is_symlink() || !metadata.is_dir() {
            fs::remove_file(&self.object_path)?;
        } else {
            fs::remove_dir_all(&self.object_path)?;
        }
        File::open(&self.objects_path)?.sync_all()?;
        Ok(true)
    }
}

/// Read an immutable cache object without creating namespace directories,
/// acquiring locks, cleaning abandoned publishers, or quarantining failures.
/// Estimation uses this path so merely asking about work can never change the
/// store it is inspecting.
fn lookup_read_only(
    artifact_root: &Path,
    schema: &str,
    profile_hash: &str,
    object_hash: &str,
    kind: ObjectKind,
    expected_names: &[&str],
) -> Result<Lookup<BTreeMap<String, Vec<u8>>>> {
    let profile = digest(profile_hash, "engine profile")?;
    let object = digest(object_hash, kind.key_prefix())?;
    let object_path = artifact_root
        .join("cache")
        .join(schema_namespace(schema)?)
        .join(format!("profile-{profile}"))
        .join(kind.directory())
        .join(object);
    let metadata = match fs::symlink_metadata(&object_path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Lookup::Miss),
        Err(error) => return Err(error.into()),
    };
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Ok(Lookup::Corrupt("cache object is not a directory".into()));
    }
    let mut names = fs::read_dir(&object_path)?
        .map(|entry| entry.map(|entry| entry.file_name().to_string_lossy().into_owned()))
        .collect::<std::io::Result<Vec<_>>>()?;
    names.sort();
    let mut expected = expected_names.to_vec();
    expected.sort();
    if names.iter().map(String::as_str).collect::<Vec<_>>() != expected {
        return Ok(Lookup::Corrupt(
            "cache object does not contain exactly the required files".into(),
        ));
    }
    let mut files = BTreeMap::new();
    for name in expected_names {
        let path = object_path.join(name);
        match ObjectGuard::read_regular(&path) {
            Ok(bytes) => {
                files.insert((*name).to_owned(), bytes);
            }
            Err(reason) => return Ok(Lookup::Corrupt(reason)),
        }
    }
    Ok(Lookup::Hit(files))
}

pub(crate) fn read_render(
    artifact_root: &Path,
    schema: &str,
    profile_hash: &str,
    render_hash: &str,
) -> Result<Lookup<RenderObject>> {
    Ok(
        match lookup_read_only(
            artifact_root,
            schema,
            profile_hash,
            render_hash,
            ObjectKind::Render,
            &["native.pcm", "manifest.json"],
        )? {
            Lookup::Miss => Lookup::Miss,
            Lookup::Corrupt(reason) => Lookup::Corrupt(reason),
            Lookup::Hit(mut files) => Lookup::Hit(RenderObject {
                pcm: files.remove("native.pcm").unwrap(),
                manifest: files.remove("manifest.json").unwrap(),
            }),
        },
    )
}

pub(crate) fn read_checkpoint(
    artifact_root: &Path,
    schema: &str,
    profile_hash: &str,
    checkpoint_hash: &str,
) -> Result<Lookup<CheckpointObject>> {
    Ok(
        match lookup_read_only(
            artifact_root,
            schema,
            profile_hash,
            checkpoint_hash,
            ObjectKind::Checkpoint,
            &["state.json", "manifest.json"],
        )? {
            Lookup::Miss => Lookup::Miss,
            Lookup::Corrupt(reason) => Lookup::Corrupt(reason),
            Lookup::Hit(mut files) => Lookup::Hit(CheckpointObject {
                state: files.remove("state.json").unwrap(),
                manifest: files.remove("manifest.json").unwrap(),
            }),
        },
    )
}

pub(crate) fn read_decoded_asset(
    artifact_root: &Path,
    schema: &str,
    profile_hash: &str,
    pcm_hash: &str,
) -> Result<Lookup<DecodedAssetObject>> {
    Ok(
        match lookup_read_only(
            artifact_root,
            schema,
            profile_hash,
            pcm_hash,
            ObjectKind::DecodedAsset,
            &["native.pcm", "manifest.json"],
        )? {
            Lookup::Miss => Lookup::Miss,
            Lookup::Corrupt(reason) => Lookup::Corrupt(reason),
            Lookup::Hit(mut files) => Lookup::Hit(DecodedAssetObject {
                pcm: files.remove("native.pcm").unwrap(),
                manifest: files.remove("manifest.json").unwrap(),
            }),
        },
    )
}

pub(crate) fn read_materialization(
    artifact_root: &Path,
    schema: &str,
    profile_hash: &str,
    materialization_hash: &str,
) -> Result<Lookup<MaterializationObject>> {
    Ok(
        match lookup_read_only(
            artifact_root,
            schema,
            profile_hash,
            materialization_hash,
            ObjectKind::Materialization,
            &["native.pcm", "manifest.json"],
        )? {
            Lookup::Miss => Lookup::Miss,
            Lookup::Corrupt(reason) => Lookup::Corrupt(reason),
            Lookup::Hit(mut files) => Lookup::Hit(MaterializationObject {
                pcm: files.remove("native.pcm").unwrap(),
                manifest: files.remove("manifest.json").unwrap(),
            }),
        },
    )
}

pub(crate) fn read_analysis_tap(
    artifact_root: &Path,
    schema: &str,
    profile_hash: &str,
    tap_hash: &str,
) -> Result<Lookup<AnalysisTapObject>> {
    Ok(
        match lookup_read_only(
            artifact_root,
            schema,
            profile_hash,
            tap_hash,
            ObjectKind::AnalysisTap,
            &[
                "report.json",
                "contributor-spectrum.f64le",
                "phase-spectrum.f64le",
            ],
        )? {
            Lookup::Miss => Lookup::Miss,
            Lookup::Corrupt(reason) => Lookup::Corrupt(reason),
            Lookup::Hit(mut files) => Lookup::Hit(AnalysisTapObject {
                report: files.remove("report.json").unwrap(),
                contributor_spectrum: files.remove("contributor-spectrum.f64le").unwrap(),
                phase_spectrum: files.remove("phase-spectrum.f64le").unwrap(),
            }),
        },
    )
}

pub(crate) struct RenderCacheGuard(ObjectGuard);

impl RenderCacheGuard {
    fn acquire(
        artifact_root: &Path,
        schema: &str,
        profile_hash: &str,
        render_hash: &str,
    ) -> Result<Self> {
        Ok(Self(ObjectGuard::acquire(
            artifact_root,
            schema,
            profile_hash,
            render_hash,
            ObjectKind::Render,
        )?))
    }

    pub(crate) fn lookup(&self) -> Result<Lookup<RenderObject>> {
        Ok(match self.0.lookup(&["native.pcm", "manifest.json"])? {
            Lookup::Miss => Lookup::Miss,
            Lookup::Corrupt(reason) => Lookup::Corrupt(reason),
            Lookup::Hit(mut files) => Lookup::Hit(RenderObject {
                pcm: files.remove("native.pcm").unwrap(),
                manifest: files.remove("manifest.json").unwrap(),
            }),
        })
    }

    pub(crate) fn quarantine(&self, reason: &str) -> Result<PathBuf> {
        self.0.quarantine(reason)
    }

    pub(crate) fn touch(&self) {
        // Estimates use read_render and never update recency.
        if let Ok(directory) = File::open(&self.0.object_path) {
            let _ = directory.set_modified(SystemTime::now());
        }
    }

    pub(crate) fn publish(&self, object: &RenderObject) -> Result<()> {
        if (object.pcm.len() + object.manifest.len()) as u64 > storage::limit()? {
            return Ok(());
        }
        self.0.publish(&[
            ("native.pcm", &object.pcm),
            ("manifest.json", &object.manifest),
        ])
    }
}

pub(crate) struct DecodedAssetCacheGuard(ObjectGuard);

impl DecodedAssetCacheGuard {
    fn acquire(
        artifact_root: &Path,
        schema: &str,
        profile_hash: &str,
        pcm_hash: &str,
    ) -> Result<Self> {
        Ok(Self(ObjectGuard::acquire(
            artifact_root,
            schema,
            profile_hash,
            pcm_hash,
            ObjectKind::DecodedAsset,
        )?))
    }

    pub(crate) fn cache_key(&self) -> String {
        self.0.cache_key()
    }

    pub(crate) fn lookup(&self) -> Result<Lookup<DecodedAssetObject>> {
        Ok(match self.0.lookup(&["native.pcm", "manifest.json"])? {
            Lookup::Miss => Lookup::Miss,
            Lookup::Corrupt(reason) => Lookup::Corrupt(reason),
            Lookup::Hit(mut files) => Lookup::Hit(DecodedAssetObject {
                pcm: files.remove("native.pcm").unwrap(),
                manifest: files.remove("manifest.json").unwrap(),
            }),
        })
    }

    pub(crate) fn quarantine(&self, reason: &str) -> Result<PathBuf> {
        self.0.quarantine(reason)
    }

    pub(crate) fn publish(&self, object: &DecodedAssetObject) -> Result<()> {
        self.0.publish(&[
            ("native.pcm", &object.pcm),
            ("manifest.json", &object.manifest),
        ])
    }
}

pub(crate) struct MaterializationCacheGuard(ObjectGuard);

pub(crate) struct ClipPreparationGuard(ObjectGuard);

impl ClipPreparationGuard {
    pub(crate) fn cache_key(&self) -> String {
        self.0.cache_key()
    }
    pub(crate) fn lookup(&self) -> Result<Lookup<DecodedAssetObject>> {
        Ok(match self.0.lookup(&["native.pcm", "manifest.json"])? {
            Lookup::Miss => Lookup::Miss,
            Lookup::Corrupt(reason) => Lookup::Corrupt(reason),
            Lookup::Hit(mut files) => Lookup::Hit(DecodedAssetObject {
                pcm: files.remove("native.pcm").unwrap(),
                manifest: files.remove("manifest.json").unwrap(),
            }),
        })
    }
    pub(crate) fn quarantine(&self, reason: &str) -> Result<PathBuf> {
        self.0.quarantine(reason)
    }
    pub(crate) fn publish(&self, object: &DecodedAssetObject) -> Result<()> {
        self.0.publish(&[
            ("native.pcm", &object.pcm),
            ("manifest.json", &object.manifest),
        ])
    }
}

impl MaterializationCacheGuard {
    fn acquire(
        artifact_root: &Path,
        schema: &str,
        profile_hash: &str,
        materialization_hash: &str,
    ) -> Result<Self> {
        Ok(Self(ObjectGuard::acquire(
            artifact_root,
            schema,
            profile_hash,
            materialization_hash,
            ObjectKind::Materialization,
        )?))
    }

    pub(crate) fn cache_key(&self) -> String {
        self.0.cache_key()
    }

    pub(crate) fn lookup(&self) -> Result<Lookup<MaterializationObject>> {
        Ok(match self.0.lookup(&["native.pcm", "manifest.json"])? {
            Lookup::Miss => Lookup::Miss,
            Lookup::Corrupt(reason) => Lookup::Corrupt(reason),
            Lookup::Hit(mut files) => Lookup::Hit(MaterializationObject {
                pcm: files.remove("native.pcm").unwrap(),
                manifest: files.remove("manifest.json").unwrap(),
            }),
        })
    }

    pub(crate) fn quarantine(&self, reason: &str) -> Result<PathBuf> {
        self.0.quarantine(reason)
    }

    pub(crate) fn publish(&self, object: &MaterializationObject) -> Result<()> {
        self.0.publish(&[
            ("native.pcm", &object.pcm),
            ("manifest.json", &object.manifest),
        ])
    }
}

pub(crate) struct CheckpointCacheGuard(ObjectGuard);

impl CheckpointCacheGuard {
    fn acquire(
        artifact_root: &Path,
        schema: &str,
        profile_hash: &str,
        checkpoint_hash: &str,
    ) -> Result<Self> {
        Ok(Self(ObjectGuard::acquire(
            artifact_root,
            schema,
            profile_hash,
            checkpoint_hash,
            ObjectKind::Checkpoint,
        )?))
    }

    pub(crate) fn cache_key(&self) -> String {
        self.0.cache_key()
    }

    pub(crate) fn lookup(&self) -> Result<Lookup<CheckpointObject>> {
        Ok(match self.0.lookup(&["state.json", "manifest.json"])? {
            Lookup::Miss => Lookup::Miss,
            Lookup::Corrupt(reason) => Lookup::Corrupt(reason),
            Lookup::Hit(mut files) => Lookup::Hit(CheckpointObject {
                state: files.remove("state.json").unwrap(),
                manifest: files.remove("manifest.json").unwrap(),
            }),
        })
    }

    pub(crate) fn quarantine(&self, reason: &str) -> Result<PathBuf> {
        self.0.quarantine(reason)
    }

    pub(crate) fn publish(&self, object: &CheckpointObject) -> Result<()> {
        self.0.publish(&[
            ("state.json", &object.state),
            ("manifest.json", &object.manifest),
        ])
    }

    pub(crate) fn retire(&self) -> Result<bool> {
        self.0.retire()
    }
}

pub(crate) struct AnalysisTapCacheGuard(ObjectGuard);

impl AnalysisTapCacheGuard {
    fn acquire(
        artifact_root: &Path,
        schema: &str,
        profile_hash: &str,
        tap_hash: &str,
    ) -> Result<Self> {
        Ok(Self(ObjectGuard::acquire(
            artifact_root,
            schema,
            profile_hash,
            tap_hash,
            ObjectKind::AnalysisTap,
        )?))
    }

    pub(crate) fn cache_key(&self) -> String {
        self.0.cache_key()
    }

    pub(crate) fn lookup(&self) -> Result<Lookup<AnalysisTapObject>> {
        Ok(
            match self.0.lookup(&[
                "report.json",
                "contributor-spectrum.f64le",
                "phase-spectrum.f64le",
            ])? {
                Lookup::Miss => Lookup::Miss,
                Lookup::Corrupt(reason) => Lookup::Corrupt(reason),
                Lookup::Hit(mut files) => Lookup::Hit(AnalysisTapObject {
                    report: files.remove("report.json").unwrap(),
                    contributor_spectrum: files.remove("contributor-spectrum.f64le").unwrap(),
                    phase_spectrum: files.remove("phase-spectrum.f64le").unwrap(),
                }),
            },
        )
    }

    pub(crate) fn lookup_report(&self) -> Result<Lookup<Vec<u8>>> {
        Ok(
            match self.0.lookup_selected(
                &[
                    "report.json",
                    "contributor-spectrum.f64le",
                    "phase-spectrum.f64le",
                ],
                &["report.json"],
            )? {
                Lookup::Miss => Lookup::Miss,
                Lookup::Corrupt(reason) => Lookup::Corrupt(reason),
                Lookup::Hit(mut files) => Lookup::Hit(files.remove("report.json").unwrap()),
            },
        )
    }

    pub(crate) fn quarantine(&self, reason: &str) -> Result<PathBuf> {
        self.0.quarantine(reason)
    }

    pub(crate) fn publish(&self, object: &AnalysisTapObject) -> Result<()> {
        self.0.publish(&[
            ("report.json", &object.report),
            ("contributor-spectrum.f64le", &object.contributor_spectrum),
            ("phase-spectrum.f64le", &object.phase_spectrum),
        ])
    }
}

pub(crate) struct DependencyCacheGuard(ObjectGuard);

impl DependencyCacheGuard {
    fn acquire(
        artifact_root: &Path,
        schema: &str,
        profile_hash: &str,
        dependency_hash: &str,
    ) -> Result<Self> {
        Ok(Self(ObjectGuard::acquire(
            artifact_root,
            schema,
            profile_hash,
            dependency_hash,
            ObjectKind::Dependency,
        )?))
    }

    pub(crate) fn lookup(&self) -> Result<Lookup<DependencyObject>> {
        Ok(match self.0.lookup(&["native.pcm", "manifest.json"])? {
            Lookup::Miss => Lookup::Miss,
            Lookup::Corrupt(reason) => Lookup::Corrupt(reason),
            Lookup::Hit(mut files) => Lookup::Hit(DependencyObject {
                pcm: files.remove("native.pcm").unwrap(),
                manifest: files.remove("manifest.json").unwrap(),
            }),
        })
    }

    pub(crate) fn quarantine(&self, reason: &str) -> Result<PathBuf> {
        self.0.quarantine(reason)
    }

    pub(crate) fn publish(&self, object: &DependencyObject) -> Result<()> {
        self.0.publish(&[
            ("native.pcm", &object.pcm),
            ("manifest.json", &object.manifest),
        ])
    }

    pub(crate) fn retire(&self) -> Result<bool> {
        self.0.retire()
    }
}

/// Small checksummed source analysis objects; PCM remains in its existing store.
pub(crate) struct SourceQueryCacheGuard(ObjectGuard);

impl SourceQueryCacheGuard {
    pub(crate) fn cache_key(&self) -> String {
        self.0.cache_key()
    }

    pub(crate) fn lookup(&self) -> Result<Lookup<Vec<u8>>> {
        // Reject oversized corrupt reports before the generic store reads bytes.
        if let Ok(metadata) = fs::symlink_metadata(self.0.object_path.join("report.json"))
            && metadata.len() > 1_048_576
        {
            return Ok(Lookup::Corrupt(
                "source query report exceeds 1 MiB".to_owned(),
            ));
        }
        Ok(match self.0.lookup(&["report.json"])? {
            Lookup::Miss => Lookup::Miss,
            Lookup::Corrupt(reason) => Lookup::Corrupt(reason),
            Lookup::Hit(mut files) => Lookup::Hit(files.remove("report.json").unwrap()),
        })
    }
    pub(crate) fn quarantine(&self, reason: &str) -> Result<PathBuf> {
        self.0.quarantine(reason)
    }
    pub(crate) fn publish(&self, report: &[u8]) -> Result<()> {
        self.0.publish(&[("report.json", report)])
    }
}
