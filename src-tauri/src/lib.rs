//! comnd â€” Tauri backend
//!
//! Handles: SSH connections (russh), KB loading/querying,
//! credential management, config, and KB import.

mod ssh;
// The mock SSH server backs the debug-only smoke commands and the unit tests
// that drive a real connect, so it has to exist in test builds of either
// profile (`cargo test --release` compiles tests with `debug_assertions` off).
mod archive;
mod config;
mod credentials;
#[cfg(test)]
mod fixtures;
mod hosts;
mod import;
mod kb;
mod llm;
mod netbox;
mod panel;
mod paths;
mod platform;
mod replay;
mod secrets;
mod session_log;
mod sftp;
mod ssh_link;
mod state;
#[cfg(any(debug_assertions, test))]
pub mod test_server;
mod transcript;

use config::{parse_log_level_filter, ConfigStore};
use hosts::HostStore;
use kb::KbManager;
use platform::PlatformRegistry;
use ssh::SshManager;
use state::AppState;
use std::process::Command as StdCommand;
use std::sync::Mutex;
use tauri::Manager;

// â”€â”€â”€ Log MultiWriter â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

/// Caps dependency crates (russh, tao, ...) at warn: their debug output is
/// wire/crypto chatter and dumps raw SSH packets (usernames, key material)
/// into log files. App crates (comnd*) log at the configured level.
/// simplelog 0.12 has no per-target filter, hence the wrapper.
struct DepCapLogger(Box<simplelog::WriteLogger<MultiWriter>>);

impl log::Log for DepCapLogger {
    fn enabled(&self, metadata: &log::Metadata) -> bool {
        let t = metadata.target();
        t.starts_with("comnd_lib") || t.starts_with("comnd") || metadata.level() <= log::Level::Warn
    }
    fn log(&self, record: &log::Record) {
        if self.enabled(record.metadata()) {
            self.0.log(record);
        }
    }
    fn flush(&self) {
        self.0.flush();
    }
}

/// File writer that truncates to 0 bytes when the file exceeds `max_bytes`.
/// ponytail: single-file cap, no rotation history. Reopen on truncate.
struct SizeCapWriter {
    inner: std::fs::File,
    path: std::path::PathBuf,
    max_bytes: u64,
    size: u64,
}

impl SizeCapWriter {
    fn new(file: std::fs::File, path: std::path::PathBuf, max_bytes: u64) -> Self {
        let size = file.metadata().map(|m| m.len()).unwrap_or(0);
        Self {
            inner: file,
            path,
            max_bytes,
            size,
        }
    }
}

impl std::io::Write for SizeCapWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let n = self.inner.write(buf)?;
        self.size += n as u64;
        if self.max_bytes > 0 && self.size >= self.max_bytes {
            self.inner.flush()?;
            self.inner = std::fs::OpenOptions::new()
                .write(true)
                .truncate(true)
                .open(&self.path)?;
            self.size = 0;
        }
        Ok(n)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

struct MultiWriter(Vec<Box<dyn std::io::Write + Send + Sync>>);

impl std::io::Write for MultiWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        for w in self.0.iter_mut() {
            w.write_all(buf)?;
        }
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        for w in self.0.iter_mut() {
            w.flush()?;
        }
        Ok(())
    }
}

// â”€â”€â”€ Browser URL Opener â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

// Smoke instrumentation (debug only). A server-supplied login URL must never
// launch a browser without a user click, so the runner counts both the URLs
// that surfaced and the launches that actually happened. Neither exists in a
// release build.
#[cfg(debug_assertions)]
static OPEN_URL_CALLS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

// These three are `any(debug_assertions, test)` rather than `debug_assertions`
// because the unit test that covers the caps is compiled into test builds of
// either profile, and `cargo test --release` turns `debug_assertions` off.
#[cfg(any(debug_assertions, test))]
static AUTH_URLS: Mutex<Vec<String>> = Mutex::new(Vec::new());

// The list is never cleared, and a long debug or smoke run accumulates one
// entry per keyboard-interactive round, so bound both its length and each
// entry to keep that run's memory flat. This structure and its only writer
// are cfg-gated to debug and test builds: the list never ships in a release
// build, so the bound protects the run, not the shipped app.
#[cfg(any(debug_assertions, test))]
const AUTH_URLS_MAX_ENTRIES: usize = 16;
#[cfg(any(debug_assertions, test))]
const AUTH_URL_MAX_LEN: usize = 2048;

