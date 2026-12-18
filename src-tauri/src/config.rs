//! Application configuration — persisted settings for the LLM API, KB paths, etc.
//!
//! Config lives in the app data directory as `config.json`,
//! alongside `hosts.json` and `credentials.json`.

use crate::state::AppState;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use tauri::Emitter;

// ─── Types ──────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppConfig {
    /// LLM API wire format: "openai" (OpenAI-compatible) or "anthropic".
    /// Any provider is reachable via base_url; the format only selects the
    /// endpoint/auth shape.
    #[serde(default = "default_llm_api_format")]
    pub llm_api_format: String,
    #[serde(default = "default_llm_base_url", alias = "ollama_base_url")]
    pub llm_base_url: String,
    #[serde(default = "default_llm_model", alias = "ollama_model")]
    pub llm_model: String,
    /// Transient — loaded from the OS keychain at runtime, never persisted
    /// to config.json.
    #[serde(skip)]
    pub llm_api_key: Option<String>,
    #[serde(
        default = "default_llm_context_length",
        alias = "ollama_context_length"
    )]
    pub llm_context_length: u32,
    #[serde(default = "default_log_level")]
    pub log_level: String,
    #[serde(default = "default_log_max_size_mb")]
    pub log_max_size_mb: u32,
    #[serde(default)]
    pub log_file_path: Option<String>,
    /// Maximum concurrent SSH sessions. Default 30. 0 = unlimited.
    #[serde(default = "default_max_sessions")]
    pub max_sessions: u32,
    /// What to do when connecting to a host that already has a live session:
    /// "ask" (prompt), "allow" (open another session), "focus" (switch to the
    /// existing session). Defaults to "ask" so older config files keep the
    /// prompt. See docs/specs/04-connection-manager.md.
    #[serde(default = "default_duplicate_session_policy")]
    pub duplicate_session_policy: String,
    /// Per-session output logging to file. Opt-in; defaults to false.
    #[serde(default)]
    pub session_logging: bool,
    /// Include `[HH:MM:SS]` timestamp per chunk in session logs. Default true.
    #[serde(default = "default_true")]
    pub session_log_timestamps: bool,
    /// Custom session log directory. `None` = default `<data_dir>/session-logs`.
    #[serde(default)]
    pub session_log_dir: Option<String>,
    /// Reconnect a session that dropped for a network reason (`connection_lost`).
    /// Global; defaults to on. See issue #329.
    #[serde(default = "default_true")]
    pub auto_reconnect: bool,
    /// Register Comnd as the operating system handler for `ssh://` links.
    /// Opt-in; defaults to off. On macOS the scheme is declared statically and
    /// this flag gates whether incoming links are acted on.
    #[serde(default)]
    pub ssh_link_handler: bool,
    /// Ask before connecting when an `ssh://` link arrives. Defaults to on;
    /// turning it off lets validated links connect directly.
    #[serde(default = "default_true")]
    pub confirm_ssh_link: bool,
    /// Per-provider settings (chunk 6+). Key = provider id, value =
    /// provider-specific JSON parsed by that provider. Secrets never live
    /// here — they go in the OS keychain (`comnd_provider_<id>`).
    #[serde(default)]
    pub providers: std::collections::HashMap<String, serde_json::Value>,
    /// Host source integrations (NetBox, future LibreNMS). Key = source id,
    /// value = source-specific JSON. Mirrors `providers`; secrets never live
    /// here — they go in the OS keyring (`comnd_source_<id>_*`).
    #[serde(default)]
    pub host_sources: std::collections::HashMap<String, serde_json::Value>,
    /// User keyboard shortcut overrides (docs/specs/11). Key = shortcut
    /// action id, value = platform-agnostic canonical combo,
    /// e.g. "toggle-kb" -> "Mod+Shift+K".
    #[serde(default)]
    pub shortcuts: std::collections::HashMap<String, String>,
    /// Side panel home and geometry (docs/plans/066). Never records whether the
    /// panel is open — the panel always starts closed.
    #[serde(default)]
    pub panel: PanelConfig,
    #[serde(default, deserialize_with = "deserialize_terminal_events")]
    pub terminal_events: TerminalEventConfig,
}

fn deserialize_terminal_events<'de, D>(deserializer: D) -> Result<TerminalEventConfig, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let events = TerminalEventConfig::deserialize(deserializer)?;
    events.validate().map_err(serde::de::Error::custom)?;
    Ok(events)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TerminalEventConfig {
    pub enabled: bool,
    pub rules: Vec<TerminalEventRule>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct TerminalEventRule {
    pub id: String,
    pub name: String,
    pub color: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub values: Vec<String>,
    pub platforms: Vec<String>,
    #[serde(default)]
    pub case_sensitive: bool,
    pub visible: bool,
}

impl Default for TerminalEventConfig {
    fn default() -> Self {
        serde_json::from_str(include_str!("../../src/lib/terminal-event-defaults.json"))
            .expect("bundled terminal event defaults must be valid")
    }
}

impl TerminalEventConfig {
    pub fn validate(&self) -> Result<(), String> {
        if self.rules.len() > 64 {
            return Err("At most 64 terminal events are allowed".into());
        }
        let mut ids = std::collections::HashSet::new();
        let mut names = std::collections::HashSet::new();
        for rule in &self.rules {
            if rule.id.is_empty()
                || rule.id.len() > 80
                || !rule
                    .id
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '-')
                || !ids.insert(&rule.id)
                || rule.name.trim().is_empty()
                || rule.name.chars().count() > 40
                || !names.insert(rule.name.trim().to_lowercase())
            {
                return Err("Event names and IDs must be valid and unique".into());
            }
            if rule.color.len() != 7
                || !rule.color.starts_with('#')
                || !rule.color[1..].bytes().all(|c| c.is_ascii_hexdigit())
            {
                return Err("Choose a valid event color".into());
            }
            if rule.platforms.is_empty()
                || rule.platforms.len() > 64
                || rule
                    .platforms
                    .iter()
                    .any(|p| p.trim().is_empty() || p.len() > 128)
                || (rule.platforms.iter().any(|p| p == "*") && rule.platforms.len() != 1)
            {
                return Err("Choose at least one platform, or All platforms".into());
            }
            if !matches!(rule.kind.as_str(), "command" | "contains" | "prefix")
                || (rule.kind == "command") != (rule.id == "commands")
                || rule.values.len() > 64
                || rule
                    .values
                    .iter()
                    .any(|v| v.trim().is_empty() || v.chars().count() > 256)
                || (rule.kind != "command" && rule.values.is_empty())
            {
                return Err("Each output event needs valid literal match values".into());
            }
        }
        if !ids.contains(&"commands".to_string()) {
            return Err("The built-in User commands event must be kept".into());
        }
        Ok(())
    }
}

