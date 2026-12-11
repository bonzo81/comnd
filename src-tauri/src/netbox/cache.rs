//! Persisted NetBox device cache (`netbox-cache.json`).
//!
//! The store owns the file and the in-memory copy; the sync rules that decide
//! what a sync may overwrite live in `inventory` — a device's `enabled` and
//! `overlay` are the only user-owned fields and survive a sync there.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::{NetBoxDeviceEntry, NetBoxGeo, SyncReport};

// ─── Cache store (plan §7.3) ────────────────────────────────────────

pub(crate) const CACHE_VERSION: u32 = 2;

/// User-owned device preferences kept after the device row is pruned. Turning
/// "Show devices with no primary IP" off drops those rows, but the device can
/// return on a later refresh; its enable flag and overlay must survive (issue
/// #326 review).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PrunedPreferences {
    #[serde(default = "default_enabled")]
    pub enabled: bool,
    #[serde(default)]
    pub overlay: super::DeviceOverlay,
}

fn default_enabled() -> bool {
    true
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct NetBoxCache {
    #[serde(default)]
    pub version: u32,
    #[serde(default)]
    pub last_synced: Option<String>,
    #[serde(default)]
    pub sync_report: Option<SyncReport>,
    #[serde(default)]
    pub devices: Vec<NetBoxDeviceEntry>,
    /// Preferences of rows pruned by turning the addressless-device setting
    /// off, keyed by NetBox device id. Restored when the device returns.
    #[serde(default)]
    pub pruned: std::collections::HashMap<u64, PrunedPreferences>,
    /// Geography tables for the nav-tree hierarchy (v2): regions, sites,
    /// locations with parent links. Empty on pre-v2 caches — the tree
    /// degrades to slug-named site → flat locations.
    #[serde(default)]
    pub geo: NetBoxGeo,
    /// Whether the sync that wrote this cache included devices with no
    /// primary IP. The settings UI compares it with the saved setting to say
    /// when a refresh is needed, instead of guessing.
    #[serde(default)]
    pub includes_without_primary_ip: bool,
}

pub struct NetBoxCacheStore {
    cache_path: Option<PathBuf>,
    cache: NetBoxCache,
}

impl NetBoxCacheStore {
    /// Create a store backed by `netbox-cache.json` in `data_dir`.
    pub fn new(data_dir: &std::path::Path) -> Result<Self, String> {
        crate::paths::ensure_data_dir(data_dir)
            .map_err(|e| format!("Failed to create data dir: {}", e))?;
        let cache_path = data_dir.join("netbox-cache.json");
        Ok(NetBoxCacheStore {
            cache: load_cache_from_file(&cache_path),
            cache_path: Some(cache_path),
        })
    }

    /// In-memory fallback (filesystem unavailable).
    pub fn in_memory() -> Self {
        NetBoxCacheStore {
            cache_path: None,
            cache: NetBoxCache::default(),
        }
    }

    pub fn get(&self) -> &NetBoxCache {
        &self.cache
    }

    /// Mutable access for the sync/settings rules in `inventory`. Mutations
    /// stay in memory until `save` is called.
    pub(crate) fn get_mut(&mut self) -> &mut NetBoxCache {
        &mut self.cache
    }

    pub(crate) fn save(&self) -> Result<(), String> {
        if let Some(ref path) = self.cache_path {
            let json = serde_json::to_string_pretty(&self.cache)
                .map_err(|e| format!("Failed to serialize netbox cache: {}", e))?;
            crate::paths::secure_write(path, json.as_bytes()).map_err(|e| {
                log::error!("Failed to write netbox cache to {}: {}", path.display(), e);
                format!("Failed to write netbox cache: {}", e)
            })?;
        }
        Ok(())
    }

    /// Publish `next` only if it reaches disk: a failed write leaves the
    /// in-memory cache exactly as it was, so a retry still sees the work it
    /// has to do.
    pub(crate) fn replace(&mut self, next: NetBoxCache) -> Result<(), String> {
        let previous = std::mem::replace(&mut self.cache, next);
        if let Err(e) = self.save() {
            self.cache = previous;
            return Err(e);
        }
        Ok(())
    }
}

/// Load the cache from disk; corrupt files are preserved as `.corrupt-<ts>`
/// and an empty cache is returned (mirrors `load_hosts_from_file`).
fn load_cache_from_file(path: &Path) -> NetBoxCache {
    crate::paths::load_json_or_preserve::<NetBoxCache>(path)
}

// --------------------------------------------------------------------------
// Cache store.
// --------------------------------------------------------------------------
#[cfg(test)]
mod tests {
    use super::*;

    use crate::fixtures::*;

    #[test]
    fn test_cache_preserves_corrupt_file() {
        let dir = TempDir::new("netbox-cache");
        let path = dir.join("netbox-cache.json");
        std::fs::write(&path, "{not valid json").unwrap();

        let store = NetBoxCacheStore::new(&dir).unwrap();
        assert!(store.get().devices.is_empty());
        assert!(!path.exists(), "corrupt cache should be renamed away");
        let preserved = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .any(|e| {
                e.file_name()
                    .to_string_lossy()
                    .starts_with("netbox-cache.json.corrupt-")
            });
        assert!(preserved, "expected a .corrupt-<ts> backup file");
    }
}
