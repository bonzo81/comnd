//! Import: replace the app data dir with the contents of a backup zip.

use std::path::{Path, PathBuf};

use crate::paths::{app_data_dir, ensure_data_dir, secure_write};

use super::{copy_capped, copy_dir_recursive, ImportMode, BACKUP_ENTRIES};

/// Total uncompressed bytes a single import zip may extract. comnd backups
/// (hosts/config/KB YAML) are a few MB — 512 MB leaves huge headroom while
/// stopping zip bombs from filling the disk.
const MAX_IMPORT_UNCOMPRESSED: u64 = 512 * 1024 * 1024;

/// Extract a zip to a temp dir and return the path. Shared by scan and apply.
pub(super) fn extract_zip_to_temp(src: &Path) -> Result<PathBuf, String> {
    let file =
        std::fs::File::open(src).map_err(|e| format!("Failed to open import file: {}", e))?;
    let mut archive =
        zip::ZipArchive::new(file).map_err(|e| format!("Failed to read zip: {}", e))?;

    let temp_dir = std::env::temp_dir().join(format!(
        "comnd-import-{}",
        chrono::Utc::now().format("%Y%m%dT%H%M%S%3f")
    ));
    ensure_data_dir(&temp_dir)?;
    let mut total: u64 = 0;
    for i in 0..archive.len() {
        let mut entry = archive
            .by_index(i)
            .map_err(|e| format!("Failed to read zip entry {}: {}", i, e))?;
        let outpath = match entry.enclosed_name() {
            Some(p) => temp_dir.join(p),
            None => continue,
        };
        if entry.is_dir() {
            std::fs::create_dir_all(&outpath)
                .map_err(|e| format!("Failed to create dir {}: {}", outpath.display(), e))?;
        } else {
            if let Some(parent) = outpath.parent() {
                std::fs::create_dir_all(parent).map_err(|e| {
                    format!("Failed to create parent dir: {}: {}", parent.display(), e)
                })?;
            }
            let mut outfile = std::fs::File::create(&outpath)
                .map_err(|e| format!("Failed to create {}: {}", outpath.display(), e))?;
            if let Err(e) = copy_capped(
                &mut entry,
                &mut outfile,
                &mut total,
                MAX_IMPORT_UNCOMPRESSED,
            ) {
                let _ = std::fs::remove_dir_all(&temp_dir);
                return Err(e);
            }
        }
    }
    Ok(temp_dir)
}

