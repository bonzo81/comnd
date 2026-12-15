//! In-memory NetBox inventory and the single sync orchestration.
//!
//! `NetBoxInventory` wraps the persisted cache store and owns the write rules a
//! sync must respect: `enabled` and `overlay` are user-owned and survive a sync
//! by `netbox_id`. `sync` resolves nothing — the caller (a Tauri command)
//! passes in config, token and platform policy, so this module never touches
//! `AppState` and no lock guard is held across an await.

use std::collections::HashMap;
use std::path::Path;
use std::sync::Mutex;

use super::cache::{NetBoxCache, NetBoxCacheStore, CACHE_VERSION};
use super::client::{NetBoxClient, RawNetBoxDevice};
use super::{
    sanitize_name, slugify, DeviceOverlay, NetBoxConfig, NetBoxDeviceEntry, NetBoxGeo,
    PlatformPolicy, SyncReport,
};

/// The three sync preconditions. They live here and only here; every path
/// that needs them reaches them through the helpers below.
const ERR_DISABLED: &str = "NetBox integration is disabled — enable it in Settings → NetBox";
const ERR_NO_URL: &str = "No NetBox URL configured — set one in Settings → NetBox";
const ERR_NO_TOKEN: &str = "No NetBox API token saved — enter one in Settings → NetBox";

/// The disabled guard.
pub(crate) fn ensure_enabled(config: &NetBoxConfig) -> Result<(), String> {
    if config.enabled {
        Ok(())
    } else {
        Err(ERR_DISABLED.to_string())
    }
}

/// The empty-URL guard.
pub(crate) fn ensure_url(config: &NetBoxConfig) -> Result<(), String> {
    if config.base_url.trim().is_empty() {
        Err(ERR_NO_URL.to_string())
    } else {
        Ok(())
    }
}

/// The two configuration guards, in their original order, without the token
/// lookup. `sync` starts here, and a command calls it before reading the
/// keyring so a keyring failure cannot mask the disabled / empty-URL guidance.
pub(crate) fn preflight(config: &NetBoxConfig) -> Result<(), String> {
    ensure_enabled(config)?;
    ensure_url(config)
}

/// Build cache entries from raw devices under a platform policy.
/// `include_without_primary_ip` decides whether a device with no primary IP is
/// cached (and therefore listable) or skipped. Returns the entries plus the
/// sync report (unmatched slugs recorded once each; `no_primary_ip` counts
/// every device seen without one either way).
pub(crate) fn build_entries(
    raw: &[RawNetBoxDevice],
    policy: &PlatformPolicy,
    include_without_primary_ip: bool,
) -> (Vec<NetBoxDeviceEntry>, SyncReport) {
    let mut report = SyncReport {
        fetched: raw.len(),
        ..Default::default()
    };
    // The chassis roster is taken from the whole device list, before any row
    // is filtered out, so the tooltip can name members this cache does not
    // hold (no primary IP, or a platform policy that skips them).
    let mut rosters: HashMap<u64, Vec<(u32, u64, String)>> = HashMap::new();
    for d in raw {
        if let Some(chassis_id) = d.chassis_id {
            rosters.entry(chassis_id).or_default().push((
                d.vc_position.unwrap_or(u32::MAX),
                d.netbox_id,
                sanitize_name(&d.name, d.netbox_id),
            ));
        }
    }
    let rosters: HashMap<u64, Vec<String>> = rosters
        .into_iter()
        .map(|(id, mut members)| {
            members.sort_by_key(|(position, netbox_id, _)| (*position, *netbox_id));
            (id, members.into_iter().map(|(_, _, name)| name).collect())
        })
        .collect();
    let mut entries = Vec::with_capacity(raw.len());
    for d in raw {
        if d.address.is_none() {
            report.no_primary_ip += 1;
            if !include_without_primary_ip {
                continue;
            }
        }
        match policy.resolve(d.platform_slug.as_deref()) {
            Some(platform) => entries.push(NetBoxDeviceEntry {
                netbox_id: d.netbox_id,
                name: sanitize_name(&d.name, d.netbox_id),
                address: d.address.clone(),
                platform,
                site: d
                    .site_slug
                    .as_deref()
                    .map(slugify)
                    .filter(|s| !s.is_empty()),
                location: d
                    .location_slug
                    .as_deref()
                    .map(slugify)
                    .filter(|s| !s.is_empty()),
                tags: d.tags.clone(),
                status: d.status.clone(),
                chassis_id: d.chassis_id,
                chassis_name: d.chassis_name.clone(),
                chassis_member_count: d.chassis_member_count,
                chassis_master: d.chassis_master,
                chassis_members: d
                    .chassis_id
                    .and_then(|id| rosters.get(&id).cloned())
                    .unwrap_or_default(),
                vc_position: d.vc_position,
                enabled: true,
                overlay: DeviceOverlay::default(),
            }),
            None => {
                report.skipped_platform += 1;
                if let Some(slug) = &d.platform_slug {
                    if !report.unmatched_platforms.contains(slug) {
                        report.unmatched_platforms.push(slug.clone());
                    }
                }
            }
        }
    }
    // `fetched` counts what the sync kept, which is what the toast and the
    // settings status line report. Devices the API returned but the sync did
    // not cache (no primary IP, skipped platform) are counted separately.
    report.fetched = entries.len();
    (entries, report)
}

