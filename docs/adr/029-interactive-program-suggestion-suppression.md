# 029. Interactive programs suppress suggestions from native terminal state

Date: 2026-12-03

Status: Proposed

## Context

Suggestions assume the remote is sitting at a shell prompt. In a pager
(`show running-config`, `systemctl status`, `more`, `less`) the device waits at
`--More--`, `(END)`, `---(more)---` or `:`; in a full-screen program (`top`,
`nano`, `vim`) the alternate screen owns the display. Nothing told the
suggestion pipeline either fact.

The failure is in the gate, not the keystroke path. Space is a printable
keystroke, so it reaches the pager **and** is appended to the shadow buffer.
The debounced query then trims to an empty string, and
`SuggestionEngine.matchInput` returns every command for the current mode
(`src/lib/suggestion-engine.ts`), so the dropdown and the KB panel list commands
over the pager output.

`LineTracker` already latches a `passthrough` flag after 2 s of newline-bearing
output with no prompt match, but the suggestion path never read it. The flag is
also only armed when the platform defines `prompt_patterns`; `linux-bash` ships
`{}`, so it can never arm there and every interactive program on bash was
uncovered.

The escape hatch matters because any signature can appear in ordinary output
(`--More--` printed by a command, a line that is exactly `:`).

## Options considered

- **Scan escape sequences for the alternate screen (`ESC[?1049h/l`, `?1047`,
  `?47`).** Rejected: xterm already parses those sequences and owns the
  authoritative state. A second parser needs a split-chunk carry and can drift
  from what the buffer actually shows.
- **Read `terminal.modes.showCursor`.** Rejected: the mode exists on xterm
  master but not in the pinned 6.0.0 typings.
- **Use `mouseTrackingMode` / `applicationCursorKeysMode`.** Rejected: weaker
  heuristics. Shells enable bracket paste, and `less` can run without the
  alternate screen.
- **Match pager footers on the raw output chunk.** Rejected: devices erase
  `--More--` with backspaces between pages and repaint the line; the chunk is
  not the line the user sees.
- **Rely only on the 2 s passthrough.** Rejected: it is slow enough to show a
  suggestion before the user presses Space, and it never arms on a platform
  with no prompt patterns.
- **Escape hatch: out of scope, or a mouse-only controls-menu row.** Rejected:
  a wrong detection would need a session reconnect or an unrelated setting
  toggle. A registry shortcut is keyboard-first and rebindable.

## Decision

Full-screen state comes from xterm: subscribe to `terminal.buffer.onBufferChange`
and push `buffer.active.type === "alternate"` into
`LineTracker.setFullScreenActive()`. The flag is seeded once when a session
loads. Entering suppresses suggestions; leaving clears them and resets the
shadow buffer through the ordinary prompt path, so bash recovers without a
prompt pattern.

Pager state comes from rendered lines, not the raw chunk. A debounced
`terminal.onWriteParsed` sampler reads the cursor row and the last three
viewport rows with `buffer.active.getLine(y).translateToString()` and matches
`--More--` (Cisco IOS-XE, NX-OS, F5 tmsh, GNU more, with an optional percent),
Junos `---(more)---` / `---(more 53%)---`, `(END)`, or a line that is exactly
`:`. The alternate buffer has no scrollback, so the sampler is used for the
footer only.

The gate is `pager || fullScreen || (patterns exist && passthrough)`.
`debounceSuggestionQuery`, `refresh`, `showSuggestions` and the echo re-sync
consult it. On the rising edge the controller cancels a pending query, hides
ghost text and the dropdown, and returns the KB panel to its placeholder. No
keystroke routing changes, so Space, Enter, Tab and Ctrl+W still reach the
remote exactly once.

A prompt match clears pager and passthrough suppression. Full-screen
suppression is cleared only by xterm's alternate-buffer leave (or the escape
hatch): a prompt-shaped line printed inside the program must not end it, and no
buffer-change event would restore it. At the idle tick a platform with no
prompt patterns clears a pager when the line is the learned prompt or a
conventional standalone shell prompt, and the clear goes through
`detectNormalPrompt` so the shadow buffer is reset rather than matched as a
command. Session load/reset clears every flag. A secret prompt that arrives
before an alternate-buffer exit keeps ownership of the next keystrokes; the
exit does not clear it.

The escape hatch is a registry shortcut: terminal-scope **Resume suggestions**,
default `Mod+Shift+S`, rebindable in Settings and listed in the help modal. It
swallows only its own chord and sets a manual override rather than discarding
the native buffer state, so the program's exit still resets program input. It
keeps the shadow buffer (a false positive must not discard the user's line) and
is not sticky: the next pager or full-screen context clears the override and
re-arms.

## Consequences

- Easier: full-screen detection is chunk-safe and matches every DECSET variant
  xterm supports, on every platform including bash. Pager detection sees the
  line after erases and repaints.
- Harder: footer detection is best-effort by design. It needs the footer to be
  visible in the viewport, and a command that prints a line exactly `:` or
  `(END)` can arm it; the prompt clear and the shortcut are the recovery paths.
  A custom bash prompt that is neither learned nor conventional needs the
  shortcut until a prompt is learned.
- Rules out: escape-sequence scanning for the alternate screen, cursor-mode
  heuristics, and raw-chunk footer matching.
- Documentation: spec 02 records the native-event model, spec 05 the bash and
  suppression behaviour, specs 07/11 the shortcut. The mock host's `top` burst
  now emits real alternate-screen sequences, and a `pager` command stops at a
  rendered `--More--`.
- Tests: `interactive-detection.test.ts` covers the footer families;
  `line-tracker.test.ts` covers the setter transitions and bash clear;
  `suggestion-controller.test.ts` proves Space/Enter reach the remote once and
  all three surfaces stay hidden; the smoke scenario exercises
  `onBufferChange` and the rendered footer end to end.
