/**
 * Interactive-program detection signatures.
 *
 * Only the pager footer is a text signature. Full-screen state is not inferred
 * here: xterm's alternate-buffer events are authoritative (see
 * `TerminalView.initTerminal`), so a program that switches buffers is detected
 * without scanning escape sequences.
 *
 * A footer is matched against a rendered terminal line, not the raw output
 * chunk, because the device may erase it with backspaces or repaint it before
 * the line is sampled. See `docs/adr/029-interactive-program-suggestion-suppression.md`.
 */

/** Wait-for-key footers used by the target platforms and their local pagers. */
const PAGER_FOOTERS: ReadonlyArray<RegExp> = [
  // Cisco IOS-XE, NX-OS and F5 tmsh: `--More--`. GNU more appends a percent.
  /^--\s*more\s*--(?:\s*\(\d+%\))?$/i,
  // Juniper Junos: `---(more)---`, `---(more 53%)---`.
  /^-{3}\(more(?:\s+\d+%)?\)-{3}$/i,
  // less / more end-of-file prompt.
  /^\(end\)$/i,
  // less command prompt, drawn as a bare colon (the standout SGR is stripped
  // by the time the line is read from the buffer).
  /^:$/,
];

/** True when a rendered line is a pager's wait-for-key footer. */
export function isPagerFooter(line: string): boolean {
  const text = line.trim();
  if (!text) return false;
  return PAGER_FOOTERS.some((pattern) => pattern.test(text));
}

/**
 * Whether a pager still owns the cursor. `cursorLine` is the rendered line at
 * the cursor; `nearestNonEmptyAbove` is the closest non-blank line above it,
 * or null when there is none. A footer counts only when the cursor is on it,
 * or when the cursor row is blank and the footer is the nearest non-blank row
 * above. A footer above a non-blank cursor line (a returned prompt or the next
 * page) is stale and must not re-arm suppression.
 */
export function isLivePagerFooter(cursorLine: string, nearestNonEmptyAbove: string | null): boolean {
  if (isPagerFooter(cursorLine)) return true;
  if (cursorLine.trim() !== "") return false;
  return nearestNonEmptyAbove !== null && isPagerFooter(nearestNonEmptyAbove);
}
