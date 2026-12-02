/**
 * Output Highlighter — line-buffered transform that injects ANSI color codes
 * into streamed command output for network/Unix contexts.
 *
 * Pipeline: SSH output text → [transform] → string with injected ANSI → xterm
 *
 * Gating is enforced by the CALLER (terminal-view.ts):
 *   - Only active when receivingOutput === true (command output, not echo)
 *   - Only active when tracker.isPassthrough === false (not vi/more/top)
 *   - Only active when feature flag is on
 *   - Only active when outputHighlighter !== null
 *
 * This module is purely the transform. It does NOT decide WHEN to run.
 *
 * See docs/plans/plan-terminal-output-highlighting.md.
 */

import { HighlightRule, rulesForPlatform } from "./highlight-rules";
import { ANSI_CODES, ANSI_RESET } from "./highlight-palette";
import { matchLine } from "./highlight-spans";

const ANSI_DETECT = /\x1b\[/;
const BURST_LINE_THRESHOLD = 500;
const BURST_WINDOW_MS = 1000;
const BURST_COOLDOWN_MS = 500;

export class OutputHighlighter {
  private rules: HighlightRule[] = [];
  private lineBuffer = "";
  private burstMode = false;
  private lineCount = 0;
  private windowStart = 0;
  private lastBurstLine = 0;

  constructor(platform: string) {
    this.setPlatform(platform);
  }

  /** Update platform rules (e.g. on reconnect to a different host type). */
  setPlatform(platform: string): void {
    this.rules = rulesForPlatform(platform);
    this.lineBuffer = "";
  }

  /**
   * Transform a chunk of output text. Splits on newlines and applies rules
   * to each line (including the trailing partial line). Returns a string
   * (possibly with injected ANSI) to write to xterm.
   */
  transform(text: string): string {
    if (this.rules.length === 0) return text;

    this.lineBuffer += text;
    const lines = this.lineBuffer.split("\n");
    this.lineBuffer = "";

    let out = "";
    for (let i = 0; i < lines.length; i++) {
      if (i > 0) out += "\n";
      if (lines[i]) out += this.transformLine(lines[i]);
    }
    return out;
  }

  private transformLine(line: string): string {
    // Skip lines with existing ANSI — device already colored it
    if (ANSI_DETECT.test(line)) return line;

    // Burst-rate fallback — pass through during large dumps
    const now = Date.now();
    if (now - this.windowStart > BURST_WINDOW_MS) {
      this.windowStart = now;
      this.lineCount = 0;
      if (this.burstMode && now - this.lastBurstLine > BURST_COOLDOWN_MS) {
        this.burstMode = false;
      }
    }
    this.lineCount++;
    if (this.lineCount > BURST_LINE_THRESHOLD) {
      this.burstMode = true;
      this.lastBurstLine = now;
    }
    if (this.burstMode) return line;

    // Apply rules, tracking claimed spans to avoid overlap (first rule wins)
    const spans = matchLine(line, this.rules);
    if (spans.length === 0) return line;

    // Build output by splicing ANSI codes around matched spans
    let result = "";
    let pos = 0;
    for (const span of spans) {
      result += line.substring(pos, span.start);
      result += `\x1b[${ANSI_CODES[span.color]}m`;
      result += line.substring(span.start, span.start + span.length);
      result += ANSI_RESET;
      pos = span.start + span.length;
    }
    result += line.substring(pos);
    return result;
  }
}
