//! Merge: scan a backup for conflicts, then apply a backup over the current
//! data with the user's conflict resolutions.

use std::path::Path;

use crate::paths::{app_data_dir, ensure_data_dir, secure_write};

use super::import::extract_zip_to_temp;
use super::{
    copy_dir_recursive, read_json_file, summarize_json, ConflictResolution, MergeConflict,
    MergeScan, BACKUP_ENTRIES,
};

/// Scan a backup zip for merge conflicts without writing anything.
/// Extracts to a temp dir, parses both sides, and returns a conflict list.
/// The temp dir path is returned so the subsequent `apply_merge` can reuse it.
pub fn scan_merge(src: &Path) -> Result<MergeScan, String> {
    let data_dir = app_data_dir()?;
    let temp_dir = extract_zip_to_temp(src)?;

    // Validate: at least one expected file must be present.
    let has_valid = BACKUP_ENTRIES
        .iter()
        .any(|name| temp_dir.join(name).exists());
    if !has_valid {
        let _ = std::fs::remove_dir_all(&temp_dir);
        return Err("Import file does not contain any recognizable Comnd data files".to_string());
    }

    let mut conflicts = Vec::new();
    let mut new_count = 0usize;

    // Hosts: conflict key = id
    new_count += scan_json_array_conflicts::<crate::hosts::Host>(
        &data_dir.join("hosts.json"),
        &temp_dir.join("hosts.json"),
        "hosts",
        |h| h.id.clone(),
        |h| {
            format!(
                "{} ({}@{}:{})",
                h.display_name, h.username, h.hostname, h.port
            )
        },
        &mut conflicts,
    );

    // Groups: conflict key = id
    new_count += scan_json_array_conflicts::<crate::hosts::HostGroup>(
        &data_dir.join("groups.json"),
        &temp_dir.join("groups.json"),
        "groups",
        |g| g.id.clone(),
        |g| g.name.clone(),
        &mut conflicts,
    );

    // Known hosts: conflict key = hostname:port (the JSON map key)
    new_count += scan_known_hosts_conflicts(
        &data_dir.join("known_hosts.json"),
        &temp_dir.join("known_hosts.json"),
        &mut conflicts,
    );

    // Config: conflict = keys where both sides have a value and they differ.
    // Not a "merge or skip" — config is a single object. We treat each
    // top-level key as a potential conflict.
    new_count += scan_config_conflicts(
        &data_dir.join("config.json"),
        &temp_dir.join("config.json"),
        &mut conflicts,
    );

    Ok(MergeScan {
        temp_dir: temp_dir.to_string_lossy().to_string(),
        new_count,
        conflicts,
    })
}

/// Apply a merge with user-provided conflict resolutions.
/// `resolutions` is a map of conflict key (file:key) to the user's choice.
/// Entries with no conflict are auto-merged (new entries added, matching
/// entries kept as-is). The temp_dir from scan_merge is reused.
pub fn apply_merge(
    temp_dir: &Path,
    resolutions: &std::collections::HashMap<String, ConflictResolution>,
) -> Result<String, String> {
    // temp_dir arrives over IPC — only accept a path that actually sits
    // inside the OS temp dir (canonicalized, so `..` and symlinks resolve
    // before the ancestry check). Otherwise a crafted IPC call could merge
    // data from (or delete via cleanup) any directory it names.
    let canon = temp_dir
        .canonicalize()
        .map_err(|_| "Merge staging directory not found".to_string())?;
    let temp_base = std::env::temp_dir()
        .canonicalize()
        .map_err(|e| format!("Failed to resolve temp dir: {}", e))?;
    if !canon.starts_with(&temp_base) {
        return Err(format!(
            "Rejecting merge from outside the temp directory: {}",
            canon.display()
        ));
    }

    let data_dir = app_data_dir()?;

    // Back up current data first.
    let backup_dir = data_dir.with_extension(format!(
        "backup-{}",
        chrono::Utc::now().format("%Y%m%dT%H%M%S")
    ));
    ensure_data_dir(&backup_dir)?;
    for &name in BACKUP_ENTRIES {
        let current = data_dir.join(name);
        if current.exists() {
            let backup_path = backup_dir.join(name);
            if current.is_dir() {
                copy_dir_recursive(&current, &backup_path)?;
            } else {
                std::fs::copy(&current, &backup_path)
                    .map_err(|e| format!("Failed to back up {}: {}", name, e))?;
            }
        }
    }

    let mut added = 0usize;

    // Hosts
    added += merge_json_array::<crate::hosts::Host>(
        &data_dir.join("hosts.json"),
        &temp_dir.join("hosts.json"),
        "hosts",
        |h| h.id.clone(),
        resolutions,
    )?;
    // Groups
    added += merge_json_array::<crate::hosts::HostGroup>(
        &data_dir.join("groups.json"),
        &temp_dir.join("groups.json"),
        "groups",
        |g| g.id.clone(),
        resolutions,
    )?;
    // Known hosts
    added += merge_known_hosts(
        &data_dir.join("known_hosts.json"),
        &temp_dir.join("known_hosts.json"),
        resolutions,
    )?;
    // Config
    merge_config(
        &data_dir.join("config.json"),
        &temp_dir.join("config.json"),
        resolutions,
    )?;

    // KB: per-platform merge (copy platform dirs from backup that don't exist
    // locally; overwrite platform dirs that do exist in the backup)
    let kb_temp = temp_dir.join("knowledge-base");
    if kb_temp.exists() {
        let kb_dest = data_dir.join("knowledge-base");
        if let Ok(platforms) = std::fs::read_dir(&kb_temp) {
            for platform in platforms.flatten() {
                let platform_name = platform.file_name();
                let dest_platform = kb_dest.join(&platform_name);
                if dest_platform.exists() {
                    let _ = std::fs::remove_dir_all(&dest_platform);
                }
                std::fs::create_dir_all(&dest_platform)
                    .map_err(|e| format!("Failed to create KB platform dir: {}", e))?;
                copy_dir_recursive(&platform.path(), &dest_platform)?;
                added += 1;
            }
        }
    }

    // Clean up temp dir
    let _ = std::fs::remove_dir_all(temp_dir);

    // Apply restrictive perms
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&data_dir, std::fs::Permissions::from_mode(0o700));
    }

    let msg = format!(
        "Merge complete: {} entries added, {} conflicts resolved. Backup at {}",
        added,
        resolutions.len(),
        backup_dir.display()
    );
    log::info!("{}", msg);
    Ok(msg)
}

