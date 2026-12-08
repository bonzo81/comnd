/**
 * Paste gate decision — one check for every paste route (ADR-031).
 *
 * The test runs once, on the clipboard text. The confirmation modal's edited
 * text is never re-checked: the user has already seen it, and re-testing would
 * trap them in a loop.
 */

export type PasteDecision = "direct" | "confirm";

/** Any CR or LF opens the confirmation modal; single-line text passes through. */
export function decidePaste(text: string): PasteDecision {
  return /[\r\n]/.test(text) ? "confirm" : "direct";
}

/**
 * The bytes a paste puts on the wire. xterm frames every paste while the
 * remote has bracketed-paste mode enabled; the shadow buffer always mirrors
 * the unframed text.
 */
export function framePaste(text: string, bracketed: boolean): string {
  return bracketed ? `\x1b[200~${text}\x1b[201~` : text;
}