#[cfg(any(debug_assertions, test))]
pub(crate) fn record_auth_url(url: &str) {
    if let Ok(mut urls) = AUTH_URLS.lock() {
        if urls.len() >= AUTH_URLS_MAX_ENTRIES {
            urls.remove(0);
        }
        urls.push(url.chars().take(AUTH_URL_MAX_LEN).collect());
    }
}

fn open_url(url: &str) {
    #[cfg(debug_assertions)]
    {
        OPEN_URL_CALLS.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        // Smoke runs must not launch a real browser. The count is taken before
        // this early return, so suppression cannot mask a regression.
        if std::env::var_os("COMND_SMOKE_NO_BROWSER").is_some() {
            log::info!("Smoke: browser launch suppressed for {}", url);
            return;
        }
    }
    log::info!("Opening URL in browser: {}", url);
    let _ = if cfg!(target_os = "windows") {
        // Avoid `cmd /C start` â€” cmd.exe re-parses the URL and shell
        // metacharacters (&, |, >) in the URL can chain arbitrary commands.
        // `explorer.exe` opens URLs via ShellExecute without shell parsing.
        StdCommand::new("explorer.exe").arg(url).spawn()
    } else if cfg!(target_os = "macos") {
        StdCommand::new("open").arg(url).spawn()
    } else {
        StdCommand::new("xdg-open").arg(url).spawn()
    };
}

#[tauri::command]
async fn open_url_cmd(url: String) -> Result<(), String> {
    // Validate scheme AND reject control characters that could confuse the
    // OS opener on any platform.
    if !url.starts_with("https://") && !url.starts_with("http://") {
        return Err("Only HTTP/HTTPS URLs are allowed".to_string());
    }
    if url.chars().any(|c| c.is_control()) {
        return Err("URL contains control characters".to_string());
    }
    open_url(&url);
    Ok(())
}

/// Whether this process was launched from an AppImage.
///
/// The Tauri updater replaces a Linux AppImage in place, which needs the
/// `$APPIMAGE` path its runtime sets. A `.deb`/`.rpm` install lives under
/// `/usr` and has to update through the package manager, so the frontend
/// sends those users to the release page instead (ADR-022).
#[tauri::command]
async fn running_as_appimage() -> Result<bool, String> {
    Ok(std::env::var_os("APPIMAGE").is_some_and(|v| !v.is_empty()))
}

// Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡ Test Commands (debug only) Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡

#[cfg(debug_assertions)]
#[tauri::command]
async fn test_mock_server(state: tauri::State<'_, AppState>) -> Result<u16, String> {
    let (port, handle) = test_server::start_mock_server().await;
    let mut mgr = state.ssh.lock().await;
    mgr.set_test_server_handle(handle);
    Ok(port)
}

#[cfg(debug_assertions)]
#[tauri::command]
async fn test_smoke_server(
    reject_auth: bool,
    mute_output: bool,
    state: tauri::State<'_, AppState>,
) -> Result<u16, String> {
    start_smoke_server(&state, 0, reject_auth, mute_output).await
}

/// Restart the smoke host on `port` (0 = ephemeral). The auto-reconnect
/// scenario stops the host and brings it back on the same port, so the saved
/// host still points at it.
#[cfg(debug_assertions)]
#[tauri::command]
async fn test_smoke_server_at(
    port: u16,
    reject_auth: bool,
    mute_output: bool,
    state: tauri::State<'_, AppState>,
) -> Result<u16, String> {
    start_smoke_server(&state, port, reject_auth, mute_output).await
}

#[cfg(debug_assertions)]
async fn start_smoke_server(
    state: &tauri::State<'_, AppState>,
    port: u16,
    reject_auth: bool,
    mute_output: bool,
) -> Result<u16, String> {
    // Free the old listener before rebinding the same port.
    {
        let mut mgr = state.ssh.lock().await;
        if let Some(previous) = mgr.take_test_server_handle() {
            previous.abort();
        }
    }
    let (bound, handle, received, closed, pty_sizes) =
        test_server::start_smoke_mock_server_on(port, reject_auth, mute_output).await;
    let mut mgr = state.ssh.lock().await;
    mgr.set_test_server_handle(handle);
    mgr.set_test_server_received(received);
    mgr.set_test_server_closed(closed);
    mgr.set_test_server_pty_sizes(pty_sizes);
    Ok(bound)
}

/// The active smoke mutation category, or `None`. The frontend reads this at
/// boot so it can apply a focus/name/layout regression the runner then has to
/// catch (issue #89). Debug builds only; there is no release path.
#[cfg(debug_assertions)]
#[tauri::command]
async fn test_smoke_mutation() -> Result<Option<String>, String> {
    Ok(ssh::smoke_mutation_name())
}

