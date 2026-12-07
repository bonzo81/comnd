/**
 * Shadow Buffer — mirrors user input for suggestion matching
 * Does NOT control terminal echo. Observes keystrokes only.
 */

/** Suggestion queries are suppressed above this length (pastes, floods). */
export const MAX_SHADOW_LEN = 128;

export class ShadowBuffer {
  private buffer = "";
  private onUpdate: (content: string) => void;

  constructor(onUpdate: (content: string) => void) {
    this.onUpdate = onUpdate;
  }

  /** Add a printable character */
  append(char: string) {
    this.buffer += char;
    this.onUpdate(this.buffer);
  }

  /** Handle backspace */
  backspace() {
    if (this.buffer.length > 0) {
      this.buffer = this.buffer.slice(0, -1);
      this.onUpdate(this.buffer);
    }
  }

  /** Reset on Enter or new prompt detected */
  reset() {
    this.buffer = "";
    this.onUpdate(this.buffer);
  }

  /**
   * Replace content without firing the update callback. An accept leaves the
   * line on the remote; the widgets are closing, so the next keystroke must be
   * what re-queries for that line.
   */
  setContentQuietly(text: string) {
    this.buffer = text;
  }

  /** Set buffer from external source (echo re-sync); fires only on change */
  setContent(text: string) {
    if (this.buffer === text) return;
    this.buffer = text;
    this.onUpdate(this.buffer);
  }

  /**
   * Append a paste verbatim, line breaks included, with one update for the
   * whole chunk. The remote receives exactly these bytes, so the mirror must
   * keep them (ADR-031).
   */
  appendText(text: string) {
    if (!text) return;
    this.buffer += text;
    this.onUpdate(this.buffer);
  }

  /** Append every printable char of a string (test convenience). */
  appendAll(text: string) {
    for (const ch of text) {
      if (ch.charCodeAt(0) >= 32) this.append(ch);
    }
  }

  /** Get current buffer contents */
  get content(): string {
    return this.buffer;
  }
}
