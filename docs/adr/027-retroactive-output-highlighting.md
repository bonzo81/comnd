# 027. Retroactive output highlighting uses buffer decorations, not a buffer rewrite

Date: 2026-12-02
Status: Proposed

## Context

Output highlighting (`src/lib/output-highlighter.ts`) only transforms output as it arrives. The
caller in `src/components/terminal-view.ts` gates the transform on the feature flag, on
`receivingOutput`, and on not being in passthrough. Output already on screen stays plain, so
enabling the toggle mid-investigation appears to do nothing until the device prints again
(issue #256).

`docs/plans/014-plan-terminal-output-highlighting.md` records its library research as: no highlight
addon exists, and `registerDecoration` "renders overlay DOM elements, not inline cell recoloring".
That conclusion is right for the text attributes and wrong for colour.

What xterm 6 actually offers (verified against the 6.0.0 typings and source):

- `IBufferLine` is read-only — `getCell()` and `translateToString()` only. There is no way to set a
  cell's characters or SGR attributes.
- `IDecorationOptions` accepts `foregroundColor` and `backgroundColor` (`#RRGGBB`), `x`, `width` and
  `layer`. `DecorationService.getDecorationsAtCell()` treats `x` as a 0-based cell column and
  `width` as a cell count.
- `DomRendererRowFactory` applies `decoration.foregroundColorRGB` and `backgroundColorRGB` as cell
  colour overrides. This app does not load `@xterm/addon-webgl`, so the DOM renderer is what paints.
- `CoreBrowserTerminal.registerMarker(offset)` resolves to `buffer.addMarker(ybase + y + offset)`,
  so a negative offset reaches a scrollback line. Markers and their decorations are disposed when
  the line they track is trimmed.
- Registering a decoration requests a full redraw; `RenderService` coalesces those through its
  render debouncer. xterm's own source comment says decorations "should be used sparingly".
- Decorations are marked EXPERIMENTAL and need `allowProposedApi`, which `buildTerminalOptions()`
  already sets.

The timestamp gutter (`src/lib/timestamps.ts`) already uses markers and decorations, so the
mechanism is familiar in this codebase.

## Options

- **Forward-only (today).** Cheapest. Rejected: the reported defect — the feature looks broken when
  enabled mid-investigation, which is exactly when the user wants to read the output.
- **Rewrite the buffer: read every cell, reset the terminal, re-emit it with the recent window**
  **transformed.** Cost: reconstructing cells to keep device colours, plus restoring the prompt,
  cursor, selection, scroll position and the timestamp/search decorations a reset invalidates.
  Unbounded unless the whole buffer is rebuilt, and it rewrites history the user did not ask to
  change.
- **Rewrite only the visible screen.** Cost: scrolling up immediately shows plain text, which is one
  of the alternatives the issue rejected.
- **Markers + decorations over a bottom-anchored window.** Cost: an experimental API whose decoration
  count scales with matches; no decoration equivalent for bold; a second, hex colour table must stay
  in step with the ANSI one.
- **Decorate the entire buffer.** Cost: unbounded decoration count, which xterm's own "used
  sparingly" comment warns against, and the issue's rejected "highlight everything" outcome.

## Decision

Highlight the recent scrollback with markers and decorations, not a buffer rewrite.

On the off -> on transition of `comnd:output-highlight` only, a session builds a bottom-anchored
window of the last 2,000 buffer rows or roughly 200 KB of text, whichever is smaller, and registers
one 0-based-column decoration per rule match on that window, with `layer: "top"`. Colours come from
hex equivalents of the same 256-colour indexes `highlight-palette.ts` already uses, so retroactively
highlighted text matches output highlighted on arrival. The span/overlap matcher is extracted from
`OutputHighlighter` and shared by both paths.

The pass skips the cursor's current row, skips the alternate buffer and passthrough, and skips any
logical line whose cells already carry a non-default foreground or background — the cell-level
equivalent of the forward path's "device already coloured it" test. The retro pass runs only on the
off -> on transition; the forward path runs one decoration pass per output chunk while the feature is
on. Turning the feature off disposes every decoration (forward and retro). The buffer is never
rewritten, so the prompt, cursor, scroll position and device colours stay as they are.

Amended 2026-12-04: after issue #283, the forward path no longer bakes ANSI into the forwarded
bytes. Both paths paint with `foregroundColor` decorations, and disabling disposes every decoration;
the earlier "disabling neither removes nor redistributes existing decorations" clause is superseded.
The live-decoration count is capped at `MAX_LIVE_DECORATIONS` (4,000), oldest evicted first, because
forward paint accumulates as output arrives.

Wrapped rows are joined into their logical line before matching and split back into per-row
decorations, so a token split at a wrap point is still coloured. Each decoration re-checks its
source cells when it paints and disposes itself if the text changed, because overwriting cells does
not dispose their marker. A column reflow invalidates the character anchors: the retro decorations
are dropped after a short debounce and re-applied to the reflowed window while the feature is on.
A pass deferred for a hidden tab is cancelled if the feature is disabled before that tab is shown.

Scope is per session: the active session applies the window immediately, and another open session
applies it lazily when it is next shown. A session opened after the toggle was enabled has no earlier
output to highlight.

The `bold` rule (`^[A-Z][A-Z ]+$`) has no decoration equivalent, so it was removed from the rule
sets and `matchLine` also drops any bold rule. Skipping the span after matching was not enough:
the rule ran at priority 5, claimed the whole uppercase line, and starved the red and orange rules,
leaving `ERROR` or `WARNING` completely plain.

## Consequences

- Easier: text, prompt, cursor, scroll position, device colours, selection and the timestamp/search
  decorations are untouched, because nothing is rewritten. The toggle is reversible: disposing the
  decorations leaves the stored cells plain. Work is bounded by the cap, and decorations disappear
  with their lines as scrollback trims.
- Harder: decorations are experimental and their count scales with matches, so the cap is the
  performance guard, not a nicety. A released decoration disposes its marker too, because xterm
  disposes a decoration when its marker goes but not the reverse; otherwise the cap would bound
  decorations while markers and their buffer listeners kept growing. Re-enabling must recognise
  decorations it already applied rather than stacking duplicates, and a match that grows over a
  decoration already on screen replaces it, since a decoration's width is fixed at registration.
- Harder: a cell-level check skips a line the device coloured, and it also drops the highlights on
  that line: the device has repainted those cells, and validation only compares characters, so an
  unchanged-text recolour would otherwise hide the device's colour behind ours. The same sweep runs
  for a chunk the paint pass skipped (burst fallback, passthrough, no rules), because the device
  recolours rows whether or not we paint them.
- Harder: the forward pass needs the row an output chunk starts on. A saved row goes stale when
  scrollback is full and rows are trimmed, and when a column reflow renumbers them, so the start is
  a marker re-registered after each parsed write: markers follow their line through trim, insert,
  delete and reflow.
- Harder: the forward pass cannot tell an echoed command row from device output. It skips the row a
  chunk's leading newline terminated, and it skips the row a chunk merely appended to (the row is
  longer than the chunk's first segment), which is how a coalesced echo stays plain. A match
  completed only when a later chunk supplies the newline therefore stays plain until a retro pass
  repaints it, which is the gap the ANSI transform had. Colouring echo was the alternative and is
  out of scope.
- Harder: the forward pass reads the buffer back after each write and registers a decoration per
  match instead of splicing bytes. The burst fallback (500 lines in 1,000 ms, counted by line rather
  than by chunk, 500 ms cooldown) and the live-decoration cap bound that cost.
- Harder: forward paint is disposable state, so it is lost when the feature is turned off, and a
  column reflow resets every decoration and re-applies only the retro window — output older than the
  window stays plain. That is the price of not baking colour into the buffer.
- Harder: highlighting is a paint-time override, not text state. Copying text still yields plain
  characters, exactly as the ANSI path did, but a future export that reads cells will see the
  original colours.
- Rules out: in-place cell recolouring, full-buffer highlighting, and any reset/rewrite/replay
  approach (including `@xterm/addon-serialize` round-tripping) for this feature.
- Known gap: the issue describes a "redraw" that restores the prompt line and cursor. The decoration
  mechanism needs no redraw, so those requirements are satisfied trivially rather than implemented.
- Documentation: plan 014's library-research, forward-flow and toggle-off statements now describe
  the decoration paint on both paths.
- Revisit when xterm exposes a writable buffer line, if the app adopts the WebGL addon (verify
  decoration colour rendering there first), or if real sessions need the cap as a setting.

## Related

- `docs/plans/014-plan-terminal-output-highlighting.md` — forward path, rule sets, palette rationale.
- Issue #256 — the reported behaviour and the cap values.
- `src/lib/timestamps.ts` — the existing marker + decoration user.