/// Build a NetBox REST client from resolved config + token, applying the URL and token guards.
/// Shared with the settings commands so the guard text lives once.
pub(crate) fn client(config: &NetBoxConfig, token: Option<String>) -> Result<NetBoxClient, String> {
    ensure_url(config)?;
    let token = token.ok_or_else(|| ERR_NO_TOKEN.to_string())?;
    NetBoxClient::new(&config.base_url, &token, config.allow_invalid_certs)
}

/// The cached NetBox devices plus the rules that decide what a sync may
/// overwrite.
pub struct NetBoxInventory {
    store: NetBoxCacheStore,
}

impl NetBoxInventory {
    /// Create an inventory backed by `netbox-cache.json` in `data_dir`.
    pub fn new(data_dir: &Path) -> Result<Self, String> {
        Ok(NetBoxInventory {
            store: NetBoxCacheStore::new(data_dir)?,
        })
    }

    /// In-memory fallback (filesystem unavailable).
    pub fn in_memory() -> Self {
        NetBoxInventory {
            store: NetBoxCacheStore::in_memory(),
        }
    }

    pub fn get(&self) -> &NetBoxCache {
        self.store.get()
    }

    /// Run one sync against the configured NetBox instance.
    ///
    /// Takes the inventory mutex instead of `&mut self` so the lock is only
    /// taken once the network work is done: no guard ever crosses an await.
    /// The three preconditions (enabled, then URL, then token) are checked
    /// here, in that order, and nowhere else.
    pub async fn sync(
        inventory: &Mutex<NetBoxInventory>,
        config: NetBoxConfig,
        token: Option<String>,
        policy: PlatformPolicy,
    ) -> Result<SyncReport, String> {
        preflight(&config)?;
        let client = client(&config, token)?;
        let fetch = client.fetch_devices(&config.filters).await?;
        let geo = client.fetch_geo().await; // degrades internally — never fails the sync
        let (entries, mut report) = build_entries(
            &fetch.devices,
            &policy,
            config.show_devices_without_primary_ip,
        );
        report.no_primary_ip = fetch.no_primary_ip;

        log::info!(
            "NetBox sync: {} returned, {} no primary IP, {} skipped platform (unmatched: {}), {} cached",
            fetch.devices.len(),
            report.no_primary_ip,
            report.skipped_platform,
            if report.unmatched_platforms.is_empty() {
                "none".to_string()
            } else {
                report.unmatched_platforms.join(", ")
            },
            entries.len()
        );

        let mut netbox = inventory.lock().map_err(|e| e.to_string())?;
        netbox.apply_sync(report, entries, geo, config.show_devices_without_primary_ip)
    }

