/**
 * Retroactive output highlighting — colours the recent scrollback when the
 * feature is switched on.
 *
 * The buffer itself is read-only (IBufferLine exposes no setter), so nothing
 * here rewrites, clears or resets the terminal. Instead each rule match on the
 * recent window gets a marker plus a decoration whose foregroundColor the DOM
 * renderer applies as a cell colour override. Text, prompt, cursor, scroll
 * position and device colours are untouched.
 *
 * See docs/plans/014-plan-terminal-output-highlighting.md and
 * docs/adr/027-retroactive-output-highlighting.md.
 */

import type { IBuffer, IBufferCell, IBufferLine, IDecoration, Terminal } from "@xterm/xterm";
import { DECORATION_COLORS, type DecorationColor } from "./highlight-palette";
import type { HighlightRule } from "./highlight-rules";
import { matchLine } from "./highlight-spans";

/** Bottom-anchored window caps, whichever binds first. */
export const RETRO_WINDOW_MAX_LINES = 2_000;
/** ~200 KB of text. Counted in characters; ASCII output is one byte per char. */
export const RETRO_WINDOW_MAX_CHARS = 200 * 1024;

// Handles are compacted lazily; a trim-heavy session should not grow the live
// array without bound between passes.
const COMPACT_AFTER_DISPOSALS = 512;

export interface RetroWindow {
  /** First row to consider, inclusive. */
  start: number;
  /** Row after the last to consider (the cursor row), exclusive. */
  end: number;
}

export interface PlannerLine {
  readonly isWrapped: boolean;
  translateToString(trimRight?: boolean, startColumn?: number, endColumn?: number): string;
}

export interface PlannerBuffer {
  readonly length: number;
  getLine(y: number): PlannerLine | undefined;
}

export type RetroTerminal = Pick<
  Terminal,
  "buffer" | "cols" | "rows" | "registerMarker" | "registerDecoration"
>;

interface Segment {
  row: number;
  line: IBufferLine;
  text: string;
  /** Offset of this segment's first character in the logical line. */
  offset: number;
}

interface LogicalLine {
  text: string;
  segments: Segment[];
}

interface DecorationRecord {
  x: number;
  width: number;
  expected: string;
}

/**
 * Plan a bottom-anchored window that ends above the cursor row (the prompt or
 * input line) and includes whole rows until either cap binds.
 */
export function planRetroWindow(
  buffer: PlannerBuffer,
  cursorRow: number,
  maxLines = RETRO_WINDOW_MAX_LINES,
  maxChars = RETRO_WINDOW_MAX_CHARS,
): RetroWindow {
  const end = Math.max(0, Math.min(cursorRow, buffer.length));
  let start = Math.max(0, end - maxLines);
  let chars = 0;

  for (let y = end - 1; y >= start; y--) {
    const line = buffer.getLine(y);
    if (!line) continue;
    const length = line.translateToString(true).length;
    if (chars + length > maxChars) {
      start = y + 1;
      break;
    }
    chars += length;
  }

  return { start, end };
}

function lineHasDeviceColor(line: IBufferLine, scratch: IBufferCell): boolean {
  for (let x = 0; x < line.length; x++) {
    const cell = line.getCell(x, scratch);
    if (!cell) continue;
    if (!cell.isFgDefault() || !cell.isBgDefault()) return true;
  }
  return false;
}

/**
 * Map a character span (UTF-16 offsets into translateToString) to a 0-based
 * cell column and a width in cells. Wide characters occupy two cells and the
 * cell after them has width 0, so a 1:1 offset map would be wrong.
 */
function charSpanToCells(
  line: IBufferLine,
  start: number,
  length: number,
  scratch: IBufferCell,
): { x: number; width: number } | null {
  if (length <= 0) return null;
  const end = start + length;
  let charIndex = 0;
  let startCell = -1;
  let endCell = -1;

  for (let x = 0; x < line.length; x++) {
    const cell = line.getCell(x, scratch);
    if (!cell) break;
    const width = cell.getWidth();
    if (width === 0) continue; // second half of a wide character

    const chars = cell.getChars();
    const cellChars = chars.length || 1; // empty cells render as a space
    if (startCell < 0 && start < charIndex + cellChars) startCell = x;
    charIndex += cellChars;
    if (startCell >= 0 && charIndex >= end) {
      endCell = x + width;
      break;
    }
  }

  if (startCell < 0 || endCell <= startCell) return null;
  return { x: startCell, width: endCell - startCell };
}

/**
 * Group buffer rows into logical lines so a rule sees the same text the
 * forward path sees. A line that xterm wrapped is one logical line; matching it
 * row by row would miss a token split at the wrap point.
 */
function buildLogicalLines(
  buffer: Pick<IBuffer, "length" | "getLine">,
  start: number,
  end: number,
  cols: number,
): LogicalLine[] {
  const lines: LogicalLine[] = [];
  let row = start;

  while (row < end) {
    const segments: Segment[] = [];
    let text = "";
    let current = row;

    for (;;) {
      const line = buffer.getLine(current);
      if (!line) break;

      const next = current + 1;
      const continues = next < end && (buffer.getLine(next)?.isWrapped ?? false);
      // Keep the full cell width on a row that continues below, so character
      // offsets line up across the wrap; trim the final row's terminal padding.
      const segmentText = continues
        ? line.translateToString(false, 0, cols)
        : line.translateToString(true);

      segments.push({ row: current, line, text: segmentText, offset: text.length });
      text += segmentText;
      current = next;
      if (!continues) break;
    }

    lines.push({ text, segments });
    row = current;
  }

  return lines;
}

export class RetroHighlighter {
  private decorations: IDecoration[] = [];
  private disposedCount = 0;

  constructor(private readonly terminal: RetroTerminal) {}