/// Scan a JSON array file for conflicts. Returns the count of new (non-conflicting)
/// entries from the backup.
fn scan_json_array_conflicts<T>(
    current_path: &Path,
    backup_path: &Path,
    file_label: &str,
    get_key: impl Fn(&T) -> String,
    get_label: impl Fn(&T) -> String,
    conflicts: &mut Vec<MergeConflict>,
) -> usize
where
    T: serde::de::DeserializeOwned + serde::Serialize,
{
    if !backup_path.exists() {
        return 0;
    }

    let current: Vec<T> = read_json_file(current_path).unwrap_or_default();
    let backup: Vec<T> = read_json_file(backup_path).unwrap_or_default();

    let current_keys: std::collections::HashMap<String, T> = current
        .into_iter()
        .map(|item| (get_key(&item), item))
        .collect();

    let mut new_count = 0;
    for item in &backup {
        let key = get_key(item);
        if let Some(current_item) = current_keys.get(&key) {
            // Same key exists — check if data differs by comparing serialized form
            let current_json = serde_json::to_string(current_item).unwrap_or_default();
            let backup_json = serde_json::to_string(item).unwrap_or_default();
            if current_json != backup_json {
                conflicts.push(MergeConflict {
                    file: file_label.to_string(),
                    key: format!("{}:{}", file_label, key),
                    current_label: get_label(current_item),
                    backup_label: get_label(item),
                });
            }
        } else {
            new_count += 1;
        }
    }
    new_count
}

/// Merge a JSON array file: keep all current entries, add new backup entries,
/// and resolve conflicts per the user's choices.
fn merge_json_array<T>(
    current_path: &Path,
    backup_path: &Path,
    file_label: &str,
    get_key: impl Fn(&T) -> String,
    resolutions: &std::collections::HashMap<String, ConflictResolution>,
) -> Result<usize, String>
where
    T: serde::de::DeserializeOwned + serde::Serialize + Clone,
{
    if !backup_path.exists() {
        return Ok(0);
    }

    let mut current: Vec<T> = read_json_file(current_path).unwrap_or_default();
    let backup: Vec<T> = read_json_file(backup_path).unwrap_or_default();

    let current_keys: std::collections::HashMap<String, usize> = current
        .iter()
        .enumerate()
        .map(|(i, item)| (get_key(item), i))
        .collect();

    let mut added = 0;
    for item in backup {
        let key = get_key(&item);
        let conflict_key = format!("{}:{}", file_label, key);
        if let Some(&idx) = current_keys.get(&key) {
            // Conflict — check resolution
            if let Some(ConflictResolution::UseBackup) = resolutions.get(&conflict_key) {
                current[idx] = item;
            }
            // KeepCurrent → do nothing
        } else {
            // New entry — add it
            current.push(item);
            added += 1;
        }
    }

    let json = serde_json::to_string_pretty(&current)
        .map_err(|e| format!("Failed to serialize {}: {}", file_label, e))?;
    secure_write(current_path, json.as_bytes())?;
    Ok(added)
}

