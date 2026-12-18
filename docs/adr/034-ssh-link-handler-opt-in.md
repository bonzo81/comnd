# 034. ssh:// link handling is an opt-in, per-user, confirm-first bridge into the connection flow

Date: 2026-12-16
Status: Accepted

## Context

Issue #358 asks Comnd to open connections from `ssh://` links rendered by
network tools (LibreNMS, Zabbix, NetBox). The issue records three alternatives
rejected up front: static registration at install (Tauri deep-link config in
the NSIS installer) has no user consent, is re-applied on every update, and
clashes with handlers like WinSCP; an installer checkbox adds fragile NSIS
code and still has to persist across updates; doing nothing leaves users
copying host/user/port by hand.

Implementing the issue exposed decisions the issue did not settle. They are
recorded here because several were learned the hard way during the session
and would otherwise be easy to undo by "simplifying" back to the plugin
default.

- **Registration is per-user and owned by the app, not the plugin, on Windows.**
  `tauri-plugin-deep-link`'s runtime registration writes only a bare
  `HKCU\Software\Classes\ssh` class. Windows 11 Settings ignores that while
  another app advertises `ssh` through `Capabilities`/`RegisteredApplications`
  (observed with Netcatty), and with the bare class missing it offers only
  the Microsoft Store. `src-tauri/src/ssh_link.rs` therefore writes a
  per-user `Comnd.SSH` ProgID, `Software\Comnd\Capabilities\URLAssociations`,
  `Software\RegisteredApplications\Comnd`, and — only when absent or
  Comnd-owned — the bare `HKCU\Software\Classes\ssh` class. A foreign bare
  class is left untouched. Unregistration removes only Comnd-owned keys and
  hands the bare class to another registered `ssh` handler or removes it when
  Comnd was the only one. Windows links work without admin rights.
- **Linux registers at runtime through the deep-link plugin** (`register` /
  `unregister`), no desktop-file writing in the app.
- **macOS declares `ssh` statically** in `src-tauri/tauri.macos.conf.json`
  (`plugins.deep-link.desktop.schemes`), because the OS owns the bundle's
  claimed schemes. The Settings toggle then only persists the flag, and the
  frontend ignores incoming links when `ssh_link_handler` is off
  (`drainPendingSshLinks` in `src/main.ts`).
- **macOS cannot reject some malformed ports.** macOS delivers incoming URLs
  to the app as parsed `url::Url` values (`RunEvent::Opened { urls }`, through
  tao), not as the original link text. `url::Url` drops an empty port
  (`ssh://alice@router:` reaches Comnd as `ssh://alice@router`) and discards
  invalid ports (`ssh://host:abc`, `ssh://host:70000`) before any Comnd
  callback runs, so those malformed inputs cannot produce the visible
  rejection that Windows and Linux give. Every URL that does reach Comnd is
  still validated by `parseSshLink`. Closing this gap would require native
  Apple Event intake of the raw string on both startup and later open events,
  which the Tauri/tao API does not expose; it is left as a known limitation
  rather than adding untested platform-specific code.
- **The choice persists in config and is never re-enabled by an update.**
  `ssh_link_handler` is `false` by default and `confirm_ssh_link` is `true`
  (`src-tauri/src/config.rs`). Startup reconciles OS registration with the
  stored flag on Windows and Linux: on it repairs the executable path after an
  update, and off it removes any Comnd registration left by an interrupted
  toggle or failed save, so an update cannot silently re-enable the handler
  (`ssh_link::startup`). Windows associations are only notified when the
  registry actually changed. `set_ssh_link_handler` holds the config lock
  across the previous-state read, the registration call, the save and the
  rollback, so overlapping toggles cannot leave the saved flag and the OS
  registration disagreeing. Command-line and single-instance arguments strip
  only one balanced surrounding quote pair; unmatched quotes are preserved so
  `parseSshLink` rejects them.
- **Single-instance forwarding is the transport.** `tauri-plugin-single-instance`
  with the `deep-link` feature is registered first in `src-tauri/src/lib.rs`,
  and a second launch forwards its `ssh:` arguments to the existing window via
  `handle_single_instance_args`; links are queued until the frontend subscribes
  and drains them through `take_pending_ssh_links`.
- **A link is untrusted input.** `src/lib/ssh-link.ts` parses only
  `ssh://host`, `ssh://host:port`, `ssh://user@host`, `ssh://user@host:port`
  and bracketed IPv6 literals, rejects `user:password@`, malformed ports,
  paths, queries, fragments and backslashes, and rejects links with no
  username when no saved host supplies one. Validation runs even when
  confirmation is off. A single trailing `/` is accepted because Windows and
  browsers normalise `ssh://host` to `ssh://host/`. Links never auto-save a
  host and never carry credentials.
