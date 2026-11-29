//! Tauri command handlers for backup / restore / merge.
//!
//! Thin IPC wrappers over the module-level functions in the sibling modules.
//! They live in a submodule because each handler shares its name with the
//! function it wraps, so they cannot coexist in one module (E0428).

use super::{ConflictResolution, ImportMode, MergeScan};

#[tauri::command]
pub async fn export_data(dest_path: String) -> Result<(), String> {
    let path = std::path::PathBuf::from(&dest_path);
    super::export::export_data(&path)
}

/// Overwrite mode: replaces all data with the zip contents.
#[tauri::command]
pub async fn import_data(src_path: String) -> Result<(), String> {
    let path = std::path::PathBuf::from(&src_path);
    super::import::import_data(&path, ImportMode::Overwrite)?;
    Ok(())
}

/// Merge step 1: scan the backup for conflicts without writing anything.
#[tauri::command]
pub async fn scan_merge(src_path: String) -> Result<MergeScan, String> {
    let path = std::path::PathBuf::from(&src_path);
    super::merge::scan_merge(&path)
}

/// Merge step 2: apply the merge with user-provided conflict resolutions.
#[tauri::command]
pub async fn apply_merge(
    temp_dir: String,
    resolutions: std::collections::HashMap<String, ConflictResolution>,
) -> Result<String, String> {
    let path = std::path::PathBuf::from(&temp_dir);
    super::merge::apply_merge(&path, &resolutions)
}
