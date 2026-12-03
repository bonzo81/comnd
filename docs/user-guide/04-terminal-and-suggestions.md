# Terminal and Suggestions

## Terminal View Layout

Once you connect to a device, the terminal view has four zones. For a walkthrough of connecting to a device, see [Getting Started](02-getting-started.md).

**Session tab bar** — One tab per live session, with the device facts on each tab's tooltip and the controls menu and side-panel button at the right end.

**Terminal area** — Your SSH session. Remote output appears here, and this is where you type commands. It behaves like any terminal you already use. Keystrokes go straight to the remote device. URLs in terminal output are clickable — click opens the link in your system browser.

**Controls menu** — The slider button at the right end of the session tab bar opens the terminal controls: line timestamps, command suggestions, inline ghost text, auto-copy on selection, output highlighting, terminal theme and scrollback search.

**Side panel** — Hidden by default. When open, it shows detailed information about the currently highlighted suggestion. Covered in full in [Side Panel](05-side-panel.md).

## How Suggestions Work

As you type a command, Comnd looks up matching commands from its knowledge base for the device you are connected to. The matching is simple and predictable:

- It matches what you type against the start of command names and aliases. Matching ignores capital letters.
- It filters results to your device platform and OS version.
- It filters results to your current CLI mode, so you only see commands that work in your context.

The top match appears as **ghost text** inline, right after your cursor, when inline ghost text is on. If more matches exist, a small `(+N)` badge shows that the dropdown has more items.

## Ghost Text (Inline Suggestion)

Ghost text is the greyed-out completion that appears after your cursor while you type. It shows the best match for what you have typed so far.

Inline ghost text is a switch of its own, separate from the dropdown. It is **off on a new install**. A profile upgraded from an earlier version keeps it on, because that was the previous behaviour. Turn it on or off with **Inline ghost text** in the controls menu. The choice applies to every open session and persists across restarts. It has no keyboard shortcut; `Ctrl+Space` changes only the dropdown.

- Appears automatically as you type a recognized command prefix while the switch is on
- Disappears the instant you type something that no longer matches
- **Press `Tab` to accept** — the ghost text is entered into your command line
- **Press `Alt+→`** to accept only the next word
- With inline ghost text off, nothing is drawn after the cursor, and `Alt+→` passes through to the remote device
- If no ghost text is showing, `Tab` passes through to the remote device for native tab-completion (or accepts a highlighted dropdown row — see below)

Ghost text is designed to stay out of your way. The app shows it at reduced opacity. This keeps a clear separation between what you type and the suggestion. It fades in briefly when it appears. It disappears instantly when you type a non-matching character — no delay.

**Important:** `Tab` is context-sensitive. A highlighted dropdown row is accepted first. With no row highlighted, a visible ghost text is accepted. With neither, `Tab` passes through to the remote device unchanged. This means the normal tab-completion on your remote shell still works as expected.

## Suggestion Dropdown (Auto-Show Toggle)

The dropdown is off by default. Turn it on to see every match while you type.

- **Press `Ctrl+Space`** or choose **Command suggestions** from the controls menu to toggle it (the setting persists between sessions). This switch does not change inline ghost text.
- When enabled, the dropdown appears as soon as you type a recognized prefix. The list shows below your cursor, or above it if there is not enough room.
- Navigate with `↑` and `↓`
- Accept with `Tab` or `Enter`; accepting places the completion without submitting, even when the command is already complete. `Enter` with no dropdown open submits the typed command, so a second `Enter` sends the accepted line
- Dismiss with `Escape`

The dropdown works independently of inline ghost text. With ghost text off it still opens, updates as you type, and accepts a row with `Tab`; you just do not see an inline completion beside it.

Each item in the dropdown shows the **matched prefix in bold**, the full command, and its category in muted text. At most 8 items are visible at a time. Scroll to see more.

## Side Panel Integration

Open the side panel with the **≡** button in the session tab bar to see full details of the highlighted suggestion. The highlight can be the ghost text or a selected dropdown item. The panel updates in real time as you type and as your selection changes.

See [Side Panel](05-side-panel.md) for the full panel layout and what it shows.

## CLI Mode Awareness

Comnd detects your current CLI mode from the device prompt. For example, on a Cisco router:

- `>` means user mode (limited commands)
- `#` means privileged mode (full exec access)
- `(config)#` means global configuration mode (changing device settings)

Comnd filters suggestions to commands that are valid in the current mode. The detected mode is shown on the session tab's tooltip. For a full list of modes per platform, see [Knowledge Base](06-knowledge-base-overview.md).

## How Input Works

All keystrokes go directly to the remote device. Comnd does not intercept or hold back your input. There is no local echo: the app never mirrors your typing on screen. The remote device shows what you type, lets you edit it, and keeps command history as normal.

Comnd watches what you type in order to offer suggestions, but the terminal remains a regular SSH session. The terminal feels responsive because your keystrokes reach the device with no added delay. The remote display stays accurate even inside interactive programs.

## Pagers and Full-Screen Programs

While a pager waits for a key (`--More--`, `(END)`, Junos `---(more)---`, or the `less` colon) or a full-screen program owns the display (`top`, `nano`, `vim`), Comnd hides ghost text, the dropdown and the side panel detail. The panel shows its placeholder instead.

Space and Enter still go to the pager; Comnd never holds a keystroke back to hide a suggestion. Suggestions return when the program exits and the shell prompt comes back. If Comnd gets it wrong, press `Ctrl+Shift+S` (`⌘⇧S` on macOS) to resume suggestions for that session. The next pager or full-screen program suppresses them again.

If suggestions do not appear or the detected mode is wrong, see [Troubleshooting](10-troubleshooting.md).

For a complete list of keyboard shortcuts — including how to navigate the terminal, panel, and dropdown without touching the mouse — see [Keyboard Shortcuts](07-keyboard-shortcuts.md).