/// Scan known_hosts.json for conflicts (keyed by hostname:port).
fn scan_known_hosts_conflicts(
    current_path: &Path,
    backup_path: &Path,
    conflicts: &mut Vec<MergeConflict>,
) -> usize {
    if !backup_path.exists() {
        return 0;
    }

    let current: std::collections::HashMap<String, serde_json::Value> =
        read_json_file(current_path).unwrap_or_default();
    let backup: std::collections::HashMap<String, serde_json::Value> =
        read_json_file(backup_path).unwrap_or_default();

    let mut new_count = 0;
    for (key, backup_val) in &backup {
        if let Some(current_val) = current.get(key) {
            let current_json = serde_json::to_string(current_val).unwrap_or_default();
            let backup_json = serde_json::to_string(backup_val).unwrap_or_default();
            if current_json != backup_json {
                conflicts.push(MergeConflict {
                    file: "known_hosts".to_string(),
                    key: format!("known_hosts:{}", key),
                    current_label: format!("{} (current)", key),
                    backup_label: format!("{} (backup)", key),
                });
            }
        } else {
            new_count += 1;
        }
    }
    new_count
}

/// Merge known_hosts.json: keep all current entries, add new backup entries,
/// resolve conflicts per user choices.
fn merge_known_hosts(
    current_path: &Path,
    backup_path: &Path,
    resolutions: &std::collections::HashMap<String, ConflictResolution>,
) -> Result<usize, String> {
    if !backup_path.exists() {
        return Ok(0);
    }

    let mut current: std::collections::HashMap<String, serde_json::Value> =
        read_json_file(current_path).unwrap_or_default();
    let backup: std::collections::HashMap<String, serde_json::Value> =
        read_json_file(backup_path).unwrap_or_default();

    let mut added = 0;
    for (key, backup_val) in backup {
        let conflict_key = format!("known_hosts:{}", key);
        match current.entry(key) {
            std::collections::hash_map::Entry::Occupied(mut e) => {
                if let Some(ConflictResolution::UseBackup) = resolutions.get(&conflict_key) {
                    e.insert(backup_val);
                }
            }
            std::collections::hash_map::Entry::Vacant(e) => {
                e.insert(backup_val);
                added += 1;
            }
        }
    }

    let json = serde_json::to_string_pretty(&current)
        .map_err(|e| format!("Failed to serialize known_hosts: {}", e))?;
    secure_write(current_path, json.as_bytes())?;
    Ok(added)
}

/// Scan config.json for conflicts (top-level keys where both sides differ).
fn scan_config_conflicts(
    current_path: &Path,
    backup_path: &Path,
    conflicts: &mut Vec<MergeConflict>,
) -> usize {
    if !backup_path.exists() {
        return 0;
    }

    let current: serde_json::Value =
        read_json_file(current_path).unwrap_or(serde_json::Value::Null);
    let backup: serde_json::Value = read_json_file(backup_path).unwrap_or(serde_json::Value::Null);

    let empty = serde_json::Map::new();
    let current_obj = current.as_object().unwrap_or(&empty);
    let backup_obj = backup.as_object().unwrap_or(&empty);

    let mut new_count = 0;
    for (key, backup_val) in backup_obj {
        if let Some(current_val) = current_obj.get(key) {
            if current_val != backup_val {
                conflicts.push(MergeConflict {
                    file: "config".to_string(),
                    key: format!("config:{}", key),
                    current_label: format!("{} = {}", key, summarize_json(current_val)),
                    backup_label: format!("{} = {}", key, summarize_json(backup_val)),
                });
            }
        } else {
            new_count += 1;
        }
    }
    new_count
}

/// Merge config.json: keep all current keys, add new backup keys, resolve
/// conflicts per user choices.
fn merge_config(
    current_path: &Path,
    backup_path: &Path,
    resolutions: &std::collections::HashMap<String, ConflictResolution>,
) -> Result<(), String> {
    if !backup_path.exists() {
        return Ok(());
    }

    let mut current: serde_json::Value =
        read_json_file(current_path).unwrap_or(serde_json::Value::Null);
    let backup: serde_json::Value = read_json_file(backup_path).unwrap_or(serde_json::Value::Null);

    if let (Some(current_obj), Some(backup_obj)) = (current.as_object_mut(), backup.as_object()) {
        for (key, backup_val) in backup_obj {
            let conflict_key = format!("config:{}", key);
            if current_obj.contains_key(key) {
                if let Some(ConflictResolution::UseBackup) = resolutions.get(&conflict_key) {
                    current_obj.insert(key.clone(), backup_val.clone());
                }
            } else {
                current_obj.insert(key.clone(), backup_val.clone());
            }
        }
    }

    let json = serde_json::to_string_pretty(&current)
        .map_err(|e| format!("Failed to serialize config: {}", e))?;
    secure_write(current_path, json.as_bytes())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_apply_merge_rejects_paths_outside_temp() {
        let res = apply_merge(std::path::Path::new("/"), &std::collections::HashMap::new());
        assert!(
            res.is_err(),
            "apply_merge must reject staging dirs outside the OS temp dir"
        );
    }
}
