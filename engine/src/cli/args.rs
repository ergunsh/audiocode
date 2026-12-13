//! `--flag value` argument parsing shared by every subcommand.

use crate::error::{EngineError, Result};
use std::collections::BTreeMap;
use std::path::PathBuf;

pub(crate) fn parse_args(args: Vec<String>) -> Result<BTreeMap<String, String>> {
    let mut result = BTreeMap::new();
    let mut index = 0;
    while index < args.len() {
        let key = &args[index];
        if !key.starts_with("--") || index + 1 >= args.len() {
            return Err(EngineError::new(
                "INVALID_COMMAND",
                format!("invalid argument: {key}"),
            ));
        }
        result.insert(key.clone(), args[index + 1].clone());
        index += 2;
    }
    Ok(result)
}

pub(crate) fn required<'a>(options: &'a BTreeMap<String, String>, key: &str) -> Result<&'a str> {
    options
        .get(key)
        .map(String::as_str)
        .ok_or_else(|| EngineError::new("INVALID_COMMAND", format!("missing {key}")))
}

pub(crate) fn required_path(options: &BTreeMap<String, String>, key: &str) -> Result<PathBuf> {
    Ok(PathBuf::from(required(options, key)?))
}
