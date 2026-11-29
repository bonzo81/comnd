//! Centralized data-dir helpers: directory creation with restrictive perms,
//! and atomic file writes (tmp + rename).
//!
//! Windows relies on the parent dir's user-only ACL (inherited from the user
//! profile / Tauri's scoped data dir). Explicit file-ACL tightening needs the
//! `windows` crate — YAGNI while everything lives under the app data dir.

pub mod commands;

use std::path::{Path, PathBuf};

/// Bundle identifier — must match `identifier` in `tauri.conf.json`.
const BUNDLE_ID: &str = "com.comnd.app";

/// Resolve the app data dir without an `AppHandle` (replicates Tauri's
/// `app_local_data_dir` = `dirs::data_local_dir()` + bundle id). Used at
/// startup, before the `AppHandle` exists.
/// - Windows: `%LOCALAPPDATA%\com.comnd.app` (Local, not Roaming)
/// - macOS: `~/Library/Application Support/com.comnd.app`
/// - Linux: `$XDG_DATA_HOME/com.comnd.app` or `~/.local/share/com.comnd.app`
pub fn app_data_dir() -> Result<PathBuf, String> {
    // Smoke tests point the app at a throwaway dir so runs never touch real
    // user data. Debug builds only: release builds ignore the variable.
    #[cfg(debug_assertions)]
    if let Some(dir) = std::env::var_os("COMND_DATA_DIR") {
        return Ok(PathBuf::from(dir));
    }
    dirs::data_local_dir()
        .map(|d| d.join(BUNDLE_ID))
        .ok_or_else(|| "Could not resolve app data dir".to_string())
}

/// Log dir, colocated with the data dir. No `AppHandle` is available at
/// logger-init time (runs before Tauri `setup`), so this derives from
/// `app_data_dir()` rather than a separate base.
pub fn log_dir() -> Result<PathBuf, String> {
    Ok(app_data_dir()?.join("logs"))
}

/// Bundled (read-only, repo-shipped) knowledge-base root. Single source of
/// truth for both the startup KB load and the import pipeline.
///
/// Tauri places bundled resources under `resource_dir()`, but the on-disk
/// layout depends on how the `resources` entry is written in
/// `tauri.conf.json`:
///   * map form `{ "../knowledge-base/": "knowledge-base/" }` (current) →
///     `resource_dir()/knowledge-base`
///   * list form `"../knowledge-base/**/*"` (pre-0.2.x) → Tauri rewrites the
///     `..` to `_up_`, so files land under `resource_dir()/_up_/knowledge-base`
///
/// Both layouts have shipped, so check both before falling back to the dev
/// location (`<repo>/knowledge-base`, `CARGO_MANIFEST_DIR`'s parent). If none
/// exist, log an error and return the canonical path — callers treat a missing
/// root as "no bundled KB" rather than panicking.
pub fn bundled_kb_path(resource_dir: &Path) -> PathBuf {
    let candidates = [
        resource_dir.join("knowledge-base"),
        resource_dir.join("_up_").join("knowledge-base"),
        std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .join("knowledge-base"),
    ];
    for candidate in &candidates {
        if candidate.exists() {
            return candidate.clone();
        }
    }
    log::error!(
        "Bundled knowledge base not found; checked {} (release), {} (_up_ fallback) and {} (dev). \
         The KB was likely not bundled into this build.",
        candidates[0].display(),
        candidates[1].display(),
        candidates[2].display()
    );
    candidates[0].clone()
}

/// One-shot migration: copy persisted JSON files from the legacy
/// `dirs::data_dir()/netsh` location to `new_dir` when `new_dir` has no
/// `hosts.json` yet. Copy, not move — the old dir is left as a backup.
pub fn migrate_data_dir(new_dir: &Path) {
    let old_dir = match dirs::data_dir().map(|d| d.join("netsh")) {
        Some(d) => d,
        None => return,
    };
    if !old_dir.join("hosts.json").exists() {
        return;
    }
    if new_dir.join("hosts.json").exists() {
        return; // Already migrated or fresh install with data
    }
    log::info!(
        "Migrating data dir {} -> {}",
        old_dir.display(),
        new_dir.display()
    );
    for name in [
        "hosts.json",
        "groups.json",
        "config.json",
        "known_hosts.json",
    ] {
        let src = old_dir.join(name);
        if src.exists() {
            if let Err(e) = std::fs::copy(&src, new_dir.join(name)) {
                log::warn!("Failed to migrate {}: {}", name, e);
            }
        }
    }
}

/// Create `dir` (and parents) if missing, then lock perms to owner-only on unix.
pub fn ensure_data_dir(dir: &Path) -> Result<(), String> {
    if !dir.exists() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
        }
    }
    Ok(())
}

/// Atomic write: write to a sibling `.tmp` file, then rename over the target.
/// No permission changes — for non-secret user files (e.g. KB YAML) where the
/// user may want to share the directory.
pub fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        ensure_data_dir(parent)?;
    }
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, bytes).map_err(|e| format!("write tmp: {}", e))?;
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("rename: {}", e)
    })?;
    Ok(())
}

