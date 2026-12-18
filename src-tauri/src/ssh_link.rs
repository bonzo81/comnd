//! `ssh://` link handling (issue #358).
//!
//! Windows registers a per-user ProgID, Capabilities entry, and bare scheme
//! class so Windows Settings recognizes `ssh://` and lists Comnd alongside
//! other handlers; Linux registers through the deep-link plugin. macOS
//! declares the scheme statically in Info.plist. The
//! persisted `ssh_link_handler` flag gates registration and, on macOS, whether
//! incoming links are acted on.
//!
//! Raw URLs are queued in Rust and announced to the frontend with a payload-less
//! `comnd:ssh-link` event. The frontend subscribes, drains the queue with
//! `take_pending_ssh_links`, and parses/validates in TypeScript.

use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};
#[cfg(any(target_os = "linux", target_os = "macos"))]
use tauri_plugin_deep_link::DeepLinkExt;

#[cfg(any(windows, target_os = "linux"))]
use crate::state::AppState;

/// Frontend listens for this event and then drains [`PENDING_LINKS`].
pub const SSH_LINK_EVENT: &str = "comnd:ssh-link";

static PENDING_LINKS: LazyLock<Mutex<Vec<String>>> = LazyLock::new(|| Mutex::new(Vec::new()));
static LAST_QUEUED: LazyLock<Mutex<Option<(String, Instant)>>> = LazyLock::new(|| Mutex::new(None));