/// Side panel persisted state. See `crate::panel` for the window that uses it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PanelConfig {
    /// Where the panel lives when opened: docked in the main window (`false`) or
    /// in its own window (`true`). This is the user's choice, not the open state,
    /// so relaunching with the panel closed never opens a window.
    #[serde(default)]
    pub undocked: bool,
    /// Width of the docked panel, in CSS px. Clamped on read so a hand-edited
    /// file cannot make the docked panel swallow the terminal.
    #[serde(default = "default_panel_docked_width")]
    pub docked_width: u32,
    /// Rectangle of the undocked window in physical pixels. `None` means the
    /// window has never been shown, so it opens centred on the primary monitor.
    #[serde(default)]
    pub window: Option<PanelWindowGeometry>,
}

impl Default for PanelConfig {
    fn default() -> Self {
        PanelConfig {
            undocked: false,
            docked_width: default_panel_docked_width(),
            window: None,
        }
    }
}

/// Position and size of the undocked panel window, in physical pixels — the same
/// units `outer_position()` and `inner_size()` report, so the saved rectangle
/// round-trips through `set_position` + `set_size` without a DPI conversion.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub struct PanelWindowGeometry {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

impl Default for AppConfig {
    fn default() -> Self {
        AppConfig {
            llm_api_format: default_llm_api_format(),
            llm_base_url: default_llm_base_url(),
            llm_model: default_llm_model(),
            llm_api_key: None,
            llm_context_length: default_llm_context_length(),
            log_level: default_log_level(),
            log_max_size_mb: default_log_max_size_mb(),
            log_file_path: None,
            max_sessions: default_max_sessions(),
            duplicate_session_policy: default_duplicate_session_policy(),
            session_logging: false,
            session_log_timestamps: true,
            session_log_dir: None,
            auto_reconnect: true,
            ssh_link_handler: false,
            confirm_ssh_link: true,
            providers: Default::default(),
            host_sources: Default::default(),
            shortcuts: Default::default(),
            panel: PanelConfig::default(),
            terminal_events: TerminalEventConfig::default(),
        }
    }
}

fn default_panel_docked_width() -> u32 {
    320
}

fn default_llm_api_format() -> String {
    "openai".to_string()
}

fn default_llm_base_url() -> String {
    "http://localhost:11434".to_string()
}

fn default_llm_model() -> String {
    String::new()
}

fn default_llm_context_length() -> u32 {
    64000
}

fn default_log_level() -> String {
    "info".to_string()
}

fn default_log_max_size_mb() -> u32 {
    10
}

fn default_max_sessions() -> u32 {
    30
}

fn default_duplicate_session_policy() -> String {
    "ask".to_string()
}

fn default_true() -> bool {
    true
}

/// Map a config log-level string to a `log` crate level filter.
/// Unknown values fall back to `Info`.
pub fn parse_log_level_filter(level: &str) -> log::LevelFilter {
    match level.to_ascii_lowercase().as_str() {
        "debug" => log::LevelFilter::Debug,
        "info" => log::LevelFilter::Info,
        "warn" => log::LevelFilter::Warn,
        "error" => log::LevelFilter::Error,
        _ => log::LevelFilter::Info,
    }
}

// ─── LLM API Key (OS keychain) ─────────────────────────────────────

// ponytail: entry name predates the provider-generic rename; keep so existing
// users don't lose their stored key.
const LLM_KEY_ENTRY: &str = "comnd_ollama_api_key";

/// Save the LLM API key to the OS keychain, or delete it when `None`/empty.
pub fn save_llm_api_key(key: Option<String>) -> Result<(), String> {
    match key {
        Some(k) if !k.is_empty() => keyring::Entry::new("comnd", LLM_KEY_ENTRY)
            .and_then(|e| e.set_password(&k))
            .map_err(|e| e.to_string()),
        _ => keyring::Entry::new("comnd", LLM_KEY_ENTRY)
            .and_then(|e| e.delete_credential())
            .or_else(|e| {
                // Deleting a non-existent entry is not an error.
                if matches!(e, keyring::Error::NoEntry) {
                    Ok(())
                } else {
                    Err(e)
                }
            })
            .map_err(|e| e.to_string()),
    }
}