- **Confirmation defaults on.** With `confirm_ssh_link` on, an incoming link
  opens the prefilled connection dialog (`src/lib/ssh-link-dialog.ts`);
  Cancel makes no attempt. "Don't ask me again" + Connect turns the confirm
  flag off only once the connection actually succeeds (or an existing live
  session for that host and account is focused and already connected, while one
  still connecting waits for its connection to succeed); a duplicate-session
  prompt that is cancelled, a failed attempt or a closed tab leaves confirmation
  on.
  The setting can be re-enabled in Settings. A saved host matching host+port
  supplies its settings and username, and the backend rechecks the saved
  endpoint before reusing it so a NetBox sync during the dialog cannot
  redirect the attempt. Duplicate-session detection and focusing use the host
  id plus the effective username, so a link for a different account on the
  same saved host opens its own session. The link handler and confirmation
  settings are re-read after host lookup and the dialog, and again immediately
  before dispatch through the tab router (including after a duplicate-session
  prompt). Turning handling off, or restoring confirmation on a link that was
  admitted without it, aborts the first link-originated attempt with a visible
  message instead of connecting under the earlier policy.

**Why this needs a written decision.** The Windows registration shape, the
macOS static declaration with a runtime gate, and the "never re-enable on
update" rule are not derivable from the code at a glance, and the natural
"fix" for the Windows complexity is to return to the plugin's bare-class write
— which is exactly the behaviour that failed. Recording it keeps the
platform split and ownership rules from being re-litigated or regressed.

## Options

- **Always register at install via Tauri's static deep-link config.** No
  user consent, re-registers on every update, and clashes with existing
  handlers such as WinSCP. Rejected by the issue.
- **Installer checkbox with a custom NSIS hook.** Adds installer-specific
  code and its own persistence path; the in-app toggle gives the same control
  more simply. Rejected by the issue.
- **Do nothing.** Users keep copying host/user/port out of monitoring pages
  by hand. Rejected by the issue.
- **Runtime opt-in via the deep-link plugin only.** Simplest code, but on
  Windows 11 it produces only a bare class: Comnd does not appear in Settings
  while another app advertises `ssh`, and links keep opening in the other
  handler. This was the first implementation and did not meet the acceptance
  checks.
- **Opt-in per-user registration split by OS (custom Windows registry,
  plugin runtime on Linux, static macOS declaration + frontend gate), with
  confirm-first connections and single-instance forwarding.** Cost: the
  Windows registry code is the largest platform-specific piece in the feature
  and has to track the bare class carefully; the platform split means three
  paths to keep in testing.

## Decision

Add `ssh://` link handling as an opt-in feature (Settings "Handle ssh://
links", default off; "Confirm before connecting from ssh:// links", default
on, both persisted in config). Turn-on/turn-off registers or unregisters the
handler at runtime on Windows and Linux; macOS declares the scheme statically
in `tauri.macos.conf.json` and the saved toggle gates whether incoming links
are acted on. On Windows, write per-user `Comnd.SSH` ProgID, `Capabilities`
and `RegisteredApplications` entries, and own the bare `Classes\ssh` class
only when it is absent or Comnd-owned, leaving foreign handlers alone. Route
links arriving in a second launch to the running window through
`tauri-plugin-single-instance` with the deep-link feature, registered first.
Validate every link strictly on the frontend before acting, never accept
credentials in a URL, and never auto-save a host. With confirmation on, show
the prefilled dialog and act only after Connect; "Don't ask me again" +
Connect turns the confirm setting off after a successful connection. Validate
links even when confirmation is off.

## Consequences

- Easier: the choice survives restarts and updates and an update cannot
  silently re-enable a handler the user turned off; existing `ssh` handlers
  such as Netcatty or WinSCP are not clobbered; Windows works without admin
  rights.
- Harder: Windows registration is custom code depending on registry layout
  that Windows owns, not a stable API — Windows 11 Settings behaviour had to
  be probed on a real machine (bare class required, empty `URL Protocol`
  needed to list multiple handlers, Capabilities needed to be recognised).
  The smoke suite does not cover the OS handler registration; verification
  was manual on Windows plus unit tests around the parser, dialog and
  registry-value helpers.
- Rules out: returning Windows registration to
  `tauri-plugin-deep-link`'s built-in runtime write; registering at install
  or by default; treating a link as permission to connect without
  confirmation when the setting is on; accepting passwords, paths, queries or
  fragments in a link; overwriting a foreign bare `ssh` class.
- Lesson from this session: a Windows/browser-normalised `ssh://host/`
  (trailing slash) is the common case from real links, not an edge case —
  parser tests and the acceptance check should exercise the normalised form.
- Known limitation: on macOS, malformed ports such as `ssh://host:` or
  `ssh://host:abc` are normalised or dropped by the OS/tao URL parser before
  Comnd sees them, so they cannot trigger Comnd's visible rejection message.
  The same link is rejected with a visible message on Windows and Linux.
- Revisit when Tauri's deep-link plugin gains Windows `Capabilities` +
  bare-class support that matches this behaviour, or if a platform adds a
  stable per-user API for claiming URL schemes.