/// Windows/Linux runtime registration or unregistration of the `ssh` scheme.
/// macOS declares the scheme in Info.plist, so the toggle only persists the
/// gate and this is a no-op.
pub fn apply_handler_registration(app: &AppHandle, enabled: bool) -> Result<(), String> {
    #[cfg(windows)]
    {
        let _ = app;
        if enabled {
            windows::register()
        } else {
            windows::unregister()
        }
    }

    #[cfg(target_os = "linux")]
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
        // Reconcile OS registration with the persisted choice. On enable this
        // repairs the handler path after an app update; on disable it removes
        // a registration left behind by an interrupted toggle or failed save,
        // so an update can never silently re-enable the handler.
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
        if let Err(error) = apply_handler_registration(app, enabled) {
            if enabled {
                log::warn!("Failed to restore ssh:// link handler registration: {error}");
            } else {
                log::warn!("Failed to remove stale ssh:// link handler registration: {error}");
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

fn strip_balanced_quotes(value: &str) -> &str {
    let trimmed = value.trim();
    if trimmed.len() >= 2 && trimmed.starts_with('"') && trimmed.ends_with('"') {
        &trimmed[1..trimmed.len() - 1]
    } else {
        trimmed
    }
}

fn extract_ssh_link_candidates<I, S>(args: I) -> Vec<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    args.into_iter()
        .filter_map(|arg| {
            let value = strip_balanced_quotes(arg.as_ref());
            // An unmatched quote is kept so the frontend parser rejects it
            // visibly instead of silently repairing a malformed link.
            let looks_like_link =
                is_ssh_link(value) || value.strip_prefix('"').is_some_and(is_ssh_link);
            looks_like_link.then(|| value.to_string())
        })
        .collect()
}

fn is_ssh_link(value: &str) -> bool {
    value
        .get(..4)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("ssh:"))
}

#[cfg(windows)]
mod windows {
    use std::borrow::Cow;

    use windows_registry::{Key, CURRENT_USER, LOCAL_MACHINE};
    use windows_sys::Win32::UI::Shell::{SHChangeNotify, SHCNE_ASSOCCHANGED, SHCNF_IDLIST};

    const PROTOCOL: &str = "ssh";
    const APP_NAME: &str = "Comnd";
    const PROG_ID: &str = "Comnd.SSH";
    const PROG_ID_PATH: &str = r"Software\Classes\Comnd.SSH";
    const CAPABILITIES_PATH: &str = r"Software\Comnd\Capabilities";
    const REGISTERED_APPLICATIONS_PATH: &str = r"Software\RegisteredApplications";
    const BARE_CLASS_PATH: &str = r"Software\Classes\ssh";
    const BARE_CLASS_OWNER_VALUE: &str = "ComndSshLink";
    const BARE_CLASS_OWNER: &str = "1";
    // The deep-link plugin's runtime registration wrote this default value on
    // a bare `Software\Classes\ssh` key.
    const LEGACY_BARE_CLASS_MARKER: &str = "URL:com.comnd.app protocol";

    pub fn register() -> Result<(), String> {
        let exe = executable_path()?;
        register_executable(&exe)
            .map_err(|error| format!("Failed to register the ssh:// link handler: {error}"))
    }

    pub fn unregister() -> Result<(), String> {
        unregister_user()
            .map_err(|error| format!("Failed to unregister the ssh:// link handler: {error}"))
    }

    fn executable_path() -> Result<String, String> {
        let path = tauri::utils::platform::current_exe()
            .map_err(|error| format!("Failed to locate the Comnd executable: {error}"))?;
        let text = path.to_string_lossy();
        Ok(normalize_executable_path(&text).into_owned())
    }

    fn register_executable(exe: &str) -> windows_registry::Result<()> {
        let prog_id = CURRENT_USER.create(PROG_ID_PATH)?;
        prog_id.set_string("", "URL:ssh Protocol")?;
        prog_id.set_string("URL Protocol", "")?;
        CURRENT_USER
            .create(format!(r"{PROG_ID_PATH}\DefaultIcon"))?
            .set_string("", icon_for_exe(exe))?;
        CURRENT_USER
            .create(format!(r"{PROG_ID_PATH}\shell\open\command"))?
            .set_string("", command_for_exe(exe))?;

        let capabilities = CURRENT_USER.create(CAPABILITIES_PATH)?;
        capabilities.set_string("ApplicationName", APP_NAME)?;
        capabilities.set_string(
            "ApplicationDescription",
            "Connect to SSH hosts from ssh:// links",
        )?;
        capabilities.set_string("ApplicationIcon", icon_for_exe(exe))?;
        CURRENT_USER
            .create(format!(r"{CAPABILITIES_PATH}\URLAssociations"))?
            .set_string(PROTOCOL, PROG_ID)?;

        CURRENT_USER
            .create(REGISTERED_APPLICATIONS_PATH)?
            .set_string(APP_NAME, CAPABILITIES_PATH)?;

        ensure_bare_class(exe)?;
        notify_associations_changed();
        Ok(())
    }

    fn unregister_user() -> windows_registry::Result<()> {
        let mut changed = false;
        if let Ok(registered) = CURRENT_USER
            .options()
            .read()
            .write()
            .open(REGISTERED_APPLICATIONS_PATH)
        {
            let owned = registered
                .get_string(APP_NAME)
                .is_ok_and(|value| value.eq_ignore_ascii_case(CAPABILITIES_PATH));
            if owned {
                registered.remove_value(APP_NAME)?;
                changed = true;
            }
        }
        changed |= remove_tree_if_exists(CAPABILITIES_PATH)?;
        changed |= remove_tree_if_exists(PROG_ID_PATH)?;
        changed |= release_bare_class()?;
        if changed {
            notify_associations_changed();
        }
        Ok(())
    }

    // Windows Settings lists `ssh://` handlers from Capabilities, but it only
    // recognizes the link type when a bare scheme class exists. Writing one
    // with the direct command and an empty `URL Protocol` makes Comnd appear
    // next to other handlers; leave a foreign class alone.
    fn ensure_bare_class(exe: &str) -> windows_registry::Result<()> {
        let existing = CURRENT_USER
            .options()
            .read()
            .write()
            .open(BARE_CLASS_PATH)
            .ok();
        match existing {
            Some(class) if is_comnd_owned_bare_class(&class) => write_bare_class(&class, exe),
            Some(_) => Ok(()),
            None => {
                let class = CURRENT_USER.create(BARE_CLASS_PATH)?;
                write_bare_class(&class, exe)
            }
        }
    }

    fn write_bare_class(class: &Key, exe: &str) -> windows_registry::Result<()> {
        class.set_string("", format!("URL:{PROTOCOL}"))?;
        class.set_string("URL Protocol", "")?;
        class.set_string(BARE_CLASS_OWNER_VALUE, BARE_CLASS_OWNER)?;
        CURRENT_USER
            .create(format!(r"{BARE_CLASS_PATH}\shell\open\command"))?
            .set_string("", command_for_exe(exe))?;
        let _ = remove_tree_if_exists(&format!(r"{BARE_CLASS_PATH}\DefaultIcon"))?;
        Ok(())
    }

    // Keep the bare scheme class alive if another handler advertises ssh://,
    // pointing it at that handler so Windows Settings still lists it. When
    // Comnd was the only handler, remove the class we own.
    fn release_bare_class() -> windows_registry::Result<bool> {
        let Ok(class) = CURRENT_USER.options().read().write().open(BARE_CLASS_PATH) else {
            return Ok(false);
        };
        if !is_comnd_owned_bare_class(&class) {
            return Ok(false);
        }
        match other_ssh_handler() {
            Some(handler) => {
                class.set_string("", format!("URL:{PROTOCOL}"))?;
                class.set_string("URL Protocol", "")?;
                let _ = class.remove_value(BARE_CLASS_OWNER_VALUE);
                match handler.command {
                    Some(command) => {
                        CURRENT_USER
                            .create(format!(r"{BARE_CLASS_PATH}\shell\open\command"))?
                            .set_string("", command)?;
                    }
                    None => {
                        let _ = remove_tree_if_exists(&format!(r"{BARE_CLASS_PATH}\shell"))?;
                    }
                }
            }
            None => {
                CURRENT_USER.remove_tree(BARE_CLASS_PATH)?;
            }
        }
        Ok(true)
    }

    struct OtherSshHandler {
        command: Option<String>,
    }

    fn other_ssh_handler() -> Option<OtherSshHandler> {
        for root in [CURRENT_USER, LOCAL_MACHINE] {
            let Ok(registered) = root.open(REGISTERED_APPLICATIONS_PATH) else {
                continue;
            };
            let Ok(values) = registered.values() else {
                continue;
            };
            for (name, value) in values {
                if name.eq_ignore_ascii_case(APP_NAME) {
                    continue;
                }
                let Ok(capabilities_path) = String::try_from(value) else {
                    continue;
                };
                if capabilities_path.eq_ignore_ascii_case(CAPABILITIES_PATH) {
                    continue;
                }
                let Ok(capabilities) = root.open(&capabilities_path) else {
                    continue;
                };
                let Ok(prog_id) = capabilities.get_string(format!("URLAssociations\\{PROTOCOL}"))
                else {
                    continue;
                };
                if prog_id.eq_ignore_ascii_case(PROG_ID) {
                    continue;
                }
                return Some(OtherSshHandler {
                    command: prog_id_command(&prog_id),
                });
            }
        }
        None
    }

    fn prog_id_command(prog_id: &str) -> Option<String> {
        let path = format!(r"Software\Classes\{prog_id}\shell\open\command");
        for root in [CURRENT_USER, LOCAL_MACHINE] {
            if let Ok(command) = root.open(&path).and_then(|key| key.get_string("")) {
                if !command.trim().is_empty() {
                    return Some(command);
                }
            }
        }
        None
    }

    fn is_comnd_owned_bare_class(class: &Key) -> bool {
        let marker = class.get_string(BARE_CLASS_OWNER_VALUE).ok();
        let default = class.get_string("").ok();
        bare_class_is_comnd_owned(marker.as_deref(), default.as_deref())
    }

    fn bare_class_is_comnd_owned(marker: Option<&str>, default: Option<&str>) -> bool {
        marker.is_some_and(|value| value.trim() == BARE_CLASS_OWNER)
            || default.is_some_and(is_comnd_legacy_marker)
    }

    fn remove_tree_if_exists(path: &str) -> windows_registry::Result<bool> {
        if CURRENT_USER.open(path).is_ok() {
            CURRENT_USER.remove_tree(path)?;
            Ok(true)
        } else {
            Ok(false)
        }
    }

    fn notify_associations_changed() {
        // SAFETY: SHCNF_IDLIST passes no item pointers, so the null pointers are
        // valid; SHChangeNotify copies nothing and takes no ownership.
        unsafe {
            SHChangeNotify(
                SHCNE_ASSOCCHANGED as i32,
                SHCNF_IDLIST,
                std::ptr::null(),
                std::ptr::null(),
            );
        }
    }

    fn command_for_exe(exe: &str) -> String {
        format!("\"{exe}\" \"%1\"")
    }

    fn icon_for_exe(exe: &str) -> String {
        format!("\"{exe}\",0")
    }

    fn normalize_executable_path(path: &str) -> Cow<'_, str> {
        if let Some(rest) = path.strip_prefix(r"\\?\UNC\") {
            Cow::Owned(format!(r"\\{rest}"))
        } else if let Some(rest) = path.strip_prefix(r"\\?\") {
            Cow::Borrowed(rest)
        } else {
            Cow::Borrowed(path)
        }
    }

    fn is_comnd_legacy_marker(value: &str) -> bool {
        value.eq_ignore_ascii_case(LEGACY_BARE_CLASS_MARKER)
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn quotes_executable_with_spaces_in_command_and_icon() {
            let exe = r"C:\Program Files\Comnd\comnd.exe";
            assert_eq!(
                command_for_exe(exe),
                r#""C:\Program Files\Comnd\comnd.exe" "%1""#
            );
            assert_eq!(icon_for_exe(exe), r#""C:\Program Files\Comnd\comnd.exe",0"#);
        }

        #[test]
        fn normalizes_verbatim_executable_paths() {
            assert_eq!(
                normalize_executable_path(r"\\?\C:\Program Files\Comnd\comnd.exe"),
                r"C:\Program Files\Comnd\comnd.exe"
            );
            assert_eq!(
                normalize_executable_path(r"\\?\UNC\server\share\comnd.exe"),
                r"\\server\share\comnd.exe"
            );
            assert_eq!(
                normalize_executable_path(r"C:\Comnd\comnd.exe"),
                r"C:\Comnd\comnd.exe"
            );
        }

        #[test]
        fn recognizes_only_comnd_legacy_bare_class_marker() {
            assert!(is_comnd_legacy_marker("URL:com.comnd.app protocol"));
            assert!(is_comnd_legacy_marker("url:COM.COMND.APP PROTOCOL"));
            assert!(!is_comnd_legacy_marker("URL:netcatty protocol"));
            assert!(!is_comnd_legacy_marker(""));
        }

        #[test]
        fn recognizes_comnd_owned_bare_class() {
            assert!(bare_class_is_comnd_owned(Some("1"), Some("URL:ssh")));
            assert!(bare_class_is_comnd_owned(
                None,
                Some("URL:com.comnd.app protocol")
            ));
            assert!(!bare_class_is_comnd_owned(None, Some("URL:netcatty")));
            assert!(!bare_class_is_comnd_owned(Some("0"), Some("URL:ssh")));
            assert!(!bare_class_is_comnd_owned(None, None));
        }
    }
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
    fn strips_only_a_balanced_quote_pair_and_preserves_unmatched_quotes() {
        let args = [
            r#""ssh://host""#,
            r#"ssh://admin@host""#,
            r#""ssh://host"#,
            r#""ssh://host" extra"#,
        ];
        let found = extract_ssh_link_candidates(args);
        assert_eq!(
            found,
            vec![
                "ssh://host",
                "ssh://admin@host\"",
                "\"ssh://host",
                "\"ssh://host\" extra",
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