    /// Full-replace the device array from a sync. `enabled` and `overlay`
    /// survive across syncs by `netbox_id` match; devices gone from NetBox
    /// are gone locally (overlay dropped with them). `geo` replaces the
    /// cached geography tables (v2) — empty on fetch failure, which only
    /// degrades tree naming/nesting, never the device list.
    /// `includes_without_primary_ip` records whether this sync cached
    /// address-less devices.
    pub fn apply_sync(
        &mut self,
        report: SyncReport,
        devices: Vec<NetBoxDeviceEntry>,
        geo: NetBoxGeo,
        includes_without_primary_ip: bool,
    ) -> Result<SyncReport, String> {
        let cache = self.store.get_mut();
        let old: HashMap<u64, (bool, DeviceOverlay)> = cache
            .devices
            .iter()
            .map(|d| (d.netbox_id, (d.enabled, d.overlay.clone())))
            .collect();
        // Preferences of rows pruned while the device was addressless come
        // back with the device; entries for devices still present at the end
        // are dropped.
        let mut pruned = std::mem::take(&mut cache.pruned);
        cache.devices = devices
            .into_iter()
            .map(|mut d| {
                if let Some((enabled, overlay)) = old.get(&d.netbox_id) {
                    d.enabled = *enabled;
                    d.overlay = overlay.clone();
                    pruned.remove(&d.netbox_id);
                } else if let Some(saved) = pruned.remove(&d.netbox_id) {
                    d.enabled = saved.enabled;
                    d.overlay = saved.overlay;
                }
                d
            })
            .collect();
        cache.pruned = pruned;
        cache.version = CACHE_VERSION;
        cache.geo = geo;
        cache.includes_without_primary_ip = includes_without_primary_ip;
        cache.last_synced = Some(chrono::Utc::now().to_rfc3339());
        cache.sync_report = Some(report.clone());
        let device_count = cache.devices.len();
        self.store.save()?;
        log::info!(
            "NetBox cache applied: {} devices ({} previously known)",
            device_count,
            old.len()
        );
        Ok(report)
    }

    /// Drop cached devices that have no primary IP. Used when the user turns
    /// `show_devices_without_primary_ip` off, so the cache matches the
    /// setting without another sync. Each removed row's enable flag and
    /// overlay are kept for a later refresh. The cache is only published
    /// after the write succeeds, and a flag-only change is still saved.
    pub fn retain_with_primary_ip(&mut self) -> Result<(), String> {
        let mut next = self.store.get().clone();
        let before = next.devices.len();
        let mut kept = Vec::with_capacity(before);
        let mut removed = Vec::new();
        for device in std::mem::take(&mut next.devices) {
            if device.address.is_some() {
                kept.push(device);
            } else {
                removed.push(device);
            }
        }
        next.devices = kept;
        for device in &removed {
            next.pruned.insert(
                device.netbox_id,
                super::cache::PrunedPreferences {
                    enabled: device.enabled,
                    overlay: device.overlay.clone(),
                },
            );
        }
        let flag_changed = next.includes_without_primary_ip;
        next.includes_without_primary_ip = false;
        if removed.is_empty() && !flag_changed {
            return Ok(());
        }
        self.store.replace(next)?;
        log::info!(
            "NetBox cache pruned {} device(s) without a primary IP",
            removed.len()
        );
        Ok(())
    }

    pub fn set_enabled(&mut self, netbox_id: u64, enabled: bool) -> Result<(), String> {
        let device = self
            .store
            .get_mut()
            .devices
            .iter_mut()
            .find(|d| d.netbox_id == netbox_id)
            .ok_or_else(|| format!("NetBox device not found: {}", netbox_id))?;
        device.enabled = enabled;
        self.store.save()?;
        log::info!("NetBox device {} enabled={}", netbox_id, enabled);
        Ok(())
    }

    pub fn set_overlay(&mut self, netbox_id: u64, overlay: DeviceOverlay) -> Result<(), String> {
        let device = self
            .store
            .get_mut()
            .devices
            .iter_mut()
            .find(|d| d.netbox_id == netbox_id)
            .ok_or_else(|| format!("NetBox device not found: {}", netbox_id))?;
        device.overlay = overlay;
        self.store.save()?;
        log::info!("NetBox device {} overlay saved", netbox_id);
        Ok(())
    }

    /// Look up a cached device by materialized host id (`netbox:<id>`).
    pub fn find_by_host_id(&self, host_id: &str) -> Option<NetBoxDeviceEntry> {
        let id = host_id.strip_prefix("netbox:")?;
        let id: u64 = id.parse().ok()?;
        self.store
            .get()
            .devices
            .iter()
            .find(|d| d.netbox_id == id)
            .cloned()
    }