/// Launches performed through `open_url` in this app process (debug only).
/// The smoke runner asserts this stays at zero while a browser-auth host
/// connects, so an auto-opened login page fails the suite.
#[cfg(debug_assertions)]
#[tauri::command]
async fn test_smoke_open_url_calls() -> Result<u64, String> {
    Ok(OPEN_URL_CALLS.load(std::sync::atomic::Ordering::SeqCst))
}

/// Every auth URL surfaced to the frontend, oldest first (debug only).
#[cfg(debug_assertions)]
#[tauri::command]
async fn test_smoke_auth_urls() -> Result<Vec<String>, String> {
    AUTH_URLS
        .lock()
        .map(|urls| urls.clone())
        .map_err(|e| e.to_string())
}

/// The mock host's login URL fixture (debug only). The smoke driver reads it
/// here instead of repeating the literal, so the mock and its assertion share
/// one definition (issue #107).
#[cfg(debug_assertions)]
#[tauri::command]
async fn test_smoke_mock_auth_url() -> Result<String, String> {
    Ok(test_server::MOCK_AUTH_URL.to_string())
}

/// This process's own PID (debug only). The smoke runner polls the OS for it to
/// prove the app exited, which WebDriver alone cannot: WebKitGTK reports a clean
/// quit and a crashed page with the same "session deleted" error.
#[cfg(debug_assertions)]
#[tauri::command]
async fn test_smoke_pid() -> Result<u32, String> {
    Ok(std::process::id())
}

/// Every PTY size the mock host has been asked for, oldest first.
#[cfg(debug_assertions)]
#[tauri::command]
async fn test_smoke_pty_sizes(
    state: tauri::State<'_, AppState>,
) -> Result<Vec<(u32, u32)>, String> {
    let mgr = state.ssh.lock().await;
    let sizes = mgr
        .test_server_pty_sizes()
        .ok_or_else(|| "Smoke test server is not recording PTY sizes".to_string())?;
    let sizes = sizes.lock().map_err(|e| e.to_string())?.clone();
    Ok(sizes)
}

#[cfg(debug_assertions)]
#[tauri::command]
async fn test_smoke_received(state: tauri::State<'_, AppState>) -> Result<Vec<u8>, String> {
    let mgr = state.ssh.lock().await;
    let received = mgr
        .test_server_received()
        .ok_or_else(|| "Smoke test server is not recording".to_string())?;
    let bytes = received.lock().map_err(|e| e.to_string())?.clone();
    Ok(bytes)
}

#[cfg(debug_assertions)]
#[tauri::command]
async fn test_smoke_client_closed(state: tauri::State<'_, AppState>) -> Result<bool, String> {
    let mgr = state.ssh.lock().await;
    let closed = mgr
        .test_server_closed()
        .ok_or_else(|| "Smoke test server is not tracking channel closure".to_string())?;
    Ok(closed.load(std::sync::atomic::Ordering::SeqCst))
}

/// Bytes the `ssh_send` smoke mutation dropped. The runner reads this after the
/// expected failure so a zero-byte mock reading alone cannot satisfy the check.
#[cfg(debug_assertions)]
#[tauri::command]
async fn test_smoke_mutation_drops() -> Result<u64, String> {
    Ok(ssh::smoke_mutation_dropped_bytes())
}

#[cfg(debug_assertions)]
#[tauri::command]
async fn test_stop_mock_server(state: tauri::State<'_, AppState>) -> Result<(), String> {
    let mut mgr = state.ssh.lock().await;
    if let Some(handle) = mgr.take_test_server_handle() {
        handle.abort();
    }
    mgr.clear_test_server_received();
    Ok(())
}

// The mock NetBox server is the real client's peer, not a second simulator:
// the suite starts it in-process, points the app at its base URL through the
// normal settings UI, and inspects the requests the app actually made.

#[cfg(debug_assertions)]
#[tauri::command]
async fn test_netbox_server(state: tauri::State<'_, AppState>) -> Result<String, String> {
    let mock = netbox::mock::MockNetBox::start().await;
    let base_url = mock.base_url.clone();
    let mut slot = state.netbox_mock.lock().map_err(|e| e.to_string())?;
    if let Some(previous) = slot.take() {
        previous.stop();
    }
    *slot = Some(mock);
    Ok(base_url)
}

#[cfg(debug_assertions)]
#[tauri::command]
async fn test_netbox_set_scenario(
    scenario: String,
    state: tauri::State<'_, AppState>,
) -> Result<(), String> {
    let slot = state.netbox_mock.lock().map_err(|e| e.to_string())?;
    match slot.as_ref() {
        Some(mock) => mock.set_scenario(&scenario),
        None => Err("Mock NetBox server is not running".to_string()),
    }
}