/// Import app data from a zip file at `src`. Extracts to a temp dir,
/// validates that it contains expected files, then replaces or merges the
/// current data (after backing up the current data to a timestamped
/// sibling directory).
///
/// The caller should restart the app after a successful import so all
/// in-memory state reloads from the new files.
pub fn import_data(src: &Path, mode: ImportMode) -> Result<(), String> {
    let data_dir = app_data_dir()?;
    let file =
        std::fs::File::open(src).map_err(|e| format!("Failed to open import file: {}", e))?;
    let mut archive =
        zip::ZipArchive::new(file).map_err(|e| format!("Failed to read zip: {}", e))?;

    // Extract to a temp dir first — validate before replacing live data.
    let temp_dir = std::env::temp_dir().join(format!(
        "comnd-import-{}",
        chrono::Utc::now().format("%Y%m%dT%H%M%S")
    ));
    ensure_data_dir(&temp_dir)?;
    let mut total: u64 = 0;
    for i in 0..archive.len() {
        let mut entry = archive
            .by_index(i)
            .map_err(|e| format!("Failed to read zip entry {}: {}", i, e))?;
        let outpath = match entry.enclosed_name() {
            Some(p) => temp_dir.join(p),
            None => continue, // Skip unsafe paths (.. traversal)
        };
        if entry.is_dir() {
            std::fs::create_dir_all(&outpath)
                .map_err(|e| format!("Failed to create dir {}: {}", outpath.display(), e))?;
        } else {
            if let Some(parent) = outpath.parent() {
                std::fs::create_dir_all(parent).map_err(|e| {
                    format!("Failed to create parent dir: {}: {}", parent.display(), e)
                })?;
            }
            let mut outfile = std::fs::File::create(&outpath)
                .map_err(|e| format!("Failed to create {}: {}", outpath.display(), e))?;
            if let Err(e) = copy_capped(
                &mut entry,
                &mut outfile,
                &mut total,
                MAX_IMPORT_UNCOMPRESSED,
            ) {
                let _ = std::fs::remove_dir_all(&temp_dir);
                return Err(e);
            }
        }
    }

    // Validate: at least one expected file must be present.
    let has_valid = BACKUP_ENTRIES
        .iter()
        .any(|name| temp_dir.join(name).exists());
    if !has_valid {
        let _ = std::fs::remove_dir_all(&temp_dir);
        return Err("Import file does not contain any recognizable Comnd data files".to_string());
    }

    // Back up the current data files. We can't rename the whole data dir
    // because the running app holds open handles (log file, config store)
    // — Windows blocks the rename with "Access is denied". Instead, copy
    // each backed-up entry to a sibling .backup-<ts> directory.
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

    // Overwrite the live data files with the imported versions. Use
    // secure_write for files (tmp + rename) so a crash mid-import doesn't
    // leave a half-written file. For the knowledge-base directory, copy
    // file-by-file over the existing tree.
    //
    // Overwrite mode: delete current entries NOT in the zip first, so the
    // result is a clean replace. Merge mode: only touch files present in
    // the zip — everything else stays as-is.
    if matches!(mode, ImportMode::Overwrite) {
        for &name in BACKUP_ENTRIES {
            let dest_path = data_dir.join(name);
            if dest_path.exists() && !temp_dir.join(name).exists() {
                if dest_path.is_dir() {
                    let _ = std::fs::remove_dir_all(&dest_path);
                } else {
                    let _ = std::fs::remove_file(&dest_path);
                }
            }
        }
    }

    for &name in BACKUP_ENTRIES {
        let src_path = temp_dir.join(name);
        if !src_path.exists() {
            continue;
        }
        let dest_path = data_dir.join(name);
        if src_path.is_dir() {
            // Overwrite mode: clear existing dir entirely (clean replace).
            // Merge mode: clear only the platform dirs that exist in the zip
            // so KB categories not in the zip are preserved.
            if matches!(mode, ImportMode::Overwrite) {
                let _ = std::fs::remove_dir_all(&dest_path);
            } else {
                // Merge: remove platform subdirs that are present in the import
                let src_kb = &src_path;
                if dest_path.exists() {
                    if let Ok(entries) = std::fs::read_dir(src_kb) {
                        for entry in entries.flatten() {
                            let platform_dir = dest_path.join(entry.file_name());
                            if platform_dir.exists() {
                                let _ = std::fs::remove_dir_all(&platform_dir);
                            }
                        }
                    }
                }
            }
            std::fs::create_dir_all(&dest_path)
                .map_err(|e| format!("Failed to create {}: {}", dest_path.display(), e))?;
            copy_dir_recursive(&src_path, &dest_path)?;
        } else {
            let bytes = std::fs::read(&src_path)
                .map_err(|e| format!("Failed to read {}: {}", src_path.display(), e))?;
            secure_write(&dest_path, &bytes)?;
        }
    }

    // Clean up temp dir
    let _ = std::fs::remove_dir_all(&temp_dir);

    // Apply restrictive perms to the restored files
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&data_dir, std::fs::Permissions::from_mode(0o700));
    }

    log::info!(
        "Imported app data from {} (backup at {})",
        src.display(),
        backup_dir.display()
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::archive::export::export_data;
    use crate::fixtures::TempDir;

    // app_data_dir() honours COMND_DATA_DIR only in debug builds, so this test must
    // not run under `cargo test --release` — it would touch the real user data dir.
    #[test]
    #[cfg(debug_assertions)]
    fn test_export_import_roundtrip() {
        // COMND_DATA_DIR is process-global; keep env manipulation to one test at a time.
        static ENV_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());

        let root = TempDir::new("paths-export");
        let src_dir = root.join("src-data");
        let dst_dir = root.join("dst-data");
        std::fs::create_dir_all(src_dir.join("knowledge-base").join("linux-bash")).unwrap();
        std::fs::create_dir_all(&dst_dir).unwrap();

        let files = [
            (
                "hosts.json",
                "{\"hosts\":[{\"id\":\"h1\",\"name\":\"router\"}]}",
            ),
            (
                "groups.json",
                "{\"groups\":[{\"id\":\"g1\",\"name\":\"core\"}]}",
            ),
            ("config.json", "{\"theme\":\"dark\"}"),
            (
                "known_hosts.json",
                "{\"hosts\":[{\"fingerprint\":\"SHA256:abc\"}]}",
            ),
            (
                "knowledge-base/linux-bash/net.yaml",
                "commands:\n  - show version\n",
            ),
        ];
        for (rel, body) in files {
            std::fs::write(src_dir.join(rel), body).unwrap();
        }

        // Destination-only entry: Overwrite must drop it rather than merge.
        let stale_dir = dst_dir.join("knowledge-base").join("stale-platform");
        std::fs::create_dir_all(&stale_dir).unwrap();
        std::fs::write(stale_dir.join("old.yaml"), "commands: []\n").unwrap();

        let zip_path = root.join("comnd-backup.zip");
        let prev = std::env::var_os("COMND_DATA_DIR");

        std::env::set_var("COMND_DATA_DIR", &src_dir);
        assert_eq!(
            app_data_dir().unwrap(),
            src_dir,
            "COMND_DATA_DIR override must be honoured"
        );
        export_data(&zip_path).unwrap();

        // Import into a second data dir so the originals stay around to compare against.
        std::env::set_var("COMND_DATA_DIR", &dst_dir);
        let imported = import_data(&zip_path, ImportMode::Overwrite);

        // Restore before asserting, so a failure cannot leak the override.
        match prev {
            Some(v) => std::env::set_var("COMND_DATA_DIR", v),
            None => std::env::remove_var("COMND_DATA_DIR"),
        }
        imported.unwrap();

        assert!(
            !stale_dir.exists(),
            "Overwrite must remove destination-only knowledge-base entries"
        );

        for (rel, _) in files {
            assert_eq!(
                std::fs::read(dst_dir.join(rel)).unwrap(),
                std::fs::read(src_dir.join(rel)).unwrap(),
                "{rel} must survive export -> import"
            );
        }
    }
}