/// Get the LLM API key from the OS keychain. `None` when unset.
pub fn get_llm_api_key() -> Result<Option<String>, String> {
    match keyring::Entry::new("comnd", LLM_KEY_ENTRY).and_then(|e| e.get_password()) {
        Ok(k) => Ok(Some(k)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

// ─── Provider secrets (OS keychain) ────────────────────────────────

/// Save a provider secret (PAT, session key) to the OS keychain under
/// `comnd_provider_<id>`, or delete it when `None`/empty.
pub fn save_provider_secret(id: &str, secret: Option<String>) -> Result<(), String> {
    let entry = keyring::Entry::new("comnd", &format!("comnd_provider_{}", id))
        .map_err(|e| e.to_string())?;
    match secret {
        Some(k) if !k.is_empty() => entry.set_password(&k).map_err(|e| e.to_string()),
        _ => entry
            .delete_credential()
            .or_else(|e| {
                // Deleting a non-existent entry is not an error.
                if matches!(e, keyring::Error::NoEntry) {
                    Ok(())
                } else {
                    Err(e)
                }
            })
            .map_err(|e| e.to_string()),
    }
}

/// Get a provider secret from the OS keychain. `None` when unset.
pub fn get_provider_secret(id: &str) -> Result<Option<String>, String> {
    match keyring::Entry::new("comnd", &format!("comnd_provider_{}", id))
        .and_then(|e| e.get_password())
    {
        Ok(k) => Ok(Some(k)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

// ─── Config Store ──────────────────────────────────────────────────

pub struct ConfigStore {
    config_path: PathBuf,
    config: AppConfig,
}

impl ConfigStore {
    /// Create a new ConfigStore backed by config.json in `data_dir`.
    pub fn new(data_dir: &std::path::Path) -> Result<Self, String> {
        crate::paths::ensure_data_dir(data_dir)
            .map_err(|e| format!("Failed to create data dir: {}", e))?;
        let config_path = data_dir.join("config.json");
        migrate_plaintext_api_key(&config_path);
        let mut config = load_config_from_file(&config_path);
        config.llm_api_key = get_llm_api_key().ok().flatten();

        Ok(ConfigStore {
            config_path,
            config,
        })
    }

    /// Create a ConfigStore with an explicit path (for fallback scenarios).
    pub fn new_with_path(config_path: PathBuf) -> Result<Self, String> {
        if let Some(parent) = config_path.parent() {
            crate::paths::ensure_data_dir(parent)
                .map_err(|e| format!("Failed to create config dir: {}", e))?;
        }
        let mut config = load_config_from_file(&config_path);
        config.llm_api_key = get_llm_api_key().ok().flatten();
        Ok(ConfigStore {
            config_path,
            config,
        })
    }

    /// Create an in-memory-only ConfigStore (fallback if filesystem fails).
    /// `persist()` will be a no-op (writes to a path that nothing reads back),
    /// but all get/set operations work for the session.
    pub fn in_memory() -> Self {
        let path = std::env::temp_dir().join("comnd-config-in-memory.json");
        ConfigStore {
            config_path: path,
            config: AppConfig::default(),
        }
    }

    /// Get the current config.
    pub fn get(&self) -> &AppConfig {
        &self.config
    }

    /// Update LLM API settings and persist. The API key is stored in the OS
    /// keychain, not in config.json.
    pub fn save_llm_settings(
        &mut self,
        api_format: String,
        base_url: String,
        model: String,
        api_key: Option<String>,
        context_length: u32,
    ) -> Result<(), String> {
        // The keychain is outside `apply_and_persist`'s rollback, so the current
        // key is captured first and restored if the config write fails.
        let previous_key = get_llm_api_key()?;
        save_llm_api_key(api_key.clone())?;
        let result = self.apply_and_persist(|config| {
            config.llm_api_format = api_format;
            config.llm_base_url = base_url;
            config.llm_model = model;
            config.llm_api_key = api_key;
            config.llm_context_length = context_length;
        });
        if let Err(persist_error) = result {
            if let Err(restore_error) = save_llm_api_key(previous_key) {
                return Err(format!(
                    "{}; failed to restore the previous API key: {}",
                    persist_error, restore_error
                ));
            }
            return Err(persist_error);
        }
        Ok(())
    }

    /// Update the log level and persist.
    pub fn save_log_level(&mut self, level: String) -> Result<(), String> {
        self.apply_and_persist(|config| config.log_level = level)
    }

    /// Update the log file size cap (MB, 0 = off) and persist.
    pub fn save_log_max_size_mb(&mut self, max_mb: u32) -> Result<(), String> {
        self.apply_and_persist(|config| config.log_max_size_mb = max_mb)
    }

    /// Update the custom log file path (None = default) and persist.
    pub fn save_log_file_path(&mut self, path: Option<String>) -> Result<(), String> {
        self.apply_and_persist(|config| config.log_file_path = path)
    }

    /// Update the max concurrent SSH sessions and persist.
    pub fn save_max_sessions(&mut self, max: u32) -> Result<(), String> {
        self.apply_and_persist(|config| config.max_sessions = max)
    }

    /// Update the duplicate-session policy and persist.
    /// Only "ask", "allow" and "focus" are accepted.
    pub fn save_duplicate_session_policy(&mut self, policy: String) -> Result<(), String> {
        let policy = policy.to_ascii_lowercase();
        match policy.as_str() {
            "ask" | "allow" | "focus" => {}
            _ => return Err(format!("Invalid duplicate session policy: {}", policy)),
        }
        self.apply_and_persist(|config| config.duplicate_session_policy = policy)
    }

    /// Replace the user shortcut overrides and persist (docs/specs/11).
    /// An empty map means "restore all defaults".
    pub fn save_shortcuts(
        &mut self,
        overrides: std::collections::HashMap<String, String>,
    ) -> Result<(), String> {
        self.apply_and_persist(|config| config.shortcuts = overrides)
    }

    pub fn save_terminal_events(&mut self, events: TerminalEventConfig) -> Result<(), String> {
        events.validate()?;
        self.apply_and_persist(|config| config.terminal_events = events)
    }

    /// Persist only the panel's window rectangle (docs/plans/066). Field-level
    /// on purpose: the geometry worker, the dock write and the width write run
    /// independently, and replacing the whole panel would let whichever lands
    /// last resurrect the others' previous values.
    pub fn save_panel_geometry(
        &mut self,
        window: Option<PanelWindowGeometry>,
    ) -> Result<(), String> {
        self.apply_and_persist(|config| config.panel.window = window)
    }

    /// Persist only the panel's home (docked or undocked).
    pub fn save_panel_undocked(&mut self, undocked: bool) -> Result<(), String> {
        self.apply_and_persist(|config| config.panel.undocked = undocked)
    }

    /// Persist only the docked panel width.
    pub fn save_panel_docked_width(&mut self, width: u32) -> Result<(), String> {
        self.apply_and_persist(|config| config.panel.docked_width = width)
    }

    /// Update session logging enabled/disabled and persist.
    pub fn save_session_logging(&mut self, enabled: bool) -> Result<(), String> {
        self.apply_and_persist(|config| config.session_logging = enabled)
    }

    /// Update session log timestamps enabled/disabled and persist.
    pub fn save_session_log_timestamps(&mut self, enabled: bool) -> Result<(), String> {
        self.apply_and_persist(|config| config.session_log_timestamps = enabled)
    }

    /// Update custom session log directory and persist. `None` = use default.
    pub fn save_session_log_dir(&mut self, dir: Option<String>) -> Result<(), String> {
        self.apply_and_persist(|config| config.session_log_dir = dir)
    }

    /// Update automatic reconnect on a lost session (issue #329).
    pub fn save_auto_reconnect(&mut self, enabled: bool) -> Result<(), String> {
        self.apply_and_persist(|config| config.auto_reconnect = enabled)
    }

    /// Persist whether Comnd handles `ssh://` links (issue #358).
    pub fn save_ssh_link_handler(&mut self, enabled: bool) -> Result<(), String> {
        self.apply_and_persist(|config| config.ssh_link_handler = enabled)
    }

    /// Persist whether incoming `ssh://` links ask before connecting.
    pub fn save_confirm_ssh_link(&mut self, enabled: bool) -> Result<(), String> {
        self.apply_and_persist(|config| config.confirm_ssh_link = enabled)
    }

    /// Whether Comnd handles `ssh://` links.
    pub fn ssh_link_handler_enabled(&self) -> bool {
        self.config.ssh_link_handler
    }

    // ─── Provider config (chunk 6) ─────────────────────────────────

    /// Non-secret provider config for `id` (None when unset).
    #[cfg(test)]
    pub fn provider_config(&self, id: &str) -> Option<&serde_json::Value> {
        self.config.providers.get(id)
    }

    /// Whether the provider is enabled in config.
    #[cfg(test)]
    pub fn provider_enabled(&self, id: &str) -> bool {
        self.config
            .providers
            .get(id)
            .and_then(|v| v.get("enabled"))
            .and_then(|e| e.as_bool())
            .unwrap_or(false)
    }

    /// Replace a provider's non-secret config and persist.
    pub fn save_provider_config(
        &mut self,
        id: String,
        value: serde_json::Value,
    ) -> Result<(), String> {
        self.apply_and_persist(|config| {
            config.providers.insert(id, value);
        })
    }

    // ─── Host source config (NetBox plan §8.1) ─────────────────────

    /// Non-secret host source config for `id` (None when unset).
    pub fn host_source_config(&self, id: &str) -> Option<&serde_json::Value> {
        self.config.host_sources.get(id)
    }

    /// Whether the host source is enabled in config.
    pub fn host_source_enabled(&self, id: &str) -> bool {
        self.config
            .host_sources
            .get(id)
            .and_then(|v| v.get("enabled"))
            .and_then(|e| e.as_bool())
            .unwrap_or(false)
    }

    /// Replace a host source's non-secret config and persist.
    pub fn save_host_source_config(
        &mut self,
        id: &str,
        value: serde_json::Value,
    ) -> Result<(), String> {
        self.apply_and_persist(|config| {
            config.host_sources.insert(id.to_string(), value);
        })
    }

    /// Remove a provider's config (and its keyring secret) and persist.
    #[cfg(test)]
    pub fn clear_provider(&mut self, id: &str) -> Result<(), String> {
        save_provider_secret(id, None)?;
        self.apply_and_persist(|config| {
            config.providers.remove(id);
        })
    }

    /// Get the writable KB path (in app data directory).
    pub fn user_kb_path(&self) -> PathBuf {
        self.config_path
            .parent()
            .unwrap_or_else(|| std::path::Path::new("."))
            .join("knowledge-base")
    }

    /// Apply a config change and persist it. If the write fails, restore the
    /// previous config so `get_app_config` never reports a value that was not
    /// saved to disk.
    fn apply_and_persist<F>(&mut self, change: F) -> Result<(), String>
    where
        F: FnOnce(&mut AppConfig),
    {
        let previous = self.config.clone();
        change(&mut self.config);
        if let Err(e) = self.persist() {
            self.config = previous;
            return Err(e);
        }
        Ok(())
    }

    fn persist(&self) -> Result<(), String> {
        let json = serde_json::to_string_pretty(&self.config)
            .map_err(|e| format!("Failed to serialize config: {}", e))?;
        crate::paths::secure_write(&self.config_path, json.as_bytes())
            .map_err(|e| format!("Failed to write config file: {}", e))?;
        log::info!("Config saved to {}", self.config_path.display());
        Ok(())
    }
}

/// One-time migration: move `ollama_api_key` out of config.json into the OS
/// keychain. The file is left untouched — the next `persist()` drops the
/// field naturally because `AppConfig` no longer has it.
fn migrate_plaintext_api_key(config_path: &std::path::Path) {
    let raw = match std::fs::read_to_string(config_path) {
        Ok(raw) => raw,
        Err(_) => return,
    };
    let v = match serde_json::from_str::<serde_json::Value>(&raw) {
        Ok(v) => v,
        Err(_) => return,
    };
    let Some(key) = v.get("ollama_api_key").and_then(|k| k.as_str()) else {
        return;
    };
    if key.is_empty() {
        return;
    }
    // Only migrate if the keychain has no key — don't clobber a newer key
    // set via the settings UI on another machine.
    if get_llm_api_key().ok().flatten().is_none() {
        match save_llm_api_key(Some(key.to_string())) {
            Ok(()) => log::info!("Migrated ollama_api_key from config.json to keychain"),
            Err(e) => log::warn!(
                "Failed to migrate ollama_api_key to keychain: {} (re-enter in Settings)",
                e
            ),
        }
    }
}

/// Load config from JSON file, returning default on any error.
fn load_config_from_file(path: &Path) -> AppConfig {
    crate::paths::load_json_or_preserve::<AppConfig>(path)
}

// ─── Tauri Commands (config + logging, plan: lib.rs domain split) ───

/// Reads the config under its lock, then probes the keychain for the LLM key
/// (the key is never in config.json).
/// Serialize the config with the keychain-held LLM key injected. The keychain
/// probe is best-effort: a locked or unavailable keyring must not fail the whole
/// read, because callers also read non-secret settings (auto-reconnect, session
/// logging) from this payload and would otherwise fall back to their defaults.
fn config_with_llm_key(
    config: &AppConfig,
    probe: impl FnOnce() -> Result<Option<String>, String>,
) -> Result<serde_json::Value, String> {
    let mut v =
        serde_json::to_value(config).map_err(|e| format!("Failed to serialize config: {}", e))?;
    // API key lives in the OS keychain, not in config.json.
    let api_key = match probe() {
        Ok(key) => key,
        Err(error) => {
            log::warn!("LLM API key unavailable from the keychain: {}", error);
            None
        }
    };
    if let Some(obj) = v.as_object_mut() {
        obj.insert("llm_api_key".to_string(), serde_json::Value::from(api_key));
    }
    Ok(v)
}

fn get_app_config_impl(state: &AppState) -> Result<serde_json::Value, String> {
    let config = state.config.lock().map_err(|e| e.to_string())?;
    config_with_llm_key(config.get(), get_llm_api_key)
}

#[tauri::command]
pub async fn get_app_config(
    state: tauri::State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    get_app_config_impl(&state)
}

#[tauri::command]
pub async fn save_llm_settings(
    api_format: String,
    base_url: String,
    model: String,
    api_key: Option<String>,
    context_length: u32,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    let mut config = state.config.lock().map_err(|e| e.to_string())?;
    config.save_llm_settings(api_format, base_url, model, api_key, context_length)
}

#[tauri::command]
pub async fn get_log_level(state: tauri::State<'_, AppState>) -> Result<String, String> {
    let config = state.config.lock().map_err(|e| e.to_string())?;
    Ok(config.get().log_level.clone())
}

/// Validation half of `set_log_level`: the level is checked before anything is
/// written, and the normalised level is returned for the command to apply.
/// The logger reload and the frontend emit stay in the command.
fn set_log_level_impl(state: &AppState, level: &str) -> Result<String, String> {
    let level = level.to_ascii_lowercase();
    match level.as_str() {
        "debug" | "info" | "warn" | "error" => {}
        _ => return Err(format!("Invalid log level: {}", level)),
    }

    let mut config = state.config.lock().map_err(|e| e.to_string())?;
    config.save_log_level(level.clone())?;
    Ok(level)
}

#[tauri::command]
pub async fn set_log_level(
    level: String,
    app_handle: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    let level = set_log_level_impl(&state, &level)?;

    // simplelog reads the level filter per-record, so both raising and
    // lowering take effect live via log::set_max_level.
    log::set_max_level(parse_log_level_filter(&level));
    log::info!("Log level set to {}", level);

    let _ = app_handle.emit("log-level-changed", &level);
    Ok(())
}

#[tauri::command]
pub async fn set_log_max_size(
    max_mb: u32,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    let mut config = state.config.lock().map_err(|e| e.to_string())?;
    config.save_log_max_size_mb(max_mb)?;
    log::info!(
        "Log file size cap set to {}MB (takes effect on next app start)",
        max_mb
    );
    Ok(())
}

#[tauri::command]
pub async fn set_max_sessions(max: u32, state: tauri::State<'_, AppState>) -> Result<(), String> {
    let mut config = state.config.lock().map_err(|e| e.to_string())?;
    config.save_max_sessions(max)?;
    log::info!(
        "Max sessions set to {}",
        if max == 0 {
            "unlimited".into()
        } else {
            max.to_string()
        }
    );
    Ok(())
}

#[tauri::command]
pub async fn set_duplicate_session_policy(
    policy: String,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    let mut config = state.config.lock().map_err(|e| e.to_string())?;
    config.save_duplicate_session_policy(policy.clone())?;
    log::info!("Duplicate session policy set to {}", policy);
    Ok(())
}

#[tauri::command]
pub async fn set_shortcuts(
    overrides: std::collections::HashMap<String, String>,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    let count = overrides.len();
    let mut config = state.config.lock().map_err(|e| e.to_string())?;
    config.save_shortcuts(overrides)?;
    log::info!("Saved {} keyboard shortcut override(s)", count);
    Ok(())
}

#[tauri::command]
pub async fn get_session_log_dir() -> Result<String, String> {
    let dir = crate::paths::app_data_dir()?.join("session-logs");
    Ok(dir.to_string_lossy().to_string())
}

#[tauri::command]
pub async fn set_terminal_events(
    events: TerminalEventConfig,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    let mut config = state.config.lock().map_err(|e| e.to_string())?;
    config.save_terminal_events(events)
}

#[tauri::command]
pub async fn set_session_logging(
    enabled: bool,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    let mut config = state.config.lock().map_err(|e| e.to_string())?;
    config.save_session_logging(enabled)?;
    Ok(())
}

#[tauri::command]
pub async fn set_session_log_timestamps(
    enabled: bool,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    let mut config = state.config.lock().map_err(|e| e.to_string())?;
    config.save_session_log_timestamps(enabled)?;
    Ok(())
}

#[tauri::command]
pub async fn set_session_log_dir(
    dir: Option<String>,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    let mut config = state.config.lock().map_err(|e| e.to_string())?;
    config.save_session_log_dir(dir)?;
    Ok(())
}

#[tauri::command]
pub async fn set_auto_reconnect(
    enabled: bool,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    let mut config = state.config.lock().map_err(|e| e.to_string())?;
    config.save_auto_reconnect(enabled)?;
    Ok(())
}

/// Toggle `ssh://` handler registration. On Windows/Linux the OS handler is
/// registered or unregistered first so a failure leaves the setting unchanged;
/// on Windows this writes a per-user ProgID and Capabilities entry, and on
/// Linux it uses the deep-link plugin. macOS declares the scheme in the bundle
/// and this only persists the gate.
#[tauri::command]
pub async fn set_ssh_link_handler(
    enabled: bool,
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    // Hold the config lock across the OS registration and the save so two
    // concurrent toggles cannot interleave and leave the OS or the saved
    // setting describing the other request. No await runs while it is held.
    let mut config = state.config.lock().map_err(|e| e.to_string())?;
    let previous = config.ssh_link_handler_enabled();
    crate::ssh_link::apply_handler_registration(&app, enabled)?;
    if let Err(error) = config.save_ssh_link_handler(enabled) {
        if let Err(rollback) = crate::ssh_link::apply_handler_registration(&app, previous) {
            log::warn!(
                "Failed to roll back ssh:// link handler registration after a config save failure: {rollback}"
            );
        }
        return Err(error);
    }
    drop(config);
    log::info!("ssh:// link handler enabled: {}", enabled);
    Ok(())
}

#[tauri::command]
pub async fn set_confirm_ssh_link(
    enabled: bool,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    let mut config = state.config.lock().map_err(|e| e.to_string())?;
    config.save_confirm_ssh_link(enabled)?;
    Ok(())
}

#[tauri::command]
pub async fn get_log_status(state: tauri::State<'_, AppState>) -> Result<Option<String>, String> {
    let status = state.log_status.lock().map_err(|e| e.to_string())?;
    Ok(status.clone())
}

#[tauri::command]
pub async fn set_log_file_path(
    path: Option<String>,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    let mut config = state.config.lock().map_err(|e| e.to_string())?;
    config.save_log_file_path(path.clone())?;
    log::info!(
        "Log file path set to {} (takes effect on next app start)",
        path.as_deref().unwrap_or("<default>")
    );
    Ok(())
}

#[tauri::command]
pub async fn log_frontend(
    level: String,
    tag: String,
    msg: String,
    args: Option<String>,
) -> Result<(), String> {
    let line = match args.as_deref() {
        Some(a) if !a.is_empty() => format!("{} {}", msg, a),
        _ => msg.clone(),
    };
    match level.as_str() {
        "debug" => log::debug!("[fe:{}] {}", tag, line),
        "info" => log::info!("[fe:{}] {}", tag, line),
        "warn" => log::warn!("[fe:{}] {}", tag, line),
        "error" => log::error!("[fe:{}] {}", tag, line),
        _ => return Err("invalid level".into()),
    }
    Ok(())
}

// ─── Tests ──────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    use crate::fixtures::TempDir;

    #[test]
    fn terminal_events_round_trip_and_reject_invalid_updates() {
        let legacy: AppConfig = serde_json::from_str("{}").unwrap();
        assert!(!legacy.terminal_events.enabled);
        let dir = TempDir::new("terminal-events");
        let path = dir.join("config.json");
        let mut store = ConfigStore::new_with_path(path.clone()).unwrap();
        let mut events = TerminalEventConfig {
            enabled: true,
            ..Default::default()
        };
        events.rules[1].case_sensitive = true;
        store.save_terminal_events(events.clone()).unwrap();
        assert_eq!(
            ConfigStore::new_with_path(path)
                .unwrap()
                .get()
                .terminal_events,
            events
        );
        let mut invalid = events.clone();
        invalid.rules[1].platforms.clear();
        assert!(store.save_terminal_events(invalid).is_err());
        assert_eq!(store.get().terminal_events, events);
        let mut invalid = events.clone();
        invalid.rules[1].color = "not-a-color".into();
        assert!(store.save_terminal_events(invalid).is_err());
        let mut invalid = events.clone();
        invalid.rules[1].kind = "command".into();
        assert!(store.save_terminal_events(invalid).is_err());
        assert_eq!(store.get().terminal_events, events);
    }

    #[test]
    fn test_default_config() {
        let config = AppConfig::default();
        assert_eq!(config.llm_api_format, "openai");
        assert_eq!(config.llm_base_url, "http://localhost:11434");
        assert_eq!(config.llm_model, "");
        assert_eq!(config.llm_context_length, 64000);
        assert_eq!(config.log_level, "info");
        assert_eq!(config.log_max_size_mb, 10);
        assert!(config.log_file_path.is_none());
        assert!(!config.session_logging);
        assert!(config.auto_reconnect);
        assert!(!config.ssh_link_handler);
        assert!(config.confirm_ssh_link);
        assert_eq!(config.duplicate_session_policy, "ask");
    }

    #[test]
    fn test_auto_reconnect_defaults_on_and_round_trips() {
        // A config file written before issue #329 has no field and must load
        // with auto-reconnect on, without rewriting the file.
        let legacy: AppConfig = serde_json::from_str(r#"{"log_level":"info"}"#).unwrap();
        assert!(legacy.auto_reconnect);

        let dir = TempDir::new("auto-reconnect");
        let path = dir.join("config.json");
        let mut store = ConfigStore::new_with_path(path.clone()).unwrap();
        store.save_auto_reconnect(false).unwrap();
        assert!(!store.get().auto_reconnect);
        assert!(
            !ConfigStore::new_with_path(path)
                .unwrap()
                .get()
                .auto_reconnect
        );
    }

    #[test]
    fn test_ssh_link_config_defaults_and_round_trips() {
        // A config written before issue #358 has neither field: handler off,
        // confirmation on. An update must never silently opt the user in.
        let legacy: AppConfig = serde_json::from_str(r#"{"log_level":"info"}"#).unwrap();
        assert!(!legacy.ssh_link_handler);
        assert!(legacy.confirm_ssh_link);

        let dir = TempDir::new("ssh-link-config");
        let path = dir.join("config.json");
        let mut store = ConfigStore::new_with_path(path.clone()).unwrap();
        store.save_ssh_link_handler(true).unwrap();
        store.save_confirm_ssh_link(false).unwrap();
        assert!(store.ssh_link_handler_enabled());

        let reloaded = ConfigStore::new_with_path(path.clone())
            .unwrap()
            .get()
            .clone();
        assert!(reloaded.ssh_link_handler);
        assert!(!reloaded.confirm_ssh_link);

        // Turning the handler off persists so an update does not re-register it.
        store.save_ssh_link_handler(false).unwrap();
        assert!(
            !ConfigStore::new_with_path(path)
                .unwrap()
                .get()
                .ssh_link_handler
        );
    }

    #[test]
    fn test_legacy_config_defaults_duplicate_session_policy() {
        // A config.json written before issue #67 has no policy field and must
        // still load, defaulting to the prompt.
        let legacy = r#"{"log_level":"info","max_sessions":30}"#;
        let parsed: AppConfig = serde_json::from_str(legacy).unwrap();
        assert_eq!(parsed.duplicate_session_policy, "ask");
    }

    #[test]
    fn test_save_duplicate_session_policy_validates_and_persists() {
        let dir = TempDir::new("config");
        let config_path = dir.join("config.json");
        let mut store = ConfigStore::new_with_path(config_path.clone()).unwrap();

        store
            .save_duplicate_session_policy("allow".to_string())
            .unwrap();
        let fresh = ConfigStore::new_with_path(config_path.clone()).unwrap();
        assert_eq!(fresh.get().duplicate_session_policy, "allow");

        store
            .save_duplicate_session_policy("focus".to_string())
            .unwrap();
        let fresh = ConfigStore::new_with_path(config_path.clone()).unwrap();
        assert_eq!(fresh.get().duplicate_session_policy, "focus");

        // Unknown values are rejected and leave the stored policy alone.
        assert!(store
            .save_duplicate_session_policy("bogus".to_string())
            .is_err());
        let fresh = ConfigStore::new_with_path(config_path).unwrap();
        assert_eq!(fresh.get().duplicate_session_policy, "focus");
    }

    #[test]
    fn test_failed_persist_rolls_back_in_memory_config() {
        let dir = TempDir::new("config");
        let config_path = dir.join("config.json");
        let mut store = ConfigStore::new_with_path(config_path.clone()).unwrap();
        store.save_log_level("info".to_string()).unwrap();
        let before = store.get().clone();

        // secure_write writes `<name>.tmp` before renaming it over the target.
        // A directory at that path makes the write fail on every platform.
        std::fs::create_dir(config_path.with_extension("tmp")).unwrap();

        assert!(store.save_log_level("debug".to_string()).is_err());
        assert_eq!(store.get().log_level, before.log_level);
        assert!(store.save_session_logging(!before.session_logging).is_err());
        assert_eq!(store.get().session_logging, before.session_logging);
        assert!(store.save_max_sessions(before.max_sessions + 1).is_err());
        assert_eq!(store.get().max_sessions, before.max_sessions);

        // get_app_config serves this in-memory config, so a rejected save must
        // not leave the new value visible there.
        assert_eq!(store.get().log_level, "info");
    }

    #[test]
    fn test_config_serialization_roundtrip() {
        let config = AppConfig::default();
        let json = serde_json::to_string(&config).unwrap();
        let parsed: AppConfig = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed.llm_base_url, config.llm_base_url);
        assert_eq!(parsed.llm_model, config.llm_model);
        assert_eq!(parsed.log_level, config.log_level);
        assert!(parsed.log_file_path.is_none());

        let custom = AppConfig {
            log_file_path: Some("/var/log/comnd/comnd.log".to_string()),
            ..Default::default()
        };
        let json = serde_json::to_string(&custom).unwrap();
        let parsed: AppConfig = serde_json::from_str(&json).unwrap();
        assert_eq!(
            parsed.log_file_path.as_deref(),
            Some("/var/log/comnd/comnd.log")
        );
    }

    #[test]
    fn test_log_file_path_persist_and_read() {
        let dir = TempDir::new("config");
        let config_path = dir.join("config.json");
        let mut store = ConfigStore::new_with_path(config_path.clone()).unwrap();
        store
            .save_log_file_path(Some("/var/log/comnd/comnd.log".to_string()))
            .unwrap();

        let fresh = ConfigStore::new_with_path(config_path.clone()).unwrap();
        assert_eq!(
            fresh.get().log_file_path.as_deref(),
            Some("/var/log/comnd/comnd.log")
        );

        // Reset to default
        store.save_log_file_path(None).unwrap();
        let fresh = ConfigStore::new_with_path(config_path).unwrap();
        assert!(fresh.get().log_file_path.is_none());
    }

    #[test]
    fn test_parse_log_level_filter() {
        assert_eq!(parse_log_level_filter("debug"), log::LevelFilter::Debug);
        assert_eq!(parse_log_level_filter("INFO"), log::LevelFilter::Info);
        assert_eq!(parse_log_level_filter("warn"), log::LevelFilter::Warn);
        assert_eq!(parse_log_level_filter("error"), log::LevelFilter::Error);
        assert_eq!(parse_log_level_filter("bogus"), log::LevelFilter::Info);
    }

    #[test]
    fn test_save_and_get_llm_api_key() {
        // Best-effort: skip when the OS keychain is unavailable (e.g. CI).
        if !crate::credentials::keychain_available_or_skip("config::test_save_and_get_llm_api_key")
        {
            return;
        }
        let test_key = "test-llm-key-123";
        // Note: Windows Credential Manager has a session-scoping quirk where
        // a credential written by one Entry instance may not be visible from
        // a subsequent Entry instance in the same process. We verify the
        // roundtrip within a single Entry, then clean up.
        let id = format!("comnd_test_llm_{}", uuid::Uuid::new_v4());
        let entry = keyring::Entry::new("comnd", &id).unwrap();
        entry.set_password(test_key).unwrap();
        assert_eq!(entry.get_password().unwrap(), test_key);
        entry.delete_credential().unwrap();
        // After delete, get should return NoEntry
        let e2 = keyring::Entry::new("comnd", &id).unwrap();
        assert!(matches!(e2.get_password(), Err(keyring::Error::NoEntry)));
    }

    #[test]
    fn test_migrate_plaintext_key() {
        let dir = TempDir::new("config");
        let config_path = dir.join("config.json");
        std::fs::write(
            &config_path,
            r#"{"ollama_base_url":"http://localhost:11434","ollama_model":"gemma4:26b","ollama_api_key":"migrate-me","ollama_context_length":64000,"log_level":"debug","log_max_size_mb":10}"#,
        )
        .unwrap();

        // Migration reads the plaintext key and attempts keychain write.
        // The keychain write may silently no-op on some platforms (Windows
        // Credential Manager session scoping), so we verify the file-level
        // behavior: the file is untouched by migration, and the next
        // persist() drops the field because AppConfig no longer serializes it.
        migrate_plaintext_api_key(&config_path);

        // File untouched by migration
        let raw = std::fs::read_to_string(&config_path).unwrap();
        assert!(raw.contains("migrate-me"));

        // Persisting rewrites the file without the api_key field
        let mut store = ConfigStore::new_with_path(config_path.clone()).unwrap();
        store.save_log_level("debug".to_string()).unwrap();
        let raw = std::fs::read_to_string(&config_path).unwrap();
        assert!(!raw.contains("ollama_api_key"));
        assert!(!raw.contains("migrate-me"));
        assert!(raw.contains("\"log_level\": \"debug\""));
    }

    #[test]
    fn test_corrupt_config_is_preserved_and_startup_uses_defaults() {
        let dir = TempDir::new("config");
        let config_path = dir.join("config.json");
        // Truncated JSON carrying a plaintext key: the migration cannot parse
        // it, so it must bail out before reaching the keychain, and startup
        // must still come up on defaults without destroying the user's file.
        let corrupt = r#"{"ollama_api_key":"migrate-me","log_level":"#;
        std::fs::write(&config_path, corrupt).unwrap();

        let store = ConfigStore::new(&dir).unwrap();

        assert_eq!(store.config.log_level, "info");
        assert_eq!(store.config.llm_base_url, "http://localhost:11434");
        assert!(
            !config_path.exists(),
            "corrupt config should be moved aside"
        );

        let preserved: Vec<_> = std::fs::read_dir(dir.path())
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.path())
            .filter(|p| {
                p.file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with("config.json.corrupt-"))
            })
            .collect();
        assert_eq!(preserved.len(), 1, "expected one preserved copy");
        assert_eq!(std::fs::read_to_string(&preserved[0]).unwrap(), corrupt);
    }

    #[test]
    fn test_plaintext_migration_leaves_keyless_config_untouched() {
        let dir = TempDir::new("config");
        let config_path = dir.join("config.json");
        // An empty plaintext key must not be migrated to the keychain, and
        // migration never rewrites the file, so the bytes survive startup.
        let raw = r#"{"ollama_api_key":"","log_level":"debug"}"#;
        std::fs::write(&config_path, raw).unwrap();

        let store = ConfigStore::new(&dir).unwrap();

        assert_eq!(store.config.log_level, "debug");
        assert_eq!(std::fs::read_to_string(&config_path).unwrap(), raw);
    }

    #[test]
    fn test_fresh_profile_starts_on_defaults_without_writing_config() {
        let dir = TempDir::new("config");

        // No config.json yet: startup must come up on defaults and must not
        // create the file just by reading, so nothing is written before the
        // user changes a setting.
        let store = ConfigStore::new(&dir).unwrap();

        assert_eq!(store.config.log_level, "info");
        assert_eq!(store.config.max_sessions, 30);
        assert!(
            !dir.join("config.json").exists(),
            "startup should not create config.json"
        );
    }

    #[test]
    fn test_config_without_plaintext_key_is_left_untouched() {
        let dir = TempDir::new("config");
        let config_path = dir.join("config.json");
        // Already-migrated config: no ollama_api_key field, so there is nothing
        // to move and the file must be preserved byte for byte.
        let raw = r#"{"log_level":"warn","llm_model":"qwen3"}"#;
        std::fs::write(&config_path, raw).unwrap();

        let store = ConfigStore::new(&dir).unwrap();

        assert_eq!(store.config.log_level, "warn");
        assert_eq!(store.config.llm_model, "qwen3");
        assert_eq!(std::fs::read_to_string(&config_path).unwrap(), raw);
    }

    #[test]
    fn test_provider_config_roundtrip() {
        let dir = TempDir::new("config");
        let config_path = dir.join("config.json");
        let mut store = ConfigStore::new_with_path(config_path.clone()).unwrap();

        store
            .save_provider_config(
                "proton".into(),
                serde_json::json!({"enabled": true, "org": "acme"}),
            )
            .unwrap();
        assert!(store.provider_enabled("proton"));
        assert_eq!(
            store.provider_config("proton").unwrap().get("org"),
            Some(&serde_json::json!("acme"))
        );

        // Reload from disk: providers map survives, unknown provider disabled.
        let fresh = ConfigStore::new_with_path(config_path.clone()).unwrap();
        assert!(fresh.provider_enabled("proton"));
        assert!(!fresh.provider_enabled("bitwarden"));
        assert!(fresh.provider_config("bitwarden").is_none());

        // clear_provider removes the config entry.
        store.clear_provider("proton").unwrap();
        let fresh = ConfigStore::new_with_path(config_path).unwrap();
        assert!(!fresh.provider_enabled("proton"));
        assert!(fresh.provider_config("proton").is_none());
    }

    #[test]
    fn test_legacy_config_without_providers_key() {
        // Configs written before chunk 6 have no `providers` field — must load.
        let v: AppConfig = serde_json::from_str(
            r#"{"ollama_base_url":"http://localhost:11434","ollama_model":"gemma4:26b","log_level":"info","log_max_size_mb":10}"#,
        )
        .unwrap();
        assert!(v.providers.is_empty());
        // Legacy configs without this field no longer enable raw output logs.
        assert!(!v.session_logging);
        // Explicit opt-in in an existing config is preserved.
        let enabled: AppConfig = serde_json::from_str(r#"{"session_logging":true}"#).unwrap();
        assert!(enabled.session_logging);
        // Pre-rename ollama_* fields alias onto the llm_* fields.
        assert_eq!(v.llm_base_url, "http://localhost:11434");
        assert_eq!(v.llm_model, "gemma4:26b");
        assert_eq!(v.llm_api_format, "openai");
    }

    #[test]
    fn test_shortcuts_override_roundtrip() {
        let dir = TempDir::new("config");
        let config_path = dir.join("config.json");
        let mut store = ConfigStore::new_with_path(config_path.clone()).unwrap();

        let mut overrides = std::collections::HashMap::new();
        overrides.insert("toggle-kb".to_string(), "Mod+Shift+T".to_string());
        store.save_shortcuts(overrides).unwrap();

        // Reload from disk: the shortcuts map survives.
        let fresh = ConfigStore::new_with_path(config_path.clone()).unwrap();
        assert_eq!(
            fresh.get().shortcuts.get("toggle-kb").map(String::as_str),
            Some("Mod+Shift+T")
        );

        // Restore-all-defaults: an empty map replaces the overrides.
        store
            .save_shortcuts(std::collections::HashMap::new())
            .unwrap();
        let fresh = ConfigStore::new_with_path(config_path).unwrap();
        assert!(fresh.get().shortcuts.is_empty());
    }

    #[test]
    fn test_legacy_config_without_shortcuts_key() {
        // Configs written before the shortcut registry have no `shortcuts`
        // field — must load with an empty map.
        let v: AppConfig = serde_json::from_str(
            r#"{"ollama_base_url":"http://localhost:11434","log_level":"info","log_max_size_mb":10}"#,
        )
        .unwrap();
        assert!(v.shortcuts.is_empty());
    }

    #[test]
    fn config_payload_survives_a_keychain_failure() {
        // Issue #329 review: an unavailable keyring must not hide the rest of
        // the config, or a saved `auto_reconnect: false` never reaches the UI.
        let config = AppConfig {
            auto_reconnect: false,
            ..AppConfig::default()
        };
        let v = config_with_llm_key(&config, || Err("keyring locked".to_string())).unwrap();
        assert_eq!(v["auto_reconnect"], serde_json::json!(false));
        assert!(v["llm_api_key"].is_null());
        assert_eq!(v["log_level"], serde_json::json!("info"));
    }

    // ─── Handler wiring (issue #185) ────────────────────────────────

    #[test]
    fn get_app_config_impl_serves_the_config_before_the_keychain_probe() {
        if !crate::credentials::keychain_available_or_skip(
            "config::get_app_config_impl_serves_the_config_before_the_keychain_probe",
        ) {
            return;
        }
        use crate::state::AppState;

        let dir = TempDir::new("config-get-app-config");
        let state = AppState::for_test(&dir);
        state
            .config
            .lock()
            .unwrap()
            .save_log_level("debug".to_string())
            .unwrap();

        let v = get_app_config_impl(&state).unwrap();

        assert_eq!(v["log_level"], serde_json::json!("debug"));
        // The key is served from the keychain, never from config.json.
        assert!(v.get("llm_api_key").is_some());
    }

    #[test]
    fn set_log_level_impl_rejects_an_unknown_level_before_writing() {
        use crate::state::AppState;

        let dir = TempDir::new("config-log-level-invalid");
        let state = AppState::for_test(&dir);

        let err = set_log_level_impl(&state, "verbose").unwrap_err();

        assert!(err.contains("Invalid log level"), "{err}");
        assert_eq!(state.config.lock().unwrap().get().log_level, "info");
        assert!(
            !dir.join("config.json").exists(),
            "a rejected level must not be persisted"
        );
    }

    #[test]
    fn set_log_level_impl_normalizes_and_persists_before_the_command_reloads_the_logger() {
        use crate::state::AppState;

        let dir = TempDir::new("config-log-level-valid");
        let state = AppState::for_test(&dir);

        let normalised = set_log_level_impl(&state, "DEBUG").unwrap();

        assert_eq!(normalised, "debug");
        assert_eq!(state.config.lock().unwrap().get().log_level, "debug");
        let fresh = ConfigStore::new_with_path(dir.join("config.json")).unwrap();
        assert_eq!(fresh.get().log_level, "debug");
    }

    #[test]
    fn test_save_and_get_provider_secret() {
        // Best-effort: skip when the OS keychain is unavailable (e.g. CI).
        if !crate::credentials::keychain_available_or_skip(
            "config::test_save_and_get_provider_secret",
        ) {
            return;
        }
        let id = format!("test_{}", uuid::Uuid::new_v4());
        // Windows Credential Manager has a session-scoping quirk where a
        // credential written by one Entry instance may not be visible from a
        // subsequent Entry instance in the same process. Verify the roundtrip
        // within a single Entry, then clean up (same approach as the ollama
        // key test above).
        let entry = keyring::Entry::new("comnd", &format!("comnd_provider_{}", id)).unwrap();
        entry.set_password("pat-123").unwrap();
        assert_eq!(entry.get_password().unwrap(), "pat-123");
        entry.delete_credential().unwrap();

        // Wrapper: deleting a missing entry is not an error.
        save_provider_secret(&id, None).unwrap();
    }
}