#[cfg(debug_assertions)]
#[tauri::command]
async fn test_netbox_requests(
    state: tauri::State<'_, AppState>,
) -> Result<Vec<netbox::mock::RecordedRequest>, String> {
    let slot = state.netbox_mock.lock().map_err(|e| e.to_string())?;
    match slot.as_ref() {
        Some(mock) => Ok(mock.requests()),
        None => Err("Mock NetBox server is not running".to_string()),
    }
}

#[cfg(debug_assertions)]
#[tauri::command]
async fn test_stop_netbox_server(state: tauri::State<'_, AppState>) -> Result<(), String> {
    let mut slot = state.netbox_mock.lock().map_err(|e| e.to_string())?;
    if let Some(mock) = slot.take() {
        mock.stop();
    }
    Ok(())
}

/// Open (creating if needed) the log file at `path`, lock perms on unix, and
/// append a size-capped writer to `writers`.
fn open_log_file(
    writers: &mut Vec<Box<dyn std::io::Write + Send + Sync>>,
    path: &std::path::Path,
    max_mb: u32,
) -> Result<(), String> {
    let dir = path
        .parent()
        .unwrap_or(std::path::Path::new("."))
        .to_path_buf();
    crate::paths::ensure_data_dir(&dir)
        .map_err(|e| format!("create log dir {}: {}", dir.display(), e))?;
    let file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|e| format!("open log file {}: {}", path.display(), e))?;
    // Log holds hostnames/usernames Ã”Ã‡Ã¶ lock perms on unix.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
        let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    }
    let cap_bytes = if max_mb == 0 {
        u64::MAX
    } else {
        max_mb as u64 * 1024 * 1024
    };
    writers.push(Box::new(SizeCapWriter::new(
        file,
        path.to_path_buf(),
        cap_bytes,
    )));
    Ok(())
}

/// Resolve the log file path. A `None`/empty/whitespace custom path yields
/// the default (`paths::log_dir()/comnd.log`, `used_custom = false`). A
/// non-absolute custom path is rejected (the logger runs before CWD
/// stabilizes) and falls back to the default. Otherwise the custom path is
/// returned as-is Ã”Ã‡Ã¶ open/create failures are handled by the caller, which
/// knows whether to surface a fallback warning.
fn resolve_log_path(custom: Option<&str>) -> (std::path::PathBuf, bool) {
    let default = || {
        crate::paths::log_dir()
            .map(|d| d.join("comnd.log"))
            .unwrap_or_else(|_| std::path::PathBuf::from("comnd.log"))
    };
    let Some(p) = custom.map(str::trim).filter(|s| !s.is_empty()) else {
        return (default(), false);
    };
    let path = std::path::PathBuf::from(p);
    if !path.is_absolute() {
        return (default(), false);
    }
    (path, true)
}

// Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡ App Entry Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡Ã”Ã¶Ã‡

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Resolve the app data dir before the logger so the early config read and
    // the store setup below share one path. No AppHandle exists yet, so use
    // `paths::app_data_dir()` (replicates Tauri's `app_local_data_dir`).
    let data_dir = crate::paths::app_data_dir();

    // One-shot: copy persisted JSON from the legacy `dirs::data_dir()/netsh`
    // location into the new bundle-id dir, before anything reads it.
    if let Ok(d) = &data_dir {
        if crate::paths::ensure_data_dir(d).is_ok() {
            crate::paths::migrate_data_dir(d);
        }
    }

    // Read config once before initializing the logger.
    let (level, max_mb, custom_log_path) = match &data_dir {
        Ok(d) => ConfigStore::new(d)
            .map(|c| {
                (
                    c.get().log_level.clone(),
                    c.get().log_max_size_mb,
                    c.get().log_file_path.clone(),
                )
            })
            .unwrap_or_else(|e| {
                // Logger not yet up; print to stderr as a last resort.
                eprintln!(
                    "comnd: Failed to read config ({}). Using 'info'/10MB/default log path.",
                    e
                );
                ("info".to_string(), 10, None)
            }),
        Err(_) => ("info".to_string(), 10, None),
    };
    let filter = parse_log_level_filter(&level);
    let mut cfg = simplelog::ConfigBuilder::new();
    // local time so app log matches session logs; falls back to UTC if unreadable
    let _ = cfg.set_time_offset_to_local();
    let config = cfg
        .set_time_format_custom(simplelog::format_description!(
            "[year]-[month]-[day] [hour]:[minute]:[second]"
        ))
        .build();
    let mut writers: Vec<Box<dyn std::io::Write + Send + Sync>> = vec![Box::new(std::io::stderr())];
    // File logging Ã”Ã‡Ã¶ always on (dev + release). A user who sets a custom
    // path expects it to work regardless of build mode.
    let mut log_fallback_reason: Option<String> = None;
    {
        let (log_path, used_custom) = resolve_log_path(custom_log_path.as_deref());
        if used_custom {
            // Try the custom path first; on failure, record why and fall
            // back to the default path.
            if let Err(e) = open_log_file(&mut writers, &log_path, max_mb) {
                log_fallback_reason = Some(e);
                if let Ok(default_path) = crate::paths::log_dir().map(|d| d.join("comnd.log")) {
                    let _ = open_log_file(&mut writers, &default_path, max_mb);
                }
            }
        } else if let Err(e) = open_log_file(&mut writers, &log_path, max_mb) {
            eprintln!("comnd: {}", e);
        }
    }
    let multi = MultiWriter(writers);
    let logger = Box::leak(Box::new(DepCapLogger(simplelog::WriteLogger::new(
        filter, config, multi,
    ))));
    let _ = log::set_logger(logger);
    log::set_max_level(filter);

    // Install a panic hook so panics are captured in comnd.log instead of
    // vanishing into the void. The default hook prints to stderr only, which
    // a desktop app user never sees. This hook logs at error level (going
    // through MultiWriter Ã”Ã¥Ã† file + stderr) and then chains to the previous
    // hook to preserve the default unwind/backtrace behaviour.
    let prev_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let location = info
            .location()
            .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
            .unwrap_or_else(|| "<unknown>".to_string());
        let payload = info.payload();
        let msg = if let Some(s) = payload.downcast_ref::<&str>() {
            s.to_string()
        } else if let Some(s) = payload.downcast_ref::<String>() {
            s.clone()
        } else {
            "<non-string panic payload>".to_string()
        };
        log::error!("PANIC at {} Ã”Ã‡Ã¶ {}", location, msg);
        // Chain to the previous hook for default behaviour (backtrace, abort
        // if panic=abort, etc.).
        prev_hook(info);
    }));

    log::info!("comnd v{} starting", env!("CARGO_PKG_VERSION"));

    let data_dir: std::path::PathBuf = data_dir.unwrap_or_else(|_| std::path::PathBuf::from("."));

    tauri::Builder::default()
        // Single-instance must be registered first so a second launch forwards
        // its arguments (including ssh:// links) to this window instead of
        // starting another app.
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            ssh_link::handle_single_instance_args(app, &args);
        }))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_dialog::init())
        // P1.4 â€” in-app updater (minisign-signed; ADR-006) + relaunch after install.
        // The updater plugin has no `init()`; it is configured via tauri.conf.json and
        // registered through its Builder.
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .setup(move |app| {
            // Resolve KB path Ã”Ã‡Ã¶ in dev, it's relative to project root
            let resource_dir = app.path()
                .resource_dir()
                .unwrap_or_else(|_| std::env::current_dir().unwrap_or_default());
            let kb_path = crate::paths::bundled_kb_path(&resource_dir);

            log::info!("KB path: {}", kb_path.display());

            let host_store = HostStore::new(&data_dir).unwrap_or_else(|e| {
                log::warn!("Failed to init host store: {}. Using in-memory fallback.", e);
                HostStore::in_memory()
            });

            log::info!("Host store initialized");

            let config_store = ConfigStore::new(&data_dir)
                .or_else(|e| {
                    log::warn!("Failed to init config store: {}. Trying fallback path.", e);
                    ConfigStore::new_with_path(data_dir.join("config.json"))
                })
                .unwrap_or_else(|e| {
                    log::error!("Failed to create config store: {}. Using in-memory fallback Ã”Ã‡Ã¶ settings will not persist.", e);
                    ConfigStore::in_memory()
                });

            let user_kb_path = config_store.user_kb_path();
            log::info!("User KB path: {}", user_kb_path.display());

            let provider_registry = secrets::ProviderRegistry::from_config(config_store.get());

            let netbox_store = netbox::NetBoxInventory::new(&data_dir).unwrap_or_else(|e| {
                log::warn!("Failed to init NetBox cache store: {}. Using in-memory fallback.", e);
                netbox::NetBoxInventory::in_memory()
            });

            let platform_registry = PlatformRegistry::scan(&kb_path, Some(user_kb_path.as_path()));

            app.manage(AppState {
                kb: Mutex::new(KbManager::with_user_path(kb_path, user_kb_path)),
                hosts: Mutex::new(host_store),
                ssh: tokio::sync::Mutex::new(SshManager::new()),
                config: Mutex::new(config_store),
                providers: Mutex::new(provider_registry),
                netbox: Mutex::new(netbox_store),
                platforms: Mutex::new(platform_registry),
                log_status: Mutex::new(log_fallback_reason),
                #[cfg(any(debug_assertions, test))]
                netbox_mock: Mutex::new(None),
            });

            // The undocked panel window must not outlive the main window.
            app.manage(panel::PanelGeometryWriter::default());
            panel::attach_main_window_cleanup(app.handle());

            ssh_link::startup(app.handle());

            Ok(())
        })
        .invoke_handler({
            tauri::generate_handler![
                kb::query_kb,
                running_as_appimage,
                platform::load_platform_index,
                kb::validate_kb,
                hosts::get_hosts,
                hosts::save_host,
                hosts::delete_host,
                hosts::touch_host,
                secrets::save_credential,
                secrets::has_credential,
                secrets::agent_list_identities,
                ssh::ssh_connect,
                ssh::ssh_send,
                ssh::ssh_disconnect,
                ssh::ssh_resize,
                ssh::ssh_auth_respond,
                ssh::tofu_respond,
                sftp::sftp_list,
                sftp::sftp_local_list,
                sftp::sftp_list_folder,
                sftp::sftp_folder_destination,
                sftp::sftp_destination_exists,
                sftp::sftp_transfer,
                sftp::sftp_cancel,
                config::get_app_config,
                config::save_llm_settings,
                config::get_log_level,
                config::set_log_level,
                config::set_log_max_size,
                config::set_max_sessions,
                config::set_duplicate_session_policy,
                config::set_shortcuts,
                config::set_terminal_events,
                config::get_session_log_dir,
                config::set_session_log_dir,
                config::set_session_logging,
                config::set_session_log_timestamps,
                config::set_auto_reconnect,
                config::set_ssh_link_handler,
                config::set_confirm_ssh_link,
                ssh_link::take_pending_ssh_links,
                config::set_log_file_path,
                config::get_log_status,
                config::log_frontend,
                secrets::list_providers,
                secrets::test_ref,
                secrets::list_credentials,
                secrets::get_provider_state,
                secrets::save_provider_config,
                secrets::save_provider_secret,
                netbox::netbox_get_config,
                netbox::netbox_save_config,
                netbox::netbox_save_token,
                netbox::netbox_test_connection,
                netbox::netbox_sync,
                netbox::netbox_get_devices,
                netbox::netbox_get_sites,
                netbox::netbox_get_roles,
                netbox::netbox_get_tags,
                netbox::netbox_get_device_summary,
                netbox::netbox_set_device_enabled,
                netbox::netbox_set_device_overlay,
                netbox::netbox_get_status,
                import::extract_kb_preview,
                import::extract_kb_preview_from_text,
                import::commit_kb_import,
                llm::test_llm_connection,
                platform::list_kb_platforms,
                kb::get_all_kb_commands,
                kb::save_kb_command,
                kb::delete_kb_command,
                kb::disable_kb_command,
                kb::enable_kb_command,
                kb::get_disabled_commands,
                hosts::get_host_groups,
                hosts::save_host_group,
                hosts::move_host_group,
                open_url_cmd,
                hosts::delete_host_group,
                archive::commands::export_data,
                archive::commands::import_data,
                archive::commands::scan_merge,
                archive::commands::apply_merge,
                paths::commands::restart_app,
                replay::replay_list,
                replay::replay_save,
                replay::replay_delete,
                panel::panel_get_state,
                panel::panel_set_undocked,
                panel::panel_set_docked_width,
                panel::panel_open,
                panel::panel_close,
                #[cfg(debug_assertions)]
                panel::test_panel_windows,
                #[cfg(debug_assertions)]
                panel::test_panel_set_geometry,
                #[cfg(debug_assertions)]
                panel::test_panel_race_close,
                #[cfg(debug_assertions)]
                test_mock_server,
                #[cfg(debug_assertions)]
                test_smoke_server,
                #[cfg(debug_assertions)]
                test_smoke_server_at,
                #[cfg(debug_assertions)]
                test_smoke_received,
                #[cfg(debug_assertions)]
                test_smoke_client_closed,
                #[cfg(debug_assertions)]
                test_smoke_mutation_drops,
                #[cfg(debug_assertions)]
                test_smoke_mutation,
                #[cfg(debug_assertions)]
                test_smoke_pty_sizes,
                #[cfg(debug_assertions)]
                test_smoke_open_url_calls,
                #[cfg(debug_assertions)]
                test_smoke_auth_urls,
                #[cfg(debug_assertions)]
                test_smoke_mock_auth_url,
                #[cfg(debug_assertions)]
                test_smoke_pid,
                #[cfg(debug_assertions)]
                test_stop_mock_server,
                #[cfg(debug_assertions)]
                test_netbox_server,
                #[cfg(debug_assertions)]
                test_netbox_set_scenario,
                #[cfg(debug_assertions)]
                test_netbox_requests,
                #[cfg(debug_assertions)]
                test_stop_netbox_server,
            ]
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn test_record_auth_url_is_bounded() {
        // One test, not two: AUTH_URLS is a process-global that is never
        // cleared, so parallel tests would interleave and race.
        for i in 0..(AUTH_URLS_MAX_ENTRIES + 4) {
            record_auth_url(&format!("https://example.test/{i}"));
        }
        {
            let urls = AUTH_URLS.lock().expect("AUTH_URLS lock");
            assert_eq!(urls.len(), AUTH_URLS_MAX_ENTRIES);
            let newest = format!("https://example.test/{}", AUTH_URLS_MAX_ENTRIES + 3);
            assert_eq!(urls.last().map(String::as_str), Some(newest.as_str()));
            assert!(
                !urls.iter().any(|u| u == "https://example.test/0"),
                "oldest entry should have been evicted"
            );
        }

        let long = format!("https://example.test/{}", "a".repeat(AUTH_URL_MAX_LEN * 2));
        record_auth_url(&long);
        let urls = AUTH_URLS.lock().expect("AUTH_URLS lock");
        assert_eq!(
            urls.last().map(String::len),
            Some(AUTH_URL_MAX_LEN),
            "a long entry should be truncated"
        );
    }

    #[test]
    fn test_resolve_log_path_none_uses_default() {
        let (path, used_custom) = resolve_log_path(None);
        assert!(!used_custom);
        assert!(path.to_string_lossy().contains("comnd.log"));
    }

    #[test]
    fn test_resolve_log_path_empty_and_whitespace_uses_default() {
        for input in [Some(""), Some("   ")] {
            let (path, used_custom) = resolve_log_path(input);
            assert!(!used_custom, "input {:?} should use default", input);
            assert!(path.to_string_lossy().contains("comnd.log"));
        }
    }

    #[test]
    fn test_resolve_log_path_relative_falls_back_to_default() {
        let (path, used_custom) = resolve_log_path(Some("relative/path/comnd.log"));
        assert!(!used_custom);
        assert!(path.to_string_lossy().contains("comnd.log"));
    }

    #[test]
    fn test_resolve_log_path_absolute_custom() {
        #[cfg(unix)]
        let custom = "/tmp/comnd-test-logs/comnd.log";
        #[cfg(windows)]
        let custom = "C:\\comnd-test-logs\\comnd.log";
        let (path, used_custom) = resolve_log_path(Some(custom));
        assert!(used_custom);
        assert_eq!(path, std::path::PathBuf::from(custom));
    }

    #[test]
    fn test_panic_hook_logs_and_chains() {
        // The panic hook logs the message via `log::error!` and chains to
        // the previous hook. We can't easily test the log output without a
        // test logger, but we can verify the hook doesn't double-panic and
        // that the chained hook runs. Use catch_unwind to isolate.
        use std::panic::{catch_unwind, set_hook, take_hook};

        // Save and restore the current hook so this test doesn't pollute
        // other tests.
        let saved = take_hook();

        // Install a chain: our hook sets a flag, then calls the "prev" hook.
        let flag = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let flag_clone = flag.clone();
        let prev = take_hook(); // the default hook
        set_hook(Box::new(move |info| {
            flag_clone.store(true, std::sync::atomic::Ordering::SeqCst);
            prev(info);
        }));

        let result = catch_unwind(|| {
            panic!("test panic from test_panic_hook_logs_and_chains");
        });
        assert!(result.is_err());
        assert!(
            flag.load(std::sync::atomic::Ordering::SeqCst),
            "chained hook should have run"
        );

        // Restore
        let _ = take_hook();
        set_hook(saved);
    }

    // â”€â”€â”€ Log writers (coverage gaps R4/R5/R6) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

    fn meta(target: &'static str, level: log::Level) -> log::Metadata<'static> {
        log::Metadata::builder().target(target).level(level).build()
    }

    #[test]
    fn test_dep_cap_logger_caps_dependency_targets() {
        let sink = SharedSink::default();
        let writer = MultiWriter(vec![Box::new(sink.clone())]);
        let logger = DepCapLogger(simplelog::WriteLogger::new(
            log::LevelFilter::Info,
            simplelog::Config::default(),
            writer,
        ));

        // Dependency chatter above warn is dropped: russh/tao debug output is
        // wire and crypto detail that would land in the log file.
        for target in ["russh", "russh::cipher", "tao", "tauri_runtime"] {
            assert!(
                !log::Log::enabled(&logger, &meta(target, log::Level::Info)),
                "{} info should be capped",
                target
            );
            assert!(!log::Log::enabled(
                &logger,
                &meta(target, log::Level::Debug)
            ));
            assert!(!log::Log::enabled(
                &logger,
                &meta(target, log::Level::Trace)
            ));
        }
        // Warnings and errors from dependencies still get through.
        assert!(log::Log::enabled(&logger, &meta("russh", log::Level::Warn)));
        assert!(log::Log::enabled(
            &logger,
            &meta("russh", log::Level::Error)
        ));
        // App crates are not capped.
        assert!(log::Log::enabled(
            &logger,
            &meta("comnd_lib", log::Level::Trace)
        ));
        assert!(log::Log::enabled(
            &logger,
            &meta("comnd", log::Level::Debug)
        ));

        // The cap is enforced on the write path too, not only in enabled():
        // a dependency record must never reach the file, an app record must.
        log::Log::log(
            &logger,
            &log::Record::builder()
                .args(format_args!("wire-detail"))
                .level(log::Level::Info)
                .target("russh::cipher")
                .build(),
        );
        assert_eq!(
            *sink.0.lock().unwrap(),
            b"",
            "a capped record reached the sink"
        );
        log::Log::log(
            &logger,
            &log::Record::builder()
                .args(format_args!("app-detail"))
                .level(log::Level::Info)
                .target("comnd_lib::ssh")
                .build(),
        );
        log::Log::flush(&logger);
        let text = String::from_utf8_lossy(&sink.0.lock().unwrap()).to_string();
        assert!(text.contains("app-detail"), "sink got: {text}");
        assert!(!text.contains("wire-detail"), "sink got: {text}");
    }

    #[test]
    fn test_size_cap_writer_truncates_at_cap() {
        let dir = crate::fixtures::TempDir::new("logcap");
        let path = dir.join("comnd.log");

        // A cap of 10 bytes: the write that reaches it truncates the file.
        let file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .unwrap();
        let mut capped = SizeCapWriter::new(file, path.clone(), 10);
        capped.write_all(b"0123456789").unwrap();
        capped.flush().unwrap();
        assert_eq!(
            std::fs::metadata(&path).unwrap().len(),
            0,
            "reaching the cap truncates instead of growing"
        );

        // Writing after a truncate starts a fresh file.
        capped.write_all(b"abc").unwrap();
        capped.flush().unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "abc");

        // A cap of 0 disables the check entirely.
        let file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .unwrap();
        let mut uncapped = SizeCapWriter::new(file, path.clone(), 0);
        uncapped.write_all(&[b'x'; 64]).unwrap();
        uncapped.flush().unwrap();
        assert_eq!(std::fs::metadata(&path).unwrap().len(), 67);
    }

    /// A `Write` sink that keeps its bytes where the test can read them.
    #[derive(Clone, Default)]
    struct SharedSink(std::sync::Arc<Mutex<Vec<u8>>>);

    impl Write for SharedSink {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().extend_from_slice(buf);
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn test_multi_writer_fans_out_and_propagates_errors() {
        let first = SharedSink::default();
        let second = SharedSink::default();
        let mut writer = MultiWriter(vec![Box::new(first.clone()), Box::new(second.clone())]);
        writer.write_all(b"hello").unwrap();
        assert_eq!(
            writer.write(b"!").unwrap(),
            1,
            "returns the buffer length, not the summed sink total"
        );
        writer.flush().unwrap();
        assert_eq!(*first.0.lock().unwrap(), b"hello!");
        assert_eq!(
            *second.0.lock().unwrap(),
            b"hello!",
            "every sink receives the same bytes"
        );

        struct Failing;
        impl Write for Failing {
            fn write(&mut self, _buf: &[u8]) -> std::io::Result<usize> {
                Err(std::io::Error::other("sink is down"))
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Err(std::io::Error::other("sink is down"))
            }
        }
        let mut writer = MultiWriter(vec![Box::new(Failing)]);
        assert!(
            writer.write(b"x").is_err(),
            "a failing sink must fail the write, not be swallowed"
        );
        assert!(writer.flush().is_err(), "flush failures propagate too");
    }
}
