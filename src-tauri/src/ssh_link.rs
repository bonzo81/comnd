//! `ssh://` link handling (issue #358).
//!
//! Windows and Linux register the scheme at runtime through the deep-link
//! plugin, per-user. macOS declares the scheme statically in Info.plist. The
//! persisted `ssh_link_handler` flag gates registration and, on macOS, whether
//! incoming links are acted on.
//!
//! Raw URLs are queued in Rust and announced to the frontend with a payload-less
//! `comnd:ssh-link` event. The frontend subscribes, drains the queue with
//! `take_pending_ssh_links`, and parses/validates in TypeScript.

use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_deep_link::DeepLinkExt;

use crate::state::AppState;

/// Frontend listens for this event and then drains [`PENDING_LINKS`].
pub const SSH_LINK_EVENT: &str = "comnd:ssh-link";

static PENDING_LINKS: LazyLock<Mutex<Vec<String>>> = LazyLock::new(|| Mutex::new(Vec::new()));
static LAST_QUEUED: LazyLock<Mutex<Option<(String, Instant)>>> = LazyLock::new(|| Mutex::new(None));

/// Windows/Linux runtime registration or unregistration of the `ssh` scheme.
/// macOS declares the scheme in Info.plist, so the toggle only persists the
/// gate and this is a no-op.
pub fn apply_handler_registration(app: &AppHandle, enabled: bool) -> Result<(), String> {
    #[cfg(any(windows, target_os = "linux"))]
    {
        let result = if enabled {
            app.deep_link().register("ssh")
        } else {
            app.deep_link().unregister("ssh")
        };
        result.map_err(|error| {
            let action = if enabled { "register" } else { "unregister" };
            format!("Failed to {action} the ssh:// link handler: {error}")
        })
    }

    #[cfg(not(any(windows, target_os = "linux")))]
    {
        let _ = (app, enabled);
        Ok(())
    }
}

/// Called from the app setup hook.
pub fn startup(app: &AppHandle) {
    #[cfg(any(windows, target_os = "linux"))]
    {
        // Repair the handler path after an app update if the user opted in.
        // Never register when the flag is off: an update must not silently
        // re-enable a choice the user turned off.
        let enabled = app
            .try_state::<AppState>()
            .and_then(|state| {
                state
                    .config
                    .lock()
                    .ok()
                    .map(|config| config.ssh_link_handler_enabled())
            })
            .unwrap_or(false);
        if enabled {
            if let Err(error) = app.deep_link().register("ssh") {
                log::warn!("Failed to restore ssh:// link handler registration: {error}");
            }
        }

        // Runtime-registered schemes are not covered by the plugin's static CLI
        // check, so read `ssh:` arguments from this process's command line.
        forward_links(app, std::env::args());
    }

    #[cfg(target_os = "macos")]
    {
        // Catch URLs that arrived before the event listener was attached.
        match app.deep_link().get_current() {
            Ok(Some(urls)) => forward_links(app, urls.into_iter().map(|url| url.to_string())),
            Ok(None) => {}
            Err(error) => log::warn!("Failed to read startup ssh:// links: {error}"),
        }

        let handle = app.clone();
        app.deep_link().on_open_url(move |event| {
            let urls = event.urls();
            let ssh_urls = urls
                .into_iter()
                .map(|url| url.to_string())
                .filter(|url| is_ssh_link(url))
                .collect::<Vec<_>>();
            forward_links(&handle, ssh_urls);
        });
    }
}

/// Callback for `tauri-plugin-single-instance`. A second launch forwards its
/// arguments here instead of opening another app window.
pub fn handle_single_instance_args(app: &AppHandle, args: &[String]) {
    focus_main_window(app);
    let links = extract_ssh_link_candidates(args.iter().map(String::as_str));
    if !links.is_empty() {
        queue_links(app, links);
    }
}

/// Drain URLs queued by cold start, single-instance forwarding, or macOS open
/// events. The frontend calls this after subscribing to [`SSH_LINK_EVENT`].
#[tauri::command]
pub fn take_pending_ssh_links() -> Vec<String> {
    let mut pending = PENDING_LINKS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    std::mem::take(&mut *pending)
}

fn forward_links<I, S>(app: &AppHandle, args: I)
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let links = extract_ssh_link_candidates(args);
    if links.is_empty() {
        return;
    }
    focus_main_window(app);
    queue_links(app, links);
}

fn queue_links(app: &AppHandle, links: Vec<String>) {
    let now = Instant::now();
    let mut queued = false;
    for link in links {
        let mut last = LAST_QUEUED
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        // macOS can deliver a cold-start URL through both `get_current` and the
        // open-url event; keep only one.
        if let Some((previous, at)) = last.as_ref() {
            if previous == &link && now.duration_since(*at) < Duration::from_millis(750) {
                continue;
            }
        }
        *last = Some((link.clone(), now));
        drop(last);
        PENDING_LINKS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push(link);
        queued = true;
    }
    if queued {
        let _ = app.emit(SSH_LINK_EVENT, ());
    }
}

fn focus_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn extract_ssh_link_candidates<I, S>(args: I) -> Vec<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    args.into_iter()
        .filter_map(|arg| {
            let trimmed = arg.as_ref().trim().trim_matches('"');
            is_ssh_link(trimmed).then(|| trimmed.to_string())
        })
        .collect()
}

fn is_ssh_link(value: &str) -> bool {
    value
        .get(..4)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("ssh:"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_ssh_arguments_and_ignores_other_arguments() {
        let args = [
            "C:\\Program Files\\Comnd\\comnd.exe",
            "--flag",
            "https://example.com",
            "ssh://router.example.com",
            "  \"ssh://[2001:db8::1]:2222\"  ",
            "SSH://user@switch:2200",
            "ssh:not-a-valid-authority",
        ];
        let found = extract_ssh_link_candidates(args);
        assert_eq!(
            found,
            vec![
                "ssh://router.example.com",
                "ssh://[2001:db8::1]:2222",
                "SSH://user@switch:2200",
                "ssh:not-a-valid-authority",
            ]
        );
    }

    #[test]
    fn scheme_check_is_case_insensitive_and_prefix_bound() {
        assert!(is_ssh_link("ssh://host"));
        assert!(is_ssh_link("SSH://host"));
        assert!(is_ssh_link("ssh:"));
        assert!(!is_ssh_link("ssh"));
        assert!(!is_ssh_link("https://host"));
        assert!(!is_ssh_link("xssh://host"));
    }
}
