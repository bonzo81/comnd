/**
 * Forward output-highlight gate.
 *
 * Output highlighting no longer rewrites the byte stream: both the forward and
 * retro passes paint spans with buffer decorations (see retro-highlight.ts), so
 * turning the feature off can dispose every highlight. This module keeps the
 * one decision the forward path still owns: whether a chunk should be painted,
 * including the burst-rate fallback that leaves large dumps plain.
 *
 * Gating is enforced by the CALLER (terminal-view.ts):
 *   - Only active for real output (command output, not echo)
 *   - Only active when tracker.isPassthrough === false (not vi/more/top)
 *   - Only active when the feature flag is on
 *   - Only active when outputHighlighter !== null
 *
 * See docs/plans/014-plan-terminal-output-highlighting.md and
 * docs/adr/027-retroactive-output-highlighting.md.
 */

import { HighlightRule, rulesForPlatform } from "./highlight-rules";

const BURST_LINE_THRESHOLD = 500;
const BURST_WINDOW_MS = 1000;
const BURST_COOLDOWN_MS = 500;

export class OutputHighlighter {
  private rules: HighlightRule[] = [];
  private burstMode = false;
  private lineCount = 0;
  private windowStart = 0;
  private lastBurstLine = 0;
  /** A previous chunk ended mid-line, so this chunk continues that line. */
  private partialLine = false;

  constructor(platform: string) {
    this.setPlatform(platform);
  }

  /** Update platform rules (e.g. on reconnect to a different host type). */
  setPlatform(platform: string): void {
    this.rules = rulesForPlatform(platform);
    this.burstMode = false;
    this.lineCount = 0;
    this.partialLine = false;
  }

  /**
   * Whether a chunk of output should be painted. Large dumps pass through
   * undecorated while the line rate stays above the threshold; the flag clears
   * after a quiet window.
   */
  shouldDecorate(text: string): boolean {
    if (this.rules.length === 0) return false;

    const now = Date.now();
    if (now - this.windowStart > BURST_WINDOW_MS) {
      this.windowStart = now;
      this.lineCount = 0;
      if (this.burstMode && now - this.lastBurstLine > BURST_COOLDOWN_MS) {
        this.burstMode = false;
      }
    }
    this.lineCount += this.countLines(text);
    if (this.lineCount > BURST_LINE_THRESHOLD) {
      this.burstMode = true;
      this.lastBurstLine = now;
    }
    return !this.burstMode;
  }

  /**
   * Lines this chunk adds. Counting chunk segments would double every line the
   * device terminates, so a stream of single-line chunks would trip the burst
   * threshold at half the line count the threshold is named for.
   */
  private countLines(text: string): number {
    let breaks = 0;
    for (const char of text) {
      if (char === "\n") breaks++;
    }
    // The first break completes a line an earlier chunk started.
    const completed = this.partialLine && breaks > 0 ? breaks - 1 : breaks;

    const unterminated = text.length > 0 && !text.endsWith("\n");
    // An unterminated tail opens a line unless it merely extends the one an
    // earlier chunk left open.
    const opensLine = unterminated && (breaks > 0 || !this.partialLine);
    this.partialLine = unterminated;
    return completed + (opensLine ? 1 : 0);
  }
}