    /// Update `overlay.last_connected` for a device.
    pub fn touch(&mut self, netbox_id: u64) -> Result<(), String> {
        let device = self
            .store
            .get_mut()
            .devices
            .iter_mut()
            .find(|d| d.netbox_id == netbox_id)
            .ok_or_else(|| format!("NetBox device not found: {}", netbox_id))?;
        device.overlay.last_connected = Some(chrono::Utc::now().to_rfc3339());
        self.store.save()?;
        log::debug!("NetBox device {} touched", netbox_id);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    use crate::credentials::CredentialSource;
    use crate::fixtures::*;
    use crate::netbox::client::RawNetBoxDevice;
    use crate::netbox::{DeviceOverlay, NetBoxConfig, NetBoxGeo, PlatformPolicy, SyncReport};

    #[test]
    fn test_build_entries_report_and_sanitization() {
        let raw = vec![
            RawNetBoxDevice {
                netbox_id: 1,
                name: "known-device".into(),
                address: Some("10.0.0.1".into()),
                platform_slug: Some("cisco-ios".into()),
                site_slug: Some("DC1".into()),
                location_slug: Some("Rack Row 1".into()),
                tags: vec!["prod".into()],
                status: "active".into(),
                description: String::new(),
                chassis_id: Some(11),
                chassis_name: Some("core-sw".into()),
                chassis_member_count: Some(2),
                chassis_master: true,
                chassis_master_known: true,
                vc_position: Some(1),
            },
            RawNetBoxDevice {
                netbox_id: 2,
                name: "weird\u{0007}name".into(),
                address: Some("10.0.0.2".into()),
                platform_slug: Some("foo-os".into()),
                site_slug: None,
                location_slug: None,
                tags: vec![],
                status: "offline".into(),
                description: String::new(),
                chassis_id: None,
                chassis_name: None,
                chassis_member_count: None,
                chassis_master: false,
                chassis_master_known: false,
                vc_position: None,
            },
        ];
        let (entries, report) = build_entries(&raw, &PlatformPolicy::default(), false);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].platform, "cisco-iosxe");
        assert_eq!(entries[0].chassis_name.as_deref(), Some("core-sw"));
        assert_eq!(entries[0].chassis_member_count, Some(2));
        // Site/location slugified for synthetic group ids
        assert_eq!(entries[0].site.as_deref(), Some("dc1"));
        assert_eq!(entries[0].location.as_deref(), Some("rackrow1"));
        assert!(entries[0].enabled);
        assert_eq!(entries[0].overlay, DeviceOverlay::default());
        assert_eq!(
            report.fetched, 1,
            "only the device kept in the cache is counted"
        );
        assert_eq!(report.skipped_platform, 1);
        assert_eq!(report.unmatched_platforms, vec!["foo-os"]);

