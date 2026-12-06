/**
 * Output-highlight decoration painter — colours matchable output with xterm
 * decorations so the feature can be reversed by disposing them.
 *
 * Both paths use this module:
 *   - the retro pass paints the recent scrollback on the off -> on transition
 *   - the forward pass paints the rows an output chunk just wrote
 *
 * The buffer itself is read-only (IBufferLine exposes no setter), so nothing
 * here rewrites, clears or resets the terminal. Each rule match gets a marker
 * plus a decoration whose foregroundColor the DOM renderer applies as a cell
 * colour override. Text, prompt, cursor, scroll position and device colours
 * are untouched, and turning the feature off disposes every decoration.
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

/** Hard cap on live decorations across both paint paths. */
export const MAX_LIVE_DECORATIONS = 4_000;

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
  color: DecorationColor;
}

interface DecorationEntry {
  decoration: IDecoration;
  record: DecorationRecord;
}

/**
 * Number of rows a chunk's first line sits below the row the previous parsed
 * write ended on. A chunk that opens with `\r\n` starts on the row above the
 * cursor, which holds the echoed command or output already on screen.
 */
export function leadingLineBreaks(text: string): number {
  const match = /^(?:\r?\n)+/.exec(text);
  if (!match) return 0;
  return match[0].split("\n").length - 1;
}

export interface ForwardPaintInput {
  /** Row the next write starts on, or null when the marker was disposed. */
  startRow: number | null;
  /** Cursor row captured when the chunk was enqueued. */
  lineBefore: number;
  /** Cursor row after the chunk parsed. */
  endRow: number;
  text: string;
  /** Text of `startRow` after parsing, or null when it could not be read. */
  startRowText: string | null;
  /** Terminal width, used to estimate the rows a chunk wrapped onto. */
  cols: number;
}

/** The chunk's text up to its first newline, without the `\r`. */
function firstSegment(text: string): string {
  const breakAt = text.indexOf("\n");
  const head = breakAt < 0 ? text : text.slice(0, breakAt);
  return head.endsWith("\r") ? head.slice(0, -1) : head;
}

/**
 * First row a forward paint pass should scan.
 *
 * A chunk that opens with newlines terminated the line above it, and that row
 * is skipped: it may be the echoed command the user just submitted, and
 * colouring echo is out of scope.
 *
 * A chunk that begins mid-row can be either new output (a blank row, or a
 * partial line this chunk finishes) or the tail of an echoed command, which
 * happens whenever the last echoed character is coalesced with the device's
 * reply. The two are told apart by the row itself: if it still ends with the
 * chunk's own first segment and is longer than it, the row carried earlier
 * content, so this chunk only appended to a line that is not ours.
 *
 * With the marker gone (its line trimmed, or the alternate buffer cleared it)
 * the range falls back to the newest rows this chunk could have written. That
 * matters at full scrollback, where the cursor row does not advance: there
 * `lineBefore` equals `endRow`, so it cannot bound the write and the estimate
 * has to. The estimate adds the rows the text could have soft-wrapped onto,
 * because only the buffer shows where wraps landed and starting inside a
 * wrapped line would miss the rows above it.
 */
