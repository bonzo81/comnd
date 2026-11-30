import { describe, expect, it } from "vitest";
import {
  layoutDropdown,
  MAX_ROWS,
  READING_COMFORT_MAX_ROWS,
  type DropdownLayoutInput,
} from "./dropdown-position";

/** A mid-screen cursor in an 80×20 grid with a four-row list. */
function input(overrides: Partial<DropdownLayoutInput> = {}): DropdownLayoutInput {
  return {
    cursorCol: 5,
    cursorRow: 2,
    cellWidth: 10,
    cellHeight: 20,
    containerWidth: 800,
    containerHeight: 400,
    listWidth: 300,
    requestedRows: 4,
    rowHeight: 20,
    maxRows: MAX_ROWS,
    gap: 2,
    ...overrides,
  };
}

describe("layoutDropdown — side selection", () => {
  it("opens below the cursor row when the list fits", () => {
    const layout = layoutDropdown(input());

    expect(layout.side).toBe("below");
    expect(layout.rows).toBe(4);
    // Row 2 ends at 60px; the 2px gap starts the list at 62px.
    expect(layout.top).toBe(62);
    expect(layout.top).toBeGreaterThanOrEqual(3 * 20);
    expect(layout.maxHeight).toBe(80);
    expect(layout.clipped).toBe(false);
  });

  it("flips above when the space below cannot hold the list", () => {
    const layout = layoutDropdown(input({ cursorRow: 18 }));

    expect(layout.side).toBe("above");
    expect(layout.maxHeight).toBe(80);
    // Bottom-anchored to the top edge of the cursor row, minus the gap.
    expect(layout.top + layout.maxHeight).toBe(18 * 20 - 2);
    expect(layout.top + layout.maxHeight).toBeLessThanOrEqual(18 * 20);
  });

  it("stays below and caps when neither side can hold the list", () => {
    const layout = layoutDropdown(input({ cursorRow: 0, containerHeight: 100 }));

    expect(layout.side).toBe("below");
    expect(layout.maxHeight).toBe(78);
    expect(layout.clipped).toBe(true);
  });

  it("caps the height to the chosen side when neither side is tall enough", () => {
    // Below has 10px, above 58px, and the list wants 80px: it flips above and
    // shrinks to the 58px that side offers instead of covering the cursor.
    const layout = layoutDropdown(input({ cursorRow: 3, containerHeight: 72 }));

    expect(layout.side).toBe("above");
    expect(layout.maxHeight).toBe(58);
    expect(layout.clipped).toBe(true);
    expect(layout.top + layout.maxHeight).toBeLessThanOrEqual(3 * 20);
  });

  it("reserves the list's non-row height when it flips above", () => {
    // The choice header, scroll indicator and borders add to the box; the
    // placement has to reserve them or the flipped list's bottom edge lands
    // inside the cursor row.
    const layout = layoutDropdown(input({ cursorRow: 18, extraHeight: 22 }));

    expect(layout.side).toBe("above");
    expect(layout.maxHeight).toBe(102);
    expect(layout.top + layout.maxHeight).toBe(18 * 20 - 2);
    expect(layout.clipped).toBe(false);
  });

  it("never covers the cursor row on either side", () => {
    for (let cursorRow = 0; cursorRow < 20; cursorRow++) {
      const layout = layoutDropdown(input({ cursorRow, originX: 8, originY: 8 }));
      const cursorTop = 8 + cursorRow * 20;
      const cursorBottom = cursorTop + 20;

      if (layout.side === "below") {
        expect(layout.top).toBeGreaterThanOrEqual(cursorBottom);
      } else {
        expect(layout.top + layout.maxHeight).toBeLessThanOrEqual(cursorTop);
      }
      // The chosen side's height never leaves the grid box.
      expect(layout.top).toBeGreaterThanOrEqual(8);
      expect(layout.top + layout.maxHeight).toBeLessThanOrEqual(8 + 400);
    }
  });
});

describe("layoutDropdown — edge clamps", () => {
  it("keeps the list inside the grid's top edge", () => {
    const layout = layoutDropdown(input({ cursorRow: 1, containerHeight: 40 }));

    expect(layout.side).toBe("above");
    expect(layout.maxHeight).toBe(18);
    expect(layout.top).toBe(0);
  });

  it("aligns to the cursor column and clamps to the left edge", () => {
    expect(layoutDropdown(input({ cursorCol: 0 })).left).toBe(0);
    expect(layoutDropdown(input({ cursorCol: 5 })).left).toBe(50);
    // A grid inset from the container: the list never starts in the padding.
    expect(layoutDropdown(input({ cursorCol: 0, originX: 8, containerWidth: 784 })).left).toBe(8);
  });

  it("clamps to the right edge instead of hanging past the terminal", () => {
    const layout = layoutDropdown(input({ cursorCol: 79 }));

    expect(layout.left).toBe(800 - 300);
  });
});

describe("layoutDropdown — row caps", () => {
  it("caps a ten-row list at the eight-row limit", () => {
    const layout = layoutDropdown(input({ requestedRows: 10 }));

    expect(layout.rows).toBe(MAX_ROWS);
    expect(layout.maxHeight).toBe(MAX_ROWS * 20);
  });

  it("caps at five rows in Reading Comfort", () => {
    const layout = layoutDropdown(input({
      requestedRows: 10,
      maxRows: READING_COMFORT_MAX_ROWS,
    }));

    expect(layout.rows).toBe(READING_COMFORT_MAX_ROWS);
    expect(layout.maxHeight).toBe(5 * 20);
  });
});
