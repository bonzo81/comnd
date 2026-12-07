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
