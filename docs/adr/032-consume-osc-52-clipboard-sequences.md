# 032. Consume OSC 52 so a remote cannot write the clipboard

Date: 2026-12-07

Status: Proposed

## Context

OSC 52 (`ESC ] 52 ; c ; <base64> ST`) asks the terminal that receives it to
write to the clipboard. Every program on the far end of an SSH session can
emit it: a `cat`ed file, a login script, a crafted hostname in a prompt. A
terminal that honours the sequence replaces the user's clipboard with text the
remote chose, with no prompt and no visible sign. The read/query form
(`ESC ] 52 ; c ; ? ST`) asks the terminal to send the clipboard back, which is
the same trust problem in reverse.

Comnd registers no OSC 52 handler, and the pinned xterm.js build does not
implement it, so remote output is discarded today. That protection rests on a
library default the repository neither states, tests nor pins. An xterm
upgrade, a clipboard addon, or a later "copy from terminal" feature could honour
the sequence with no review of the behaviour. The only clipboard writes Comnd
makes are user-initiated: `copySelection` and the auto-copy-on-select path in
`src/components/terminal-view.ts`.

## Options considered

- **Rely on xterm's default and document it.** Rejected: an untested dependency
  on library behaviour, invisible in the code that depends on it.
- **Turn it off with a terminal option.** Rejected: the pinned xterm version
  has no such option.
- **Consume it and notify.** Rejected: a device that probes produces noise the
  user cannot act on.
- **Consume the sequence unconditionally and silently.** Chosen.

## Decision

Every terminal registers `terminal.parser.registerOscHandler(52, () => true)`
after its addons load (`src/lib/osc52.ts`, called from `initTerminal`).
Returning `true` marks the sequence handled, so xterm neither acts on it nor
forwards it to a clipboard backend an addon or future code might install.

xterm probes the OSC handlers for one identifier newest-first and stops at the
first that returns `true`. Registering last therefore makes the guard the first
handler probed, so an addon's handler never sees the sequence. The ordering is
a load-path rule the code cannot enforce through xterm's public API: no addon
or later feature may register a handler for identifier 52 after the guard. A
test registers a handler before the guard and proves it is suppressed, a
control proves the same handler would receive the sequence without the guard,
and a third test pins xterm's newest-first order so a change in dispatch order
fails the suite.

The handler covers the write form and the read/query form. The block is silent:
no toast, no log line, no UI. Clipboard writes stay limited to user actions,
and a test creates a terminal with the handler registered, feeds
`\x1b]52;c;SGVsbG8=\x07`, and asserts no clipboard write occurred.

## Consequences

- Easier: the no-remote-clipboard-write property is stated in code and tested,
  so an xterm upgrade or a new clipboard addon cannot silently remove it.
- Harder: the guard's position in the load path matters. An addon or feature
  that registers OSC 52 after `consumeOsc52` would run first and defeat the
  guard, so that rule needs review whenever terminal setup changes.
- Rules out: remote-driven clipboard writes and clipboard reads for any future
  feature that would otherwise rely on OSC 52. Such a feature must not
  reintroduce the sequence and needs its own review.
- Not addressed: clipboard reads initiated by the user (`Ctrl+V` /
  `pasteClipboard`) remain user actions and are unchanged.
