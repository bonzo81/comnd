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
