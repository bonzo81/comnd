# Technical Architecture

## Process Model

Tauri v2 runs two layers:

* **Rust backend** — manages SSH connections (byte pipe), credential access (OS keychain), KB loading/indexing, and file I/O. Exposes async Tauri commands for the frontend.
* **Web frontend** (rendered in OS webview) — terminal UI (xterm.js), input handling, shadow buffer, suggestion rendering, connection manager, sidebar

Communication between frontend and backend via Tauri v2's IPC command system (typed, async). Keystrokes are handled in the frontend for zero-latency input; KB queries go async to Rust.

## SSH Connection Management

* **Library:** `russh` (pure Rust SSH2 implementation) — no dependency on system `ssh` binary
* **YAML parsing:** `yaml_serde` (maintained serde-yaml fork; `serde_yml`/`serde_yaml` are unmaintained/unsound)
* **Platform paths:** `dirs` crate for resolving OS-appropriate config/data directories
* **Host key verification:** First-connect trust-on-first-use (TOFU) model. Known hosts stored in app data directory. User prompted on first connect and on key change (with clear MITM warning)
* **Authentication flow:**
  * Uses the method configured per saved host (password or SSH key). Hosts store a `credential` source enum: `Password` (OS keychain entry keyed by host id) or `SshKey` (local key file path); `Agent` and `SecretRef` variants are planned. Legacy `auth_type`/`ssh_key_path` fields in hosts.json are read-compat only — synthesized into `credential` on load, never re-serialized.
  * **Credential resolution is Rust-side.** `ssh_connect(host_id, cols, rows, session_id)` loads the host from the store and resolves the secret inside Rust before authenticating — passwords never enter the webview or IPC payloads. The frontend sends only the host id.
  * **Keyboard-interactive auth** supported — many network devices (Cisco, F5) use this instead of simple password auth. The app handles challenge/response prompts and passes the stored password.
  * **Interactive auth (issue #12):** a host saved with password auth but no stored password (regular or NetBox-imported alike) authenticates in the terminal, not the overlay. `ssh_connect` computes the gate backend-side (`needs_interactive_auth`) and emits `ssh-auth-interactive`; auth-phase output (banner, prompts) streams into the real xterm.js terminal. The user answers by typing: keystrokes are assembled in the frontend (`AuthInputCollector`) and submitted once per round via `ssh_auth_respond` — the bounded ADR-002 auth-phase exception. Enter submits the round, Ctrl+C cancels the connect, and the 120s auth timeout keeps running. Typed answers go straight to russh — never logged, transcribed, or persisted; only prompt text reaches the session log. A URL round (browser-auth gateway) restores the overlay with its "Open login page" button. Comnd never opens that URL itself — only a click does, because the URL is server-supplied. On a machine running the Tailscale client, the client may open the same URL on its own when the peer requires check-mode authentication; that launch is independent of Comnd and can precede the overlay.
  * **Client-side password fallback:** the `password` method is single-shot — the server never prompts. When an armed session meets a server that refuses keyboard-interactive without any round (Linux with `KbdInteractiveAuthentication no`), the client synthesizes `user@host's password: ` in the terminal — exactly like the OpenSSH CLI — and fires the typed answer as one password attempt, up to three (mirroring `ssh`).
  * **Legacy algorithm opt-in (issue #255, ADR 026):** each host stores four booleans (`legacy_ssh`: kex, group1, mac, cipher), and NetBox devices carry the same four in `DeviceOverlay`. With all four off, `client::Config.preferred` is exactly russh's `Preferred::DEFAULT`. An enabled family's names are appended after the modern list and never replace or reorder a modern name, so a capable device still negotiates a modern algorithm. A failed negotiation keeps russh's text and adds one sentence pointing at the setting only when that host has not opted in.
  * **Key formats:** OpenSSH and PEM (via `russh`). PKCS#8 support post-MVP if needed.
  * **Passphrase-protected keys:** user prompted at connect time. Passphrase optionally stored in OS keychain.
* **Connection lifecycle:**
  * Connect → authenticate → open PTY channel → begin streaming I/O
  * Heartbeat keepalive packets sent to prevent idle disconnects
  * On network drop: detect via read timeout, show "Disconnected" overlay with reconnect button
  * On intentional disconnect (user closes session or types `exit`): clean channel/session teardown
* **SSH agent forwarding:** Not in MVP. Post-MVP consideration.
* **Terminal size negotiation:** Initial terminal dimensions sent on channel open. On window resize (including sidebar open/close), a PTY resize request is sent to the remote host so output reformats correctly. A single `ResizeObserver` on the terminal container — plus xterm's screen box, which moves on a font-size or line-height change — drives every refit; there is no other fit path.

## Connection Error Handling

| Scenario | User experience |
|----------|-----------------|
| Auth failure (wrong password / rejected key) | Error banner with reason. "Retry" button. Connection manager stays accessible. |
| Host unreachable (timeout) | "Connection timed out" overlay after configurable timeout (default 10s). Retry button. |
| Host key changed (potential MITM) | **Blocking warning** — "Host key has changed. This could indicate a man-in-the-middle attack." User must explicitly accept the new key or abort. Old key shown for comparison. |
| Connection drops mid-session | "Disconnected" overlay with reconnect button. Terminal frozen (no input accepted). Last output preserved. |
| Keyboard-interactive challenge unrecognised | Fall back to prompting user for input in a dialog box. |
| Auth-phase prompt cancelled (Ctrl+C) or auth timeout (120s) | Connect aborts cleanly; no half-open session. |

## Keystroke Flow & Input Interception

This is the core technical challenge. The app must observe user input to power suggestions while the remote device handles all actual echo and editing.

**Key principle: shadow buffer model.** The app does NOT do local echo. All keystrokes are sent to the remote device in real time — the remote handles echo, line editing, and history. The frontend maintains a **shadow buffer** that mirrors what the user is typing, used solely for suggestion matching. The ghost text is an overlay rendered on top of the remote echo.

**Architecture:**

```
┌──────────────────────────────────────────────────────┐
│  Frontend (xterm.js + JavaScript)                    │
│                                                      │
│  xterm.js onKey                                      │
│    ├→ update shadow buffer (local, for suggestions)  │
│    ├→ send keystroke to Rust backend (IPC) → SSH     │
│    └→ query KB via Rust (async) → render ghost text  │
│                                                      │
│  xterm.js onData (from SSH)                          │
│    ├→ write to terminal (remote echo + output)       │
│    └→ prompt detector (ANSI-strip → idle → regex)    │
│           └→ updates current mode                    │
└──────────────┬───────────────────────────────────────┘
               │ IPC (Tauri commands)
┌──────────────▼───────────────────────────────────────┐
│  Rust Backend                                        │
│                                                      │
│  SSH channel (russh) ←→ raw byte stream              │
│  KB index (in-memory, loaded per platform on connect)│
│  KB query API → returns matches for shadow buffer    │
│  Credential manager (OS keychain via platform APIs)  │
│  Config / host storage (JSON in app data dir)        │
└──────────────────────────────────────────────────────┘
```

**How it works:**


1. **xterm.js captures all keystrokes** via `onKey` handler. Each keystroke is:
   * Added to the local shadow buffer (JavaScript, zero latency)
   * Forwarded to the Rust backend via IPC, which writes it to the SSH channel immediately
   * The remote device echoes the character back — xterm.js displays the echo as normal
2. **The shadow buffer** tracks the current input line as the user types. It:
   * Appends printable characters
   * Handles backspace/delete (mirrors what the remote will do)
   * Resets on Enter (new command line)
   * Resets when a new prompt is detected (output from remote command has finished)
3. **On each shadow buffer change**, the KB is queried asynchronously via a Tauri command:
   * Buffer contents matched against KB for current platform + version + mode
   * Top match returned → rendered as ghost text overlay in xterm.js (dimmed, after cursor)
   * Full match list cached for Ctrl+Space dropdown
4. **On Tab (suggestion accept)**: if ghost text is showing, the ghost text completion is:
   * Written to the shadow buffer
   * Sent to the SSH channel as a string (as if the user typed it rapidly)
   * The remote device echoes it — xterm.js displays the completed command
   * If NO ghost text is showing, Tab is passed through to the remote device for native tab-completion
5. **On Enter**: keystroke sent to remote, shadow buffer reset. Remote executes the command and sends output.
6. **Pass-through keys**: these go straight to the SSH channel and update the shadow buffer as appropriate:
   * `Ctrl+C` (interrupt) — also clears shadow buffer
   * `Ctrl+Z` (suspend) — clears shadow buffer
   * `Ctrl+D` (EOF)
   * Arrow keys when dropdown is NOT open (remote history navigation — the shadow buffer is re-synced from the echo, since we can't track remote history)
7. **Paste handling**: every paste route passes one gate before anything reaches the SSH channel. A capture-phase `paste` listener on the terminal element covers `Ctrl+V`, `Ctrl+Shift+V`, middle-click and any OS paste; `dragover` and `drop` cover drag-and-drop; the `Ctrl+V` key handler routes into the same gate. The gesture is stopped before xterm can transmit. Text with no CR or LF is sent unchanged. Text containing either opens a confirmation modal holding the paste in an editable textarea, with **Send** and **Cancel**: Send transmits the text exactly as it stands in the box and mirrors that same text into the shadow buffer, newlines included; Cancel sends nothing and leaves the buffer untouched. The line-break test runs once, on the clipboard text, and is never re-applied to the edited text. Auth-prompt and secret-prompt pastes use the same modal (ADR-031).

**Edge cases:**

* **Interactive commands** (e.g. `more`, `vi`, `top`): suggestions are suppressed while an interactive program owns the screen. Full-screen state comes from xterm's alternate buffer (`terminal.buffer.onBufferChange`, `buffer.active.type === "alternate"`), never from escape-sequence scanning or prompt text. Pager state comes from the rendered buffer: a debounced `onWriteParsed` samples the pager's live footer row for `--More--`, Junos `---(more)---`, `(END)` and the `less` colon prompt. The existing 2 s passthrough remains a slow fallback on platforms with prompt patterns. A prompt match clears pager and passthrough suppression; full-screen suppression clears on xterm's alternate-buffer leave (a prompt-shaped line inside a full-screen program does not clear it), or the `Mod+Shift+S` resume shortcut for a wrong detection. The gate only hides suggestion surfaces; keystrokes still reach the remote unchanged. See ADR-029.
* **Remote tab-completion output**: When the remote device responds to Tab with completion options (multi-line output), the prompt detector treats this as command output. Shadow buffer resets on next detected prompt.
* **Multi-line input**: Not supported in MVP — shadow buffer is single-line, reset on Enter
* **Cisco** `**?**` **key**: Sends `?` to remote immediately (pass-through), remote displays help. Shadow buffer keeps the text before `?` so suggestions resume after help output.
* **Line-editing keys** (arrows, Home/End, Ctrl+A/E): the remote repaints the line, so the shadow buffer is marked untrusted and re-synced from the echoed line when the output goes quiet. The re-sync waits for the 200 ms idle tick rather than acting on the first chunk of the repaint, because a repaint split across chunks hands the controller a lone `\r` whose line is still empty; acting there would wipe the buffer. Suggestions resume after that tick. Three details keep this safe: keystrokes typed while the buffer is still untrusted are held and re-applied after the echoed content, so a re-sync never drops input the remote has not echoed yet; a burst that opens the 300 ms output window keeps it open with each further chunk, so a repaint whose tail trails its newline still settles on the whole line rather than a half-landed one; and a quiet tick restores trust only when output has arrived since the latest line-editing key, because a tick armed before that key still shows the pre-edit echo and would let the repaint land on a trusted buffer.

## Prompt Detection

Prompt detection powers both mode awareness and the shadow buffer reset. It operates on the SSH output stream using a state machine:


1. **ANSI stripping** — all escape sequences are stripped from the output stream before analysis
2. **Idle detection** — a prompt is characterised by output that ends without a newline, followed by an idle gap (no new bytes for 200ms). This distinguishes a prompt from mid-output pauses.
3. **Regex matching** — the idle trailing text is matched against `prompt_patterns` from the active platform's `index.yaml`
4. **Mode update** — if a pattern matches, the current mode is updated and the shadow buffer is reset (ready for new input)

If no pattern matches after an idle gap, mode remains unchanged (assumed same context). If no prompt is detected for an extended period (e.g. during `vi` or `more`), the 2 s passthrough fallback suppresses output highlighting and suggestions on a platform with prompt patterns. Immediate interactive detection does not depend on prompt patterns: xterm's alternate buffer covers full-screen programs on every platform, and rendered pager footers cover pagers on bash, which ships `prompt_patterns: {}`.

## KB Loading & Performance

* The KB for the active platform is loaded into an in-memory index when a connection is established (not per-keystroke)
* YAML files are parsed once via `yaml_serde` into Rust structs, then indexed for prefix matching
* For 4 platforms × \~500 commands each, initial load is sub-50ms — not a concern
* The in-memory index supports fast prefix search (trie or sorted vec with binary search — implementation detail)

## Data Storage

| Data | Location | Format |
|------|----------|--------|
| Saved hosts (non-secret fields) | App data directory (`~/.local/share/com.comnd.app/` on Linux, `%LOCALAPPDATA%\com.comnd.app\` on Windows, `~/Library/Application Support/com.comnd.app/` on macOS) | JSON   |
| Credentials (passwords, key passphrases) | OS keychain (libsecret on Linux, Keychain on macOS, Credential Manager on Windows) | Managed by OS |
| SSH private keys | User's filesystem — referenced by path only | Not copied |
| Known hosts | App data directory | JSON   |
| Knowledge base | Bundled with app in install directory, user-editable copy in app data directory | YAML   |
| User preferences | App data directory | JSON   |
| Session logs (opt-in; off by default) | `<data_dir>/session-logs/` by default, or the configured session-log directory | One `.log` file per session; header, optional per-chunk timestamps, and raw remote output. Raw output can contain secrets, so logs are not created unless the user enables session logging. |