/// Atomic write with restrictive perms (0o600 on unix) — for files that hold
/// host metadata or other data that should not be world-readable.
pub fn secure_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        ensure_data_dir(parent)?;
    }
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, bytes).map_err(|e| format!("write tmp: {}", e))?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600))
            .map_err(|e| format!("chmod tmp: {}", e))?;
    }

    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("rename: {}", e)
    })?;

    #[cfg(unix)]
    if let Some(parent) = path.parent() {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

/// Rename a corrupt JSON file to `<name>.corrupt-<ts>` so the next `save()`
/// writes a fresh file to the original path and the corrupt copy survives for
/// manual recovery. Falls back to copy if the rename fails (cross-device).
pub fn preserve_corrupt(path: &Path) {
    let ts = chrono::Utc::now().format("%Y%m%dT%H%M%S");
    let backup = path.with_extension(format!("json.corrupt-{}", ts));
    if let Err(e) = std::fs::rename(path, &backup) {
        log::error!("Failed to rename corrupt {}: {}", path.display(), e);
        let _ = std::fs::copy(path, &backup);
    }
}

/// Load a JSON file into T. Missing file → default. Corrupt file →
/// preserved as `.corrupt-<ts>`, default returned (the store pattern every
/// data file already follows).
pub fn load_json_or_preserve<T: serde::de::DeserializeOwned + Default>(path: &Path) -> T {
    match std::fs::read_to_string(path) {
        Ok(content) => serde_json::from_str(&content).unwrap_or_else(|e| {
            log::error!(
                "Failed to parse {}. Preserving as .corrupt: {}",
                path.display(),
                e
            );
            preserve_corrupt(path);
            T::default()
        }),
        Err(_) => T::default(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::fixtures::TempDir;

    #[test]
    fn test_atomic_write_roundtrip() {
        let dir = TempDir::new("paths");
        let path = dir.join("data.txt");
        atomic_write(&path, b"hello").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"hello");
        // No lingering tmp file
        assert!(!dir.join("data.tmp").exists());
    }

    #[test]
    fn test_secure_write_roundtrip() {
        let dir = TempDir::new("paths");
        let path = dir.join("secret.json");
        secure_write(&path, b"{}").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"{}");
        assert!(!dir.join("secret.tmp").exists());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode();
            assert_eq!(mode & 0o077, 0, "file must not be group/world accessible");
        }
    }

    #[test]
    #[cfg(unix)]
    fn test_log_dir_created_with_secure_perms() {
        use std::os::unix::fs::PermissionsExt;
        // The tree must not exist beforehand: ensure_data_dir only tightens
        // permissions on the directory it creates itself.
        let dir = TempDir::absent("logperm");
        ensure_data_dir(&dir).unwrap();
        let mode = std::fs::metadata(&dir).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o700, "log/data dir must be owner-only");

        // Mirror the file-perm step lib.rs applies to comnd.log
        let file = dir.join("comnd.log");
        std::fs::write(&file, "").unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600)).unwrap();
        let fmode = std::fs::metadata(&file).unwrap().permissions().mode();
        assert_eq!(fmode & 0o777, 0o600, "log file must be owner-only");
    }

    #[test]
    fn test_atomic_write_overwrites_existing() {
        let dir = TempDir::new("paths");
        let path = dir.join("data.txt");
        atomic_write(&path, b"v1").unwrap();
        atomic_write(&path, b"v2-longer").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"v2-longer");
    }

    #[test]
    fn test_load_json_or_preserve_defaults_on_missing_and_corrupt() {
        let dir = TempDir::new("paths");

        // missing → default
        let missing: Vec<String> = load_json_or_preserve(&dir.join("nope.json"));
        assert!(missing.is_empty());

        // corrupt → preserved + default
        let bad = dir.join("x.json");
        std::fs::write(&bad, "{not json").unwrap();
        let corrupt: Vec<String> = load_json_or_preserve(&bad);
        assert!(corrupt.is_empty());
        assert!(!bad.exists(), "corrupt file should be renamed away");
        let preserved = std::fs::read_dir(dir.path())
            .unwrap()
            .filter_map(|e| e.ok())
            .any(|e| {
                e.file_name()
                    .to_string_lossy()
                    .starts_with("x.json.corrupt-")
            });
        assert!(preserved, "expected a .corrupt-<ts> backup file");

        // clean roundtrip
        let ok = dir.join("ok.json");
        std::fs::write(&ok, "[\"a\"]").unwrap();
        let good: Vec<String> = load_json_or_preserve(&ok);
        assert_eq!(good, vec!["a".to_string()]);
    }

    #[test]
    fn test_bundled_kb_path_prefers_resource_dir_over_dev() {
        // The real repo KB (CARGO_MANIFEST_DIR/../knowledge-base) exists at test
        // time, so returning the temp resource_dir proves release is checked first.
        let resource_dir = TempDir::new("paths");
        std::fs::create_dir_all(resource_dir.join("knowledge-base")).unwrap();
        assert_eq!(
            bundled_kb_path(&resource_dir),
            resource_dir.join("knowledge-base")
        );
    }

    #[test]
    fn test_bundled_kb_path_falls_back_to_up_dir() {
        // Simulates a list-form bundle where Tauri rewrote `..` to `_up_`, so the
        // KB lands under resource_dir/_up_/knowledge-base. Only that layout exists
        // here (the dev fallback also exists at test time), so returning the _up_
        // path proves it is checked before the dev location.
        let resource_dir = TempDir::new("paths");
        std::fs::create_dir_all(resource_dir.join("_up_").join("knowledge-base")).unwrap();
        assert_eq!(
            bundled_kb_path(&resource_dir),
            resource_dir.join("_up_").join("knowledge-base")
        );
    }

    #[test]
    fn test_bundled_kb_path_prefers_release_over_up_dir() {
        // Both layouts present (a rebuild that changed the form, or a partial
        // install): the canonical release path must win over the _up_ fallback.
        let resource_dir = TempDir::new("paths");
        std::fs::create_dir_all(resource_dir.join("knowledge-base")).unwrap();
        std::fs::create_dir_all(resource_dir.join("_up_").join("knowledge-base")).unwrap();
        assert_eq!(
            bundled_kb_path(&resource_dir),
            resource_dir.join("knowledge-base")
        );
    }
}
