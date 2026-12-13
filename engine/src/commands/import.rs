//! The `import` command: decode a source WAV, store its content-addressed
//! object, and record it in the project's `manifest.lock`.

use crate::artifact::paths::require_absolute_root;
use crate::assets::registry::{store_object, update_lockfile, validate_logical_name};
use crate::audio::buffer::hash_pcm;
use crate::audio::wav::decode_wav;
use crate::error::Result;
use crate::ir::canonical::sha256_prefixed;
use crate::ir::types::AssetIr;
use std::fs;
use std::path::PathBuf;

pub struct ImportCommand {
    pub source: PathBuf,
    pub logical_name: String,
    pub project_root: PathBuf,
    pub artifact_root: PathBuf,
}

pub(crate) fn run(command: ImportCommand) -> Result<AssetIr> {
    require_absolute_root(&command.project_root, "project root")?;
    require_absolute_root(&command.artifact_root, "artifact root")?;
    validate_logical_name(&command.logical_name)?;
    let source_bytes = fs::read(&command.source)?;
    let audio = decode_wav(&source_bytes)?;
    let source_hash = sha256_prefixed(&source_bytes);
    let pcm_hash = hash_pcm(&audio);
    let asset = AssetIr {
        logical_name: command.logical_name.clone(),
        source_hash,
        pcm_hash: pcm_hash.clone(),
        channels: audio.channels,
        sample_rate: audio.sample_rate,
        frames: audio.frames(),
    };
    store_object(&command.artifact_root, &pcm_hash, &audio)?;
    update_lockfile(&command.artifact_root, &command.logical_name, asset.clone())?;
    Ok(asset)
}
