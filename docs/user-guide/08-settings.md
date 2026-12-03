# Settings

## Opening Settings

Press `Ctrl+,` (comma) or click **File → Settings** in the menu bar.

The settings panel slides open from the right side of the window. It pushes the terminal — it does not overlay it. Press `Escape` to close.

## Available Settings

The settings screen is deliberately minimal. Here is what you can configure:

### Terminal font size

Default is `14px`. You can adjust it two ways:

- **In-session:** `Ctrl++` to increase, `Ctrl+-` to decrease, `Ctrl+0` to reset. The change applies immediately.
- **In settings:** type a value or use the stepper control.

Your chosen size persists across sessions. The app saves the size to the settings file and restores it on the next launch.

### Theme

By default, the theme follows your OS light/dark preference automatically.

Switch to the **Appearance** section to override:

- **Follow system** — the default. Picks up your OS setting without any input from you.
- **Dark** — force dark theme regardless of OS preference.
- **Light** — force light theme regardless of OS preference.

The change takes effect immediately. No restart needed.

### Event explorer

In **Terminal**, turn on **Enable event explorer** to add an Events tab and
colored marks beside the terminal scrollbar. This feature is off by default.
Turning it off clears collected events but keeps your rules.

Click **Add event** or an event's edit button to open its editor. Give it a name,
choose a color, and enter one literal match value per line. Choose whether output
must contain a value or start with it. Matching ignores letter case unless you
select **Case-sensitive matching**. Regular expressions are not supported.

Assign one event to several platforms, or select **All platforms**. The
**Show by default in new sessions** option sets its initial visibility.
**User commands** has a visibility switch, but no editor.

Each other event has edit and delete buttons. **Delete event** asks for
confirmation, then removes the rule and its marks from open terminals.
**User commands** cannot be deleted.

Saved changes apply to retained output in open terminals. Rules survive app
restarts, but detected events do not. Use the
[Events tab](05-side-panel.md#event-explorer) to filter a session without changing
the saved defaults.

### Reading Comfort

Reading Comfort is a one-click preset for more readable typography. Turn it on from the **Reading Comfort** button in the status bar (bottom of the window) or from this settings pane.

When you turn it on, the app applies comfortable defaults: a larger terminal font, wider line spacing, added letter spacing, and a slightly larger interface. It also picks an easier-on-the-eyes color scheme for the terminal (warm charcoal on dark, cream on light).

You can adjust the values from any screen without opening Settings: click the small cog next to the **Reading Comfort** button in the status bar and drag the sliders in the pop-out panel. The sliders stay disabled until Reading Comfort is on.

It is a starting point, not a lock. Once enabled, sliders appear in this pane so you can fine-tune each value to your taste:

- **Terminal font size** — shared with the `Ctrl++` / `Ctrl+-` zoom shortcuts.
- **Line height**, **Letter spacing**, and **Interface scale**.

Turn it off and the typography reverts to what it was before you turned it on. Your theme choice is kept either way. Everything you set persists across sessions.

### Knowledge base update channel

This setting controls how command-suggestion data is updated. It is currently a placeholder and not yet implemented.

- **Auto (recommended)** — download and apply KB updates in the background as they are released.
- **Manual confirmation** — notify when an update is available but wait for your approval.

When this feature ships, you will find it in the settings panel. For now, the knowledge base is distributed with the app and updated through normal app releases.

### Keyboard shortcuts

The **Shortcuts** section — the last item in the settings list — is where you rebind keyboard shortcuts. Each row shows an action, its current keys as chips, and buttons to change or reset it.

To rebind a shortcut:

1. Click **Change** next to the action.
2. Press the new key combination. The chip shows what you pressed as you press it.
3. Press `Enter` to save, or `Escape` to cancel.

The new binding takes effect immediately — no restart — and persists across sessions.

The pane stops you from breaking things:

- **Conflicts are blocked.** If the combination is already used by another action, both rows highlight and you are asked to pick different keys. Nothing is saved while a conflict stands.
- **Reserved keys are rejected with the reason.** `Ctrl+W` must keep passing through to the remote device (it deletes the previous word in most shells), `Ctrl+C` and `Ctrl+V` keep their clipboard behavior, and bare `Tab` / `Escape` are navigation semantics that never move.
- **`Ctrl+Space` is locked.** The remote shell expects that exact key, and on macOS `Cmd+Space` belongs to Spotlight. The lock icon on the row explains this, and its Change button is disabled.
- **Reset at will.** Rebound rows get a **Reset** button that restores the default, and **Restore all defaults** clears every rebind at once.

## Keyboard Shortcuts Reference

For the full default shortcut table, see [Keyboard Shortcuts](07-keyboard-shortcuts.md) — including the ones that work inside an active terminal session.

## Next Steps

- [Terminal & Suggestions](04-terminal-and-suggestions.md) — how input handling and ghost text work
- [Getting Started](02-getting-started.md) — first session walkthrough if you have not read it yet
