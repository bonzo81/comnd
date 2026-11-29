//! Backup / restore / merge: the app data dir as a zip, and the two-phase
//! merge flow over a backup.
//!
//! Split out of `paths` (#150): `paths` owns directories and writes only, so
//! importing it no longer drags a zip reader and a conflict model into scope.
//! The shared types and file helpers live here; each stage owns its file.

pub mod commands;
pub mod export;
pub mod import;
pub mod merge;

use std::path::Path;

/// Files and directories to include in a backup export. Everything else
/// (logs, tmp files) is excluded.
const BACKUP_ENTRIES: &[&str] = &[
    "hosts.json",
    "groups.json",
    "config.json",
    "known_hosts.json",
    "knowledge-base",
];

/// Import mode for the overwrite path. Merge goes through scan_merge →
/// apply_merge (two-phase with conflict resolution).
pub enum ImportMode {
    Overwrite,
}

/// A conflict between a current entry and a backup entry with the same key.
/// `current` and `backup` are human-readable summaries (not full JSON) so
/// the frontend can show them without understanding the full data model.
#[derive(serde::Serialize)]
pub struct MergeConflict {
    /// Which file this conflict is in: "hosts", "groups", "known_hosts", "config".
    pub file: String,
    /// Unique key within that file (host id, group id, hostname:port, or
    /// config key name).
    pub key: String,
    /// Human-readable label for the current entry (e.g. display name).
    pub current_label: String,
    /// Human-readable label for the backup entry.
    pub backup_label: String,
}

/// Result of scanning a backup for merge conflicts.
#[derive(serde::Serialize)]
pub struct MergeScan {
    /// Path to the extracted temp dir (passed back so apply_merge can find it).
    pub temp_dir: String,
    /// New entries in the backup that don't conflict (will be added).
    pub new_count: usize,
    /// Conflicts — same key exists in both current and backup with different data.
    pub conflicts: Vec<MergeConflict>,
}

/// Resolution choice for a single conflict.
#[derive(serde::Deserialize, Clone, Copy)]
pub enum ConflictResolution {
    /// Keep the current entry, ignore the backup.
    KeepCurrent,
    /// Replace with the backup entry.
    UseBackup,
}

/// Read a JSON file and deserialize into T. Returns None on any error.
fn read_json_file<T: serde::de::DeserializeOwned>(path: &Path) -> Option<T> {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
}

/// Summarize a JSON value for display in a conflict dialog (truncate long values).
fn summarize_json(v: &serde_json::Value) -> String {
    let s = match v {
        serde_json::Value::String(s) => s.clone(),
        other => other.to_string(),
    };
    if s.len() > 60 {
        format!("{}...", &s[..57])
    } else {
        s
    }
}

/// Copy with a hard byte cap. Returns the total written so far; errors when
/// the running total exceeds `cap` (zip bomb guard).
fn copy_capped<R: std::io::Read, W: std::io::Write>(
    mut src: R,
    mut dest: W,
    total: &mut u64,
    cap: u64,
) -> Result<(), String> {
    let mut buf = [0u8; 65536];
    loop {
        let n = src
            .read(&mut buf)
            .map_err(|e| format!("Failed to read zip entry: {}", e))?;
        if n == 0 {
            return Ok(());
        }
        *total += n as u64;
        if *total > cap {
            return Err("Import file exceeds the 512 MB extraction limit".to_string());
        }
        dest.write_all(&buf[..n])
            .map_err(|e| format!("Failed to extract zip entry: {}", e))?;
    }
}

/// Recursively copy a directory's contents.
fn copy_dir_recursive(src: &Path, dest: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dest)
        .map_err(|e| format!("Failed to create {}: {}", dest.display(), e))?;
    for entry in
        std::fs::read_dir(src).map_err(|e| format!("Failed to read {}: {}", src.display(), e))?
    {
        let entry = entry.map_err(|e| format!("Failed to read dir entry: {}", e))?;
        let src_path = entry.path();
        let dest_path = dest.join(entry.file_name());
        if src_path.is_dir() {
            copy_dir_recursive(&src_path, &dest_path)?;
        } else {
            std::fs::copy(&src_path, &dest_path)
                .map_err(|e| format!("Failed to copy {}: {}", src_path.display(), e))?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_copy_capped_errors_past_cap() {
        let mut total = 0u64;
        let data = [0u8; 100];
        let err = copy_capped(&data[..], std::io::sink(), &mut total, 50).unwrap_err();
        assert!(err.contains("limit"), "got: {err}");
    }
}