        // With fallback policy the unmatched device is kept
        let policy = PlatformPolicy {
            fallback: Some("linux-bash".into()),
            ..Default::default()
        };
        let (entries, report) = build_entries(&raw, &policy, false);
        assert_eq!(entries.len(), 2);
        assert_eq!(report.skipped_platform, 0);
        assert_eq!(report.unmatched_platforms.len(), 0);
        // Control chars stripped from names
        assert_eq!(entries[1].name, "weirdname");
        assert_eq!(entries[1].platform, "linux-bash");
    }

    // ─── Sync orchestration (guards + mock server) ─────────────────

    fn sync_config(base_url: &str) -> NetBoxConfig {
        NetBoxConfig {
            enabled: true,
            base_url: base_url.to_string(),
            ..Default::default()
        }
    }

    /// Address-less devices are cached only when the setting asks for them,
    /// and the cache records which policy produced it.
    #[tokio::test]
    async fn test_sync_caches_ip_less_devices_only_when_the_setting_is_on() {
        let mock = crate::netbox::mock::MockNetBox::start().await;
        let inventory = Mutex::new(NetBoxInventory::in_memory());

        // Default (off): the mock's one IP-less device is fetched and counted
        // but not cached.
        NetBoxInventory::sync(
            &inventory,
            sync_config(&mock.base_url),
            Some("nbt_v2.ro".into()),
            PlatformPolicy::default(),
        )
        .await
        .unwrap();
        {
            let inv = inventory.lock().unwrap();
            assert_eq!(inv.get().devices.len(), 5);
            assert!(!inv.get().includes_without_primary_ip);
        }

        // On: a second sync caches it and records the policy.
        let with_ip_less = NetBoxConfig {
            show_devices_without_primary_ip: true,
            ..sync_config(&mock.base_url)
        };
        NetBoxInventory::sync(
            &inventory,
            with_ip_less,
            Some("nbt_v2.ro".into()),
            PlatformPolicy::default(),
        )
        .await
        .unwrap();
        mock.stop();
        let inv = inventory.lock().unwrap();
        assert_eq!(inv.get().devices.len(), 6);
        assert!(inv.get().includes_without_primary_ip);
        assert_eq!(
            inv.get()
                .devices
                .iter()
                .filter(|d| d.address.is_none())
                .count(),
            1
        );
    }

    #[test]
    fn test_retain_with_primary_ip_prunes_and_clears_the_flag() {
        let dir = TempDir::new("netbox-prune");
        let mut store = NetBoxInventory::new(&dir).unwrap();
        let mut ip_less = sample_entry(2, true);
        ip_less.address = None;
        store
            .apply_sync(
                SyncReport::default(),
                vec![sample_entry(1, true), ip_less],
                NetBoxGeo::default(),
                true,
            )
            .unwrap();
        assert!(store.get().includes_without_primary_ip);

        store.retain_with_primary_ip().unwrap();

        assert_eq!(store.get().devices.len(), 1);
        assert_eq!(store.get().devices[0].netbox_id, 1);
        assert!(!store.get().includes_without_primary_ip);
        // Persisted, so a reopen agrees.
        let fresh = NetBoxInventory::new(&dir).unwrap();
        assert_eq!(fresh.get().devices.len(), 1);
        assert!(!fresh.get().includes_without_primary_ip);
    }

    /// The three preconditions live in `sync` alone, in this order, with
    /// their original wording.
    #[tokio::test]
    async fn test_sync_guards_disabled_url_then_token() {
        let inventory = Mutex::new(NetBoxInventory::in_memory());

        let disabled = NetBoxConfig::default();
        let err = NetBoxInventory::sync(&inventory, disabled, None, PlatformPolicy::default())
            .await
            .unwrap_err();
        assert_eq!(
            err,
            "NetBox integration is disabled — enable it in Settings → NetBox"
        );

        let err = NetBoxInventory::sync(
            &inventory,
            sync_config("   "),
            None,
            PlatformPolicy::default(),
        )
        .await
        .unwrap_err();
        assert_eq!(
            err,
            "No NetBox URL configured — set one in Settings → NetBox"
        );

        let err = NetBoxInventory::sync(
            &inventory,
            sync_config("http://127.0.0.1:1"),
            None,
            PlatformPolicy::default(),
        )
        .await
        .unwrap_err();
        assert_eq!(
            err,
            "No NetBox API token saved — enter one in Settings → NetBox"
        );
    }

    /// The config-only guards a command runs before the keyring: disabled
    /// first, then URL, and no `enabled` check in `ensure_url` (the client
    /// builder never looked at it).
    #[test]
    fn test_preflight_guards_order_and_wording() {
        let disabled_and_empty = NetBoxConfig::default();
        assert_eq!(
            preflight(&disabled_and_empty).unwrap_err(),
            "NetBox integration is disabled — enable it in Settings → NetBox"
        );

        assert_eq!(
            preflight(&sync_config("   ")).unwrap_err(),
            "No NetBox URL configured — set one in Settings → NetBox"
        );

        let disabled_with_url = NetBoxConfig {
            base_url: "http://127.0.0.1:1".to_string(),
            ..Default::default()
        };
        assert!(ensure_url(&disabled_with_url).is_ok());
        assert!(preflight(&disabled_with_url).is_err());
        assert!(preflight(&sync_config("http://127.0.0.1:1")).is_ok());
    }

    /// A full sync against the mock server, with no Tauri state involved.
    #[tokio::test]
    async fn test_sync_applies_inventory_from_mock_server() {
        let mock = crate::netbox::mock::MockNetBox::start().await;
        let inventory = Mutex::new(NetBoxInventory::in_memory());

        let report = NetBoxInventory::sync(
            &inventory,
            sync_config(&mock.base_url),
            Some("nbt_v2.ro".into()),
            PlatformPolicy::default(),
        )
        .await
        .unwrap();
        mock.stop();

        assert_eq!(
            report.fetched, 5,
            "only cached devices are counted; the IP-less one is not cached"
        );
        assert_eq!(report.no_primary_ip, 1);
        assert_eq!(
            report.skipped_platform, 0,
            "every mock device is on a mapped platform: {:?}",
            report
        );

        let inv = inventory.lock().unwrap();
        let cache = inv.get();
        assert_eq!(cache.version, 2);
        assert!(cache.last_synced.is_some());
        assert_eq!(cache.sync_report.as_ref().unwrap().fetched, 5);
        // The IP-less device is fetched but not cached while the
        // show-without-IP setting is off (the default).
        assert_eq!(cache.devices.len(), 5);
        assert!(!cache.includes_without_primary_ip);
        assert!(cache.devices.iter().all(|d| d.address.is_some()));
        assert!(cache.devices.iter().all(|d| d.enabled));
        assert!(!cache.geo.regions.is_empty(), "geo regions cached");
        assert!(!cache.geo.sites.is_empty(), "geo sites cached");
        assert!(!cache.geo.locations.is_empty(), "geo locations cached");
    }

    /// `fetch_geo` degrades to empty tables — it never fails the sync.
    #[tokio::test]
    async fn test_sync_survives_geo_failure() {
        let (base, server) = crate::netbox::mock::start_mock(|_base| {
            Arc::new(|_method: &str, path: &str, _auth: &str| {
                if path.starts_with("/api/dcim/devices") {
                    crate::netbox::mock::page(
                        None,
                        vec![serde_json::json!({
                            "id": 1,
                            "url": "http://netbox/api/dcim/devices/1/",
                            "display": "r1",
                            "name": "r1",
                            "description": "",
                            "status": { "value": "active", "label": "Active" },
                            "site": null,
                            "location": null,
                            "platform": { "id": 2, "name": "Cisco IOS", "slug": "cisco-ios" },
                            "primary_ip4": { "id": 9, "family": 4, "address": "10.0.0.1/24" },
                            "primary_ip6": null,
                            "tags": []
                        })],
                    )
                } else {
                    (500, r#"{"detail":"boom"}"#.into(), vec![])
                }
            })
        })
        .await;

        let inventory = Mutex::new(NetBoxInventory::in_memory());
        let report = NetBoxInventory::sync(
            &inventory,
            sync_config(&base),
            Some("nbt_v2.ro".into()),
            PlatformPolicy::default(),
        )
        .await
        .expect("a geo failure must not fail the sync");
        server.abort();

        assert_eq!(report.fetched, 1);
        let inv = inventory.lock().unwrap();
        let cache = inv.get();
        assert_eq!(cache.devices.len(), 1);
        assert_eq!(cache.devices[0].platform, "cisco-iosxe");
        assert!(cache.geo.regions.is_empty());
        assert!(cache.geo.sites.is_empty());
        assert!(cache.geo.locations.is_empty());
    }

    #[tokio::test]
    async fn test_sync_survives_chassis_lookup_failure() {
        let (base, server) = crate::netbox::mock::start_mock(|_base| {
            Arc::new(|_method: &str, path: &str, _auth: &str| {
                if path.starts_with("/api/dcim/devices") {
                    crate::netbox::mock::page(
                        None,
                        vec![serde_json::json!({
                            "id": 1,
                            "url": "http://netbox/api/dcim/devices/1/",
                            "display": "core-sw-1",
                            "name": "core-sw-1",
                            "description": "",
                            "status": { "value": "active", "label": "Active" },
                            "site": null,
                            "location": null,
                            "platform": { "id": 2, "name": "Cisco IOS", "slug": "cisco-ios" },
                            "primary_ip4": { "id": 9, "family": 4, "address": "10.0.0.11/24" },
                            "primary_ip6": null,
                            "tags": [],
                            "virtual_chassis": { "id": 77 }
                        })],
                    )
                } else if path.starts_with("/api/dcim/virtual-chassis/77") {
                    (500, r#"{"detail":"boom"}"#.into(), vec![])
                } else {
                    crate::netbox::mock::page(None, vec![])
                }
            })
        })
        .await;

        let inventory = Mutex::new(NetBoxInventory::in_memory());
        let report = NetBoxInventory::sync(
            &inventory,
            sync_config(&base),
            Some("nbt_v2.ro".into()),
            PlatformPolicy::default(),
        )
        .await
        .expect("a chassis lookup failure must not fail the sync");
        server.abort();

        assert_eq!(report.fetched, 1);
        let inv = inventory.lock().unwrap();
        let devices = &inv.get().devices;
        assert_eq!(devices.len(), 1, "the device must not be dropped");
        assert_eq!(devices[0].name, "core-sw-1");
        assert_eq!(devices[0].chassis_name, None, "device name is preserved");
        assert_eq!(devices[0].chassis_member_count, None);
    }

    /// The chassis roster is taken from the whole device list, so it names
    /// members the cache does not hold and orders them by VC position.
    #[test]
    fn test_build_entries_carries_the_full_chassis_roster() {
        let member = |id: u64, name: &str, address: Option<&str>, position: u32| RawNetBoxDevice {
            netbox_id: id,
            name: name.into(),
            address: address.map(str::to_string),
            platform_slug: Some("cisco-ios".into()),
            site_slug: Some("dc1".into()),
            location_slug: None,
            tags: vec![],
            status: "active".into(),
            description: String::new(),
            chassis_id: Some(900),
            chassis_name: Some("core-sw".into()),
            chassis_member_count: Some(3),
            chassis_master: position == 2,
            chassis_master_known: true,
            vc_position: Some(position),
        };
        let raw = vec![
            member(11, "core-sw-1", None, 3),
            member(12, "core-sw-2", Some("10.0.0.2"), 2),
            member(13, "core-sw-3", Some("10.0.0.3"), 1),
        ];
        let (entries, report) = build_entries(&raw, &PlatformPolicy::default(), false);
        // The addressless member is not cached, but it is in every roster.
        assert_eq!(entries.len(), 2);
        assert_eq!(report.no_primary_ip, 1);
        let roster: Vec<String> = ["core-sw-3", "core-sw-2", "core-sw-1"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        assert!(entries.iter().all(|e| e.chassis_members == roster));
    }

    /// Preferences of a pruned addressless row survive a later sync.
    #[test]
    fn test_prune_keeps_preferences_and_a_later_sync_restores_them() {
        let dir = TempDir::new("netbox-prune-prefs");
        let mut store = NetBoxInventory::new(&dir).unwrap();
        let mut ip_less = sample_entry(2, true);
        ip_less.address = None;
        ip_less.enabled = false;
        ip_less.overlay.notes = Some("lab switch".into());
        store
            .apply_sync(
                SyncReport::default(),
                vec![sample_entry(1, true), ip_less.clone()],
                NetBoxGeo::default(),
                true,
            )
            .unwrap();

        store.retain_with_primary_ip().unwrap();
        assert_eq!(store.get().devices.len(), 1);
        let saved = store.get().pruned.get(&2).expect("preferences kept");
        assert!(!saved.enabled);
        assert_eq!(saved.overlay.notes.as_deref(), Some("lab switch"));

        // The device returns in a later sync as a fresh row with default
        // preferences: only the restore can bring them back.
        let mut returned = sample_entry(2, true);
        returned.address = None;
        assert!(returned.enabled, "the fresh row starts enabled");
        assert_eq!(returned.overlay.notes, None);
        store
            .apply_sync(
                SyncReport::default(),
                vec![sample_entry(1, true), returned],
                NetBoxGeo::default(),
                true,
            )
            .unwrap();
        let restored = store
            .get()
            .devices
            .iter()
            .find(|d| d.netbox_id == 2)
            .expect("device restored");
        assert!(!restored.enabled, "the disabled flag survives the prune");
        assert_eq!(restored.overlay.notes.as_deref(), Some("lab switch"));
        assert!(store.get().pruned.is_empty());
    }

    #[test]
    fn test_apply_sync_preserves_enabled_and_overlay() {
        let dir = TempDir::new("netbox-inventory");
        let mut store = NetBoxInventory::new(&dir).unwrap();
        store
            .apply_sync(
                SyncReport::default(),
                vec![sample_entry(1, true), sample_entry(2, true)],
                NetBoxGeo::default(),
                false,
            )
            .unwrap();

        // User state changes after first sync
        store.set_enabled(1, false).unwrap();
        let overlay = DeviceOverlay {
            username: Some("admin".into()),
            port: Some(2222),
            credential: Some(CredentialSource::Password),
            last_connected: Some("2026-08-27T10:00:00Z".into()),
            notes: Some("core router".into()),
            legacy_ssh: crate::hosts::LegacySshAlgorithms {
                kex: true,
                mac: true,
                ..Default::default()
            },
        };
        store.set_overlay(2, overlay.clone()).unwrap();

        // Re-sync: device 1 gone from NetBox, device 2 present, device 3 new
        store
            .apply_sync(
                SyncReport::default(),
                vec![sample_entry(2, true), sample_entry(3, true)],
                NetBoxGeo::default(),
                false,
            )
            .unwrap();

        let cache = store.get();
        assert_eq!(cache.devices.len(), 2);
        // Device 1 dropped
        assert!(!cache.devices.iter().any(|d| d.netbox_id == 1));
        // Device 2 kept its overlay
        let d2 = cache.devices.iter().find(|d| d.netbox_id == 2).unwrap();
        assert_eq!(d2.overlay, overlay);
        assert_eq!(d2.overlay.port, Some(2222));
        // Device 3 fresh defaults
        let d3 = cache.devices.iter().find(|d| d.netbox_id == 3).unwrap();
        assert!(d3.enabled);
        assert_eq!(d3.overlay, DeviceOverlay::default());
    }

    #[test]
    fn test_find_by_host_id_and_touch_and_setters() {
        let dir = TempDir::new("netbox-inventory");
        let mut store = NetBoxInventory::new(&dir).unwrap();
        store
            .apply_sync(
                SyncReport::default(),
                vec![sample_entry(7, true)],
                NetBoxGeo::default(),
                false,
            )
            .unwrap();

        assert!(store.find_by_host_id("netbox:7").is_some());
        assert!(store.find_by_host_id("netbox:999").is_none());
        assert!(store.find_by_host_id("some-uuid").is_none());
        assert_eq!(
            store
                .find_by_host_id("netbox:7")
                .unwrap()
                .address
                .as_deref(),
            Some("10.0.0.7")
        );

        store.touch(7).unwrap();
        let d = store.find_by_host_id("netbox:7").unwrap();
        assert!(d.overlay.last_connected.is_some());

        store.set_enabled(7, false).unwrap();
        assert!(!store.find_by_host_id("netbox:7").unwrap().enabled);

        // Unknown id errors
        assert!(store.set_enabled(999, true).is_err());
        assert!(store.set_overlay(999, DeviceOverlay::default()).is_err());
        assert!(store.touch(999).is_err());

        // Persisted across reopen
        let fresh = NetBoxInventory::new(&dir).unwrap();
        assert!(!fresh.find_by_host_id("netbox:7").unwrap().enabled);
        assert!(fresh
            .find_by_host_id("netbox:7")
            .unwrap()
            .overlay
            .last_connected
            .is_some());
    }

    #[test]
    fn test_cache_roundtrip() {
        let dir = TempDir::new("netbox-inventory");
        let mut inventory = NetBoxInventory::new(&dir).unwrap();
        inventory
            .apply_sync(
                SyncReport {
                    fetched: 1,
                    ..Default::default()
                },
                vec![sample_entry(1, true)],
                NetBoxGeo::default(),
                false,
            )
            .unwrap();
        assert!(inventory.get().last_synced.is_some());

        // Reopening reads the cache the sync wrote.
        let fresh = NetBoxInventory::new(&dir).unwrap();
        assert_eq!(fresh.get().devices.len(), 1);
        assert_eq!(fresh.get().devices[0].name, "dev-1");
        assert_eq!(fresh.get().sync_report.as_ref().unwrap().fetched, 1);
        assert_eq!(fresh.get().version, 2);
    }
}