  /**
   * Decorate the recent window. Returns the number of spans registered.
   * Calling this again skips rows that already have a live decoration, so
   * repeated off -> on does not stack duplicates.
   */
  apply(rules: readonly HighlightRule[]): number {
    if (rules.length === 0) return 0;

    const buffer = this.terminal.buffer.active;
    if (buffer.type === "alternate") return 0;

    this.compact();

    const cursorRow = buffer.baseY + buffer.cursorY;
    const range = planRetroWindow(buffer, cursorRow);
    if (range.end <= range.start) return 0;

    const covered = this.coveredRows();
    const scratch = buffer.getNullCell();
    let registered = 0;

    for (const logical of buildLogicalLines(buffer, range.start, range.end, this.terminal.cols)) {
      if (!logical.text) continue;
      // The forward path skips a whole logical line the device coloured; do the
      // same when any of its rows carries a non-default colour.
      if (logical.segments.some((segment) => lineHasDeviceColor(segment.line, scratch))) {
        continue;
      }

      for (const span of matchLine(logical.text, rules)) {
        // Decorations cannot bold text; the retro pass skips the rule instead
        // of inventing an approximation.
        if (span.color === "bold") continue;

        const spanEnd = span.start + span.length;
        for (const segment of logical.segments) {
          if (covered.has(segment.row)) continue;

          const segmentEnd = segment.offset + segment.text.length;
          const from = Math.max(span.start, segment.offset);
          const to = Math.min(spanEnd, segmentEnd);
          if (to <= from) continue;

          const cells = charSpanToCells(segment.line, from - segment.offset, to - from, scratch);
          if (!cells) continue;
          if (
            this.register(
              segment.row,
              cursorRow,
              cells,
              span.color,
              logical.text.substring(from, to),
            )
          ) {
            registered++;
          }
        }
      }
    }

    return registered;
  }

  /** True when at least one retro decoration is still live. */
  hasDecorations(): boolean {
    return this.decorations.some(
      (decoration) => !decoration.isDisposed && !decoration.marker.isDisposed,
    );
  }

  /** Drop every retro decoration, e.g. before re-applying after a reflow. */
  reset(): void {
    for (const decoration of this.decorations) {
      if (!decoration.isDisposed) decoration.dispose();
    }
    this.decorations = [];
    this.disposedCount = 0;
  }

  dispose(): void {
    this.reset();
  }

  private register(
    row: number,
    cursorRow: number,
    cells: { x: number; width: number },
    color: DecorationColor,
    expected: string,
  ): boolean {
    const marker = this.terminal.registerMarker(row - cursorRow);
    if (marker.isDisposed) {
      marker.dispose();
      return false;
    }

    const decoration = this.terminal.registerDecoration({
      marker,
      x: cells.x,
      width: cells.width,
      layer: "top",
      foregroundColor: DECORATION_COLORS[color],
    });
    if (!decoration) {
      marker.dispose();
      return false;
    }

    const record: DecorationRecord = { x: cells.x, width: cells.width, expected };
    // Overwriting cells does not dispose their marker, so re-check the source
    // text whenever the decoration paints and drop it if the cells changed.
    decoration.onRender(() => this.validate(decoration, record));
    decoration.onDispose(() => {
      this.disposedCount++;
      if (this.disposedCount >= COMPACT_AFTER_DISPOSALS) this.compact();
    });
    this.decorations.push(decoration);
    return true;
  }

  private validate(decoration: IDecoration, record: DecorationRecord): void {
    if (decoration.isDisposed) return;

    const buffer = this.terminal.buffer.active;
    if (buffer.type === "alternate") return;

    const line = decoration.marker.line;
    // onRender also fires for decorations that are scrolled out; validating
    // those on every frame would be wasted work, and they are checked when
    // they come back into view.
    if (line < buffer.viewportY || line >= buffer.viewportY + this.terminal.rows) return;

    const bufferLine = buffer.getLine(line);
    if (!bufferLine) {
      decoration.dispose();
      return;
    }
    const actual = bufferLine.translateToString(false, record.x, record.x + record.width);
    if (actual !== record.expected) decoration.dispose();
  }

  private coveredRows(): Set<number> {
    const covered = new Set<number>();
    for (const decoration of this.decorations) {
      if (decoration.isDisposed || decoration.marker.isDisposed) continue;
      if (decoration.marker.line >= 0) covered.add(decoration.marker.line);
    }
    return covered;
  }

  private compact(): void {
    if (this.decorations.length === 0) {
      this.disposedCount = 0;
      return;
    }
    const live: IDecoration[] = [];
    for (const decoration of this.decorations) {
      if (!decoration.isDisposed && !decoration.marker.isDisposed) live.push(decoration);
    }
    this.decorations = live;
    this.disposedCount = 0;
  }
}

/**
 * Per-session trigger. A pass runs only on the off -> on transition, and only
 * when the session is the shown tab; otherwise it stays pending until the tab
 * is next shown. Turning the feature off is a no-op — existing decorations
 * stay in place.
 */
export class RetroHighlightScheduler {
  private wasEnabled: boolean;
  private shown = false;
  private pending = false;

  constructor(
    private readonly apply: () => void,
    initialEnabled: boolean,
  ) {
    this.wasEnabled = initialEnabled;
  }

  setShown(shown: boolean): void {
    this.shown = shown;
    if (shown && this.pending) {
      this.pending = false;
      this.apply();
    }
  }

  onToggle(enabled: boolean): void {
    if (!enabled) {
      this.wasEnabled = false;
      this.pending = false;
      return;
    }

    if (this.wasEnabled) return;
    this.wasEnabled = true;

    if (this.shown) this.apply();
    else this.pending = true;
  }

  dispose(): void {
    this.pending = false;
  }
}
