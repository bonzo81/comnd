/**
 * Dropdown placement — where the suggestion list sits relative to the cursor.
 *
 * The list opens directly below the cursor row, aligned to the cursor column
 * and clamped to the terminal's edges. When the space below cannot hold the
 * whole list it flips above the cursor and caps its height to that side, so
 * the list never covers the line being typed. Kept pure and free of DOM access
 * so the placement rules are unit-testable in jsdom, which has no layout.
 * See docs/specs/03-ui-visual-design.md § Dropdown Rendering.
 */

/** Rows a dropdown shows before the scroll indicator (spec 03). */
export const MAX_ROWS = 8;

/** COGA ≤5 visible choices in Reading Comfort (spec 12 §Preset values). */
export const READING_COMFORT_MAX_ROWS = 5;

export type DropdownSide = "below" | "above";

export interface DropdownLayoutInput {
  /** Cursor cell within the terminal viewport. */
  cursorCol: number;
  cursorRow: number;
  /** Cell size, px. */
  cellWidth: number;
  cellHeight: number;
  /** Terminal grid box, px. */
  containerWidth: number;
  containerHeight: number;
  /** Width the list will occupy, px. */
  listWidth: number;
  /** Rows the list wants to show, before the hard cap. */
  requestedRows: number;
  /** Height of one row, px. */
  rowHeight: number;
  /**
   * Height the list adds around its rows, px: the choice-mode header, the
   * scroll indicator and the borders. Part of the space the list reserves, so
   * a flipped list's bottom edge stays above the cursor row.
   */
  extraHeight?: number;
  /** Hard row cap: MAX_ROWS, or READING_COMFORT_MAX_ROWS. */
  maxRows: number;
  /** Gap between the cursor row and the list, px. */
  gap?: number;
  /** Grid origin inside the container, px (0 for a flush grid). */
  originX?: number;
  originY?: number;
}

export interface DropdownLayout {
  side: DropdownSide;
  /** Container-relative top offset, px. */
  top: number;
  /** Container-relative left offset, px. */
  left: number;
  /** Height cap for the chosen side, px. */
  maxHeight: number;
  /** Rows drawn before the height cap. */
  rows: number;
  /** True when the side cannot hold the whole list and the height is capped. */
  clipped: boolean;
}

/**
 * Place the list against the cursor cell.
 *
 * Below is preferred: the list opens one row under the cursor. It flips above
 * only when the list does not fit below and the space above is larger, and it
 * always caps to the chosen side so neither the cursor row nor the container
 * edge is crossed.
 */
export function layoutDropdown(input: DropdownLayoutInput): DropdownLayout {
  const gap = input.gap ?? 0;
  const originX = input.originX ?? 0;
  const originY = input.originY ?? 0;
  const rows = Math.max(0, Math.min(input.requestedRows, input.maxRows));
  const naturalHeight = rows * input.rowHeight + Math.max(0, input.extraHeight ?? 0);

  const cursorTop = originY + input.cursorRow * input.cellHeight;
  const cursorBottom = cursorTop + input.cellHeight;
  const belowTop = cursorBottom + gap;

  const spaceBelow = Math.max(0, originY + input.containerHeight - belowTop);
  const spaceAbove = Math.max(0, cursorTop - gap - originY);

  const side: DropdownSide = naturalHeight <= spaceBelow || spaceAbove <= spaceBelow
    ? "below"
    : "above";
  const available = side === "below" ? spaceBelow : spaceAbove;
  const maxHeight = Math.min(naturalHeight, available);

  // Above is bottom-anchored to the cursor row's top edge, so the list grows
  // upward and never crosses into the cursor row as its height changes.
  const top = side === "below" ? belowTop : cursorTop - gap - maxHeight;

  // The list may start at the cursor column but must stay inside the grid.
  const cursorLeft = originX + input.cursorCol * input.cellWidth;
  const minLeft = originX;
  const maxLeft = Math.max(minLeft, originX + input.containerWidth - input.listWidth);
  const left = Math.min(Math.max(cursorLeft, minLeft), maxLeft);

  return {
    side,
    top,
    left,
    maxHeight,
    rows,
    clipped: maxHeight < naturalHeight,
  };
}