export function forwardPaintStart({
  startRow,
  lineBefore,
  endRow,
  text,
  startRowText,
  cols,
}: ForwardPaintInput): number {
  if (startRow === null) {
    if (lineBefore < endRow) return lineBefore;
    const wrapped = Math.ceil(text.length / Math.max(1, cols));
    return Math.max(0, endRow - (text.split("\n").length + wrapped));
  }

  const leading = leadingLineBreaks(text);
  if (leading > 0) return startRow + leading;

  const head = firstSegment(text);
  const row = startRowText ?? "";
  if (row.length > head.length && row.endsWith(head)) return startRow + 1;
  return startRow;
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
  private decorations: DecorationEntry[] = [];
  private disposedCount = 0;

  constructor(
    private readonly terminal: RetroTerminal,
    private readonly maxDecorations = MAX_LIVE_DECORATIONS,
  ) {}

  /**
   * Decorate the recent window. Returns the number of spans registered.
   * Repeated calls only add cells no live decoration already covers, so
   * off -> on does not stack duplicates.
   */
  apply(rules: readonly HighlightRule[]): number {
    if (rules.length === 0) return 0;

    const buffer = this.terminal.buffer.active;
    if (buffer.type === "alternate") return 0;

    const cursorRow = buffer.baseY + buffer.cursorY;
    const range = planRetroWindow(buffer, cursorRow);
    if (range.end <= range.start) return 0;

    return this.paintLogicalLines(rules, buffer, range.start, range.end, cursorRow);
  }

  /**
   * Forward pass: decorate the logical lines touched by output rows
   * [startRow, endRow] (inclusive).
   *
   * Reading the buffer back means a partial line is matched as it stands. A
   * later pass only registers cells that are not already covered, so a line
   * that grows colours the new part without stacking duplicates.
   */
  decorateRows(rules: readonly HighlightRule[], startRow: number, endRow: number): number {
    if (rules.length === 0) return 0;

    const buffer = this.terminal.buffer.active;
    if (buffer.type === "alternate") return 0;

    const range = this.outputRange(buffer, startRow, endRow);
    if (!range) return 0;

    const cursorRow = buffer.baseY + buffer.cursorY;
    return this.paintLogicalLines(rules, buffer, range.start, range.end, cursorRow);
  }

  /**
   * Drop highlights on rows the device has since recoloured, without adding
   * any. Used for a chunk the paint pass skipped (burst, passthrough, no
   * rules): the device owns those cells either way, and a recolour that keeps
   * the same characters would otherwise stay hidden behind a stale decoration,
   * which validation cannot catch because it only compares text.
   */
  releaseDeviceColored(startRow: number, endRow: number): number {
    const buffer = this.terminal.buffer.active;
    if (buffer.type === "alternate") return 0;

    const range = this.outputRange(buffer, startRow, endRow);
    if (!range) return 0;

    const scratch = buffer.getNullCell();
    let dropped = 0;
    for (const logical of buildLogicalLines(buffer, range.start, range.end, this.terminal.cols)) {
      if (!logical.text) continue;
      if (!logical.segments.some((segment) => lineHasDeviceColor(segment.line, scratch))) continue;
      dropped += this.discardRows(logical.segments.map((segment) => segment.row));
    }
    return dropped;
  }

  /**
   * Rows to scan for one output write, walking back over wrapped rows so a
   * token split at the wrap point is still matched.
   */
  private outputRange(
    buffer: IBuffer,
    startRow: number,
    endRow: number,
  ): { start: number; end: number } | null {
    const end = Math.min(endRow + 1, buffer.length);
    if (end <= 0) return null;

    let start = Math.max(0, Math.min(startRow, end - 1));
    const floor = Math.max(0, start - RETRO_WINDOW_MAX_LINES);
    while (start > floor && buffer.getLine(start)?.isWrapped) start--;
    return { start, end };
  }

  /** True when at least one highlight decoration is still live. */
  hasDecorations(): boolean {
    return this.decorations.some(
      ({ decoration }) => !decoration.isDisposed && !decoration.marker.isDisposed,
    );
  }

  /** Drop every highlight decoration, e.g. after turning the feature off. */
  reset(): void {
    for (const { decoration } of [...this.decorations]) {
      if (!decoration.isDisposed) decoration.dispose();
    }
    this.decorations = [];
    this.disposedCount = 0;
  }

  dispose(): void {
    this.reset();
  }

  private paintLogicalLines(
    rules: readonly HighlightRule[],
    buffer: IBuffer,
    start: number,
    end: number,
    cursorRow: number,
  ): number {
    this.compact();
    const scratch = buffer.getNullCell();
    let registered = 0;

    for (const logical of buildLogicalLines(buffer, start, end, this.terminal.cols)) {
      if (!logical.text) continue;
      // Both paths skip a whole logical line the device coloured; this is the
      // cell-level equivalent of the old forward path's ANSI test. The device
      // now owns those cells, so an earlier highlight on them is stale and
      // must go: validation only compares characters, and a recolour keeps
      // them identical, which would hide the device's colour behind ours.
      if (logical.segments.some((segment) => lineHasDeviceColor(segment.line, scratch))) {
        this.discardRows(logical.segments.map((segment) => segment.row));
        continue;
      }

      for (const span of matchLine(logical.text, rules)) {
        const spanEnd = span.start + span.length;
        for (const segment of logical.segments) {
          const segmentEnd = segment.offset + segment.text.length;
          const from = Math.max(span.start, segment.offset);
          const to = Math.min(spanEnd, segmentEnd);
          if (to <= from) continue;

          const cells = charSpanToCells(segment.line, from - segment.offset, to - from, scratch);
          if (!cells) continue;
          if (
            this.paintSpan(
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

  /**
   * Paint one span, reconciling with decorations already on those cells.
   *
   * An identical span adds nothing. A span that now covers more than the
   * existing decoration (a URL that arrived in pieces, an address that grew a
   * digit) replaces it, because a decoration's width is fixed at registration
   * and the uncovered cells would otherwise stay plain forever. Coverage only
   * counts when the records still describe the cells and carry the same colour:
   * a stale record would be dropped by render validation after the new span had
   * been suppressed, leaving the cells plain.
   */
  private paintSpan(
    row: number,
    cursorRow: number,
    cells: { x: number; width: number },
    color: DecorationColor,
    expected: string,
  ): boolean {
    const overlapping = this.decorations.filter(({ decoration, record }) =>
      !decoration.isDisposed
      && !decoration.marker.isDisposed
      && decoration.marker.line === row
      && cells.x < record.x + record.width
      && cells.x + cells.width > record.x);

    if (overlapping.length > 0) {
      const current: DecorationEntry[] = [];
      for (const entry of overlapping) {
        if (this.isCurrent(entry)) current.push(entry);
        else this.release(entry);
      }
      const sameColor = current.every((entry) => entry.record.color === color);
      if (sameColor && this.covers(current, cells)) return false;
      for (const entry of current) this.release(entry);
    }

    return this.register(row, cursorRow, cells, color, expected);
  }

  /** Whether an entry's decoration still describes the cells under it. */
  private isCurrent(entry: DecorationEntry): boolean {
    if (entry.decoration.isDisposed || entry.decoration.marker.isDisposed) return false;
    const line = this.terminal.buffer.active.getLine(entry.decoration.marker.line);
    if (!line) return false;
    const { record } = entry;
    return line.translateToString(false, record.x, record.x + record.width) === record.expected;
  }

  /** Whether the union of `entries` covers every cell of `cells`. */
  private covers(entries: readonly DecorationEntry[], cells: { x: number; width: number }): boolean {
    const end = cells.x + cells.width;
    let reached = cells.x;
    while (reached < end) {
      let extended = reached;
      for (const { record } of entries) {
        if (record.x <= reached && record.x + record.width > extended) {
          extended = record.x + record.width;
        }
      }
      if (extended === reached) return false;
      reached = extended;
    }
    return true;
  }

  /** Drop every decoration on a row the device has since recoloured. */
  private discardRows(rows: readonly number[]): number {
    const stale = new Set(rows);
    let dropped = 0;
    for (const entry of [...this.decorations]) {
      if (entry.decoration.isDisposed || entry.decoration.marker.isDisposed) continue;
      if (!stale.has(entry.decoration.marker.line)) continue;
      this.release(entry);
      dropped++;
    }
    return dropped;
  }

  /** Dispose one entry and forget it. */
  private release(entry: DecorationEntry): void {
    if (!entry.decoration.isDisposed) entry.decoration.dispose();
    const index = this.decorations.indexOf(entry);
    if (index >= 0) this.decorations.splice(index, 1);
  }

  private register(
    row: number,
    cursorRow: number,
    cells: { x: number; width: number },
    color: DecorationColor,
    expected: string,
  ): boolean {
    if (!this.makeRoom()) return false;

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

    const record: DecorationRecord = { x: cells.x, width: cells.width, expected, color };
    // Overwriting cells does not dispose their marker, so re-check the source
    // text whenever the decoration paints and drop it if the cells changed.
    decoration.onRender((element) => {
      // A stable hook for the smoke suite; the cell colour is applied by the
      // renderer from foregroundColor.
      element.classList.add("output-highlight");
      this.validate(decoration, record);
    });
    // xterm disposes a decoration when its marker goes, but not the reverse:
    // without this, eviction and toggle-off leave markers and their buffer
    // listeners alive until the line is trimmed.
    let released = false;
    decoration.onDispose(() => {
      if (released) return;
      released = true;
      if (!marker.isDisposed) marker.dispose();
      this.disposedCount++;
      if (this.disposedCount >= COMPACT_AFTER_DISPOSALS) this.compact();
    });
    this.decorations.push({ decoration, record });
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

  /**
   * Evict the oldest live decorations when the cap is reached. A batch keeps
   * the cost amortised instead of shifting the whole array for every span.
   */
  private makeRoom(): boolean {
    if (this.decorations.length < this.maxDecorations) return true;

    const drop = Math.max(1, Math.floor(this.maxDecorations / 4));
    for (const entry of this.decorations.splice(0, drop)) this.release(entry);
    return this.decorations.length < this.maxDecorations;
  }

  private compact(): void {
    if (this.decorations.length === 0) {
      this.disposedCount = 0;
      return;
    }
    const live: DecorationEntry[] = [];
    for (const entry of this.decorations) {
      if (!entry.decoration.isDisposed && !entry.decoration.marker.isDisposed) live.push(entry);
    }
    this.decorations = live;
    this.disposedCount = 0;
  }
}

/**
 * Per-session trigger. A retro pass runs only on the off -> on transition, and
 * only when the session is the shown tab; otherwise it stays pending until the
 * tab is next shown. Turning the feature off disposes every decoration.
 */
export class RetroHighlightScheduler {
  private wasEnabled: boolean;
  private shown = false;
  private pending = false;

  constructor(
    private readonly apply: () => void,
    private readonly clear: () => void,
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
      this.pending = false;
      if (this.wasEnabled) this.clear();
      this.wasEnabled = false;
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
