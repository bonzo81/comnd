import { describe, expect, it, vi } from "vitest";
import type { IBuffer, IBufferCell, IBufferLine, IDecoration, IMarker, IDecorationOptions } from "@xterm/xterm";
import type { HighlightRule } from "./highlight-rules";
import {
  forwardPaintStart,
  leadingLineBreaks,
  planRetroWindow,
  RETRO_WINDOW_MAX_CHARS,
  RETRO_WINDOW_MAX_LINES,
  RetroHighlightScheduler,
  RetroHighlighter,
  type PlannerBuffer,
  type RetroTerminal,
} from "./retro-highlight";

interface CellSpec {
  chars: string;
  width?: number;
  fgDefault?: boolean;
  bgDefault?: boolean;
}

function fakeLine(cells: CellSpec[], options: { wrapped?: boolean } = {}): IBufferLine {
  const text = cells.map((cell) => cell.chars).join("");
  const objects = cells.map((cell) => ({
    getWidth: () => cell.width ?? 1,
    getChars: () => cell.chars,
    isFgDefault: () => cell.fgDefault ?? true,
    isBgDefault: () => cell.bgDefault ?? true,
  })) as unknown as IBufferCell[];

  return {
    length: cells.length,
    isWrapped: options.wrapped ?? false,
    translateToString: (trimRight = false, start = 0, end = text.length) => {
      const slice = text.slice(start, end);
      return trimRight ? slice.replace(/\s+$/, "") : slice;
    },
    getCell: (x: number) => objects[x],
  } as unknown as IBufferLine;
}

function textLine(text: string, options: { deviceColor?: boolean } = {}): IBufferLine {
  return fakeLine(
    [...text].map((ch) => ({
      chars: ch,
      fgDefault: !options.deviceColor,
      bgDefault: !options.deviceColor,
    })),
  );
}

/** A line whose text can grow between passes, for partial-line coverage. */
function mutableLine(
  read: () => string,
  deviceColored: () => boolean = () => false,
): IBufferLine {
  return {
    get length() {
      return read().length;
    },
    isWrapped: false,
    translateToString: (trimRight = false, start = 0, end = read().length) => {
      const slice = read().slice(start, end);
      return trimRight ? slice.replace(/\s+$/, "") : slice;
    },
    getCell: (x: number) => ({
      getWidth: () => 1,
      getChars: () => read()[x] ?? "",
      isFgDefault: () => !deviceColored(),
      isBgDefault: () => !deviceColored(),
    }) as unknown as IBufferCell,
  } as unknown as IBufferLine;
}

function fakeBuffer(
  lines: Array<IBufferLine | undefined>,
  options: { type?: "normal" | "alternate"; cursorY?: number; baseY?: number } = {},
): IBuffer {
  const baseY = options.baseY ?? 0;
  return {
    type: options.type ?? "normal",
    length: lines.length,
    baseY,
    cursorY: options.cursorY ?? Math.max(0, lines.length - 1 - baseY),
    cursorX: 0,
    viewportY: 0,
    getLine: (y: number) => lines[y],
    getNullCell: () => ({}) as IBufferCell,
  } as unknown as IBuffer;
}

interface Registration {
  offset: number;
  options: IDecorationOptions;
}

function fakeTerminal(buffer: IBuffer) {
  const registrations: Registration[] = [];
  const decorations: IDecoration[] = [];
  const renderCallbacks: Array<(element: HTMLElement) => void> = [];

  const terminal = {
    buffer: { active: buffer },
    cols: 80,
    rows: 24,
    registerMarker: (offset: number) => {
      const cursorRow = buffer.baseY + buffer.cursorY;
      const disposers: Array<() => void> = [];
      const marker = {
        id: registrations.length,
        line: cursorRow + offset,
        isDisposed: false,
        dispose() {
          if (marker.isDisposed) return;
          marker.isDisposed = true;
          marker.line = -1;
          for (const callback of disposers) callback();
        },
        onDispose: (callback: () => void) => {
          disposers.push(callback);
          return {
            dispose() {
              const index = disposers.indexOf(callback);
              if (index >= 0) disposers.splice(index, 1);
            },
          };
        },
      };
      return marker as unknown as IMarker;
    },
    registerDecoration: (options: IDecorationOptions) => {
      const disposeCallbacks: Array<() => void> = [];
      const decoration = {
        marker: options.marker,
        options,
        element: undefined,
        isDisposed: false,
        onRender: (cb: (element: HTMLElement) => void) => {
          renderCallbacks.push(cb);
          return { dispose() {} };
        },
        onDispose: (cb: () => void) => {
          disposeCallbacks.push(cb);
          return { dispose() {} };
        },
        // xterm disposes a decoration when its marker goes, but not the
        // reverse; the fake keeps that asymmetry so a leaked marker is caught.
        dispose() {
          if (decoration.isDisposed) return;
          decoration.isDisposed = true;
          for (const callback of disposeCallbacks) callback();
        },
      };
      options.marker.onDispose(() => decoration.dispose());
      const marker = options.marker;
      registrations.push({
        offset: marker.line - (buffer.baseY + buffer.cursorY),
        options,
      });
      decorations.push(decoration as unknown as IDecoration);
      return decoration as unknown as IDecoration;
    },
  };

  return { terminal: terminal as unknown as RetroTerminal, registrations, decorations, renderCallbacks };
}

const RULES: HighlightRule[] = [
  { pattern: /error/gi, color: "red", priority: 1 },
  { pattern: /\d+\.\d+\.\d+\.\d+/g, color: "yellow", priority: 2 },
  { pattern: /\bup\b/g, color: "green", priority: 3 },
];

describe("planRetroWindow", () => {
  const lineBuffer = (rows: number, lineLength: number): PlannerBuffer => ({
    length: rows,
    getLine: () => ({ isWrapped: false, translateToString: () => "x".repeat(lineLength) }),
  });

  it("caps a long buffer at the last 2,000 rows", () => {
    const window = planRetroWindow(lineBuffer(5_000, 5), 5_000);
    expect(window).toEqual({ start: 3_000, end: 5_000 });
    expect(window.end - window.start).toBe(RETRO_WINDOW_MAX_LINES);
  });

  it("stops earlier when the 200 KB text cap binds first", () => {
    const window = planRetroWindow(lineBuffer(1_000, 300), 1_000);
    const rows = Math.floor(RETRO_WINDOW_MAX_CHARS / 300);
    expect(window.end - window.start).toBe(rows);
    expect(window.start).toBe(1_000 - rows);
  });

  it("never includes the cursor row", () => {
    expect(planRetroWindow(lineBuffer(100, 10), 50).end).toBe(50);
  });

  it("is empty when the cursor is on the first row", () => {
    expect(planRetroWindow(lineBuffer(10, 10), 0)).toEqual({ start: 0, end: 0 });
  });
});

describe("leadingLineBreaks", () => {
  it("counts only the line breaks a chunk opens with", () => {
    expect(leadingLineBreaks("abc")).toBe(0);
    expect(leadingLineBreaks("a\r\nb")).toBe(0);
    expect(leadingLineBreaks("\r\nabc")).toBe(1);
    expect(leadingLineBreaks("\r\n\r\nabc\r\n")).toBe(2);
  });
});

describe("forwardPaintStart", () => {
  const base = { lineBefore: 40, endRow: 42, startRowText: null, cols: 80 };

  it("starts on the marker row when the chunk opens a fresh line", () => {
    expect(forwardPaintStart({
      ...base,
      startRow: 40,
      text: "10.0.0.1\r\n",
      startRowText: "10.0.0.1",
    })).toBe(40);
  });

  it("skips the row a chunk's leading newline terminated", () => {
    // That row may be the echoed command the user just submitted, and colouring
    // echo is out of scope, so a match completed only by this newline stays
    // plain until a retro pass repaints it.
    expect(forwardPaintStart({ ...base, startRow: 40, text: "\r\n" })).toBe(41);
    expect(forwardPaintStart({ ...base, startRow: 40, text: "\r\n\r\n" })).toBe(42);
  });

  it("skips a row the chunk appended to", () => {
    // The last echoed character can be coalesced with the device's reply, so
    // the chunk begins on the prompt row. Its first segment is a tail, not the
    // whole line, and rescanning the row would colour the echoed command.
    expect(forwardPaintStart({
      ...base,
      startRow: 40,
      text: "a\r\n10.0.0.1\r\n",
      startRowText: "user@host:~$ x localhost-a",
    })).toBe(41);
  });

  it("falls back to the chunk's own row span when the marker was disposed", () => {
    expect(forwardPaintStart({
      ...base,
      startRow: null,
      lineBefore: 40,
      endRow: 42,
      text: "a\r\nb\r\n",
    })).toBe(40);
  });

  it("estimates the rows when the cursor row did not advance", () => {
    // At full scrollback the cursor row stays put, so a stale `lineBefore`
    // points at the blank row below the output and the estimate has to find the
    // rows the chunk wrote: three newlines plus one wrapped row at 80 columns.
    expect(forwardPaintStart({
      ...base,
      startRow: null,
      lineBefore: 42,
      endRow: 42,
      text: "\r\nERROR\r\n",
    })).toBe(38);
  });

  it("clamps a stale enqueue row when the marker was disposed", () => {
    // A row above the write cannot have been written by it, so the range
    // starts no later than the rows the chunk could have reached.
    expect(forwardPaintStart({
      ...base,
      startRow: null,
      lineBefore: 900,
      endRow: 42,
      text: "a\r\nb\r\n",
    })).toBe(38);
  });

  it("estimates the rows a chunk soft-wrapped onto", () => {
    // Three newlines plus 240 characters at 80 columns: the newline count alone
    // would start inside the wrapped line and miss the rows above it.
    const text = `\r\nERROR\r\n${"x".repeat(240)}\r\n`;
    const start = forwardPaintStart({
      ...base,
      startRow: null,
      lineBefore: 42,
      endRow: 42,
      text,
    });
    expect(start).toBe(42 - (4 + 4));
  });
});

describe("RetroHighlighter.apply", () => {
  const twoOutputRows = (): IBuffer =>
    fakeBuffer(
      [
        textLine("error here"),
        textLine("10.0.0.1 is up"),
        textLine("Router# error"),
      ],
      { cursorY: 2 },
    );

  it("registers a marker and decoration per span at 0-based columns", () => {
    const buffer = twoOutputRows();
    const fake = fakeTerminal(buffer);

    const count = new RetroHighlighter(fake.terminal).apply(RULES);

    expect(count).toBe(3);
    expect(fake.registrations.map((r) => ({
      offset: r.offset,
      x: r.options.x,
      width: r.options.width,
      color: r.options.foregroundColor,
      layer: r.options.layer,
    }))).toEqual([
      { offset: -2, x: 0, width: 5, color: "#FF0000", layer: "top" },
      { offset: -1, x: 0, width: 8, color: "#FFD700", layer: "top" },
      { offset: -1, x: 12, width: 2, color: "#00AF00", layer: "top" },
    ]);
  });

  it("excludes the cursor's prompt row", () => {
    const fake = fakeTerminal(twoOutputRows());
    new RetroHighlighter(fake.terminal).apply(RULES);
    expect(fake.registrations.some((r) => r.offset === 0)).toBe(false);
  });

  it("maps character offsets through wide cells", () => {
    // a 中(2 cells) b space e r r o r — "error" starts at UTF-16 index 4,
    // which is cell 5 because 中 occupies cells 1 and 2.
    const line = fakeLine([
      { chars: "a" },
      { chars: "中", width: 2 },
      { chars: "", width: 0 },
      { chars: "b" },
      { chars: " " },
      { chars: "e" },
      { chars: "r" },
      { chars: "r" },
      { chars: "o" },
      { chars: "r" },
    ]);
    const fake = fakeTerminal(fakeBuffer([line, textLine("Router#")], { cursorY: 1 }));

    new RetroHighlighter(fake.terminal).apply([{ pattern: /error/, color: "red", priority: 1 }]);

    expect(fake.registrations).toHaveLength(1);
    expect(fake.registrations[0].options.x).toBe(5);
    expect(fake.registrations[0].options.width).toBe(5);
  });

  it("skips rows the device already coloured", () => {
    const fake = fakeTerminal(
      fakeBuffer([textLine("error here", { deviceColor: true }), textLine("Router#")], {
        cursorY: 1,
      }),
    );

    expect(new RetroHighlighter(fake.terminal).apply(RULES)).toBe(0);
    expect(fake.registrations).toHaveLength(0);
  });

  it("skips the alternate buffer", () => {
    const fake = fakeTerminal(
      fakeBuffer([textLine("error here"), textLine("Router#")], {
        type: "alternate",
        cursorY: 1,
      }),
    );

    expect(new RetroHighlighter(fake.terminal).apply(RULES)).toBe(0);
    expect(fake.registrations).toHaveLength(0);
  });

  it("adds nothing on a second run", () => {
    const fake = fakeTerminal(twoOutputRows());
    const highlighter = new RetroHighlighter(fake.terminal);

    expect(highlighter.apply(RULES)).toBeGreaterThan(0);
    const firstRun = fake.registrations.length;
    expect(highlighter.apply(RULES)).toBe(0);
    expect(fake.registrations).toHaveLength(firstRun);
  });

  it("joins wrapped rows before matching", () => {
    const row0 = fakeLine([..."err"].map((ch) => ({ chars: ch })));
    const row1 = fakeLine([..."or"].map((ch) => ({ chars: ch })), { wrapped: true });
    const fake = fakeTerminal(fakeBuffer([row0, row1, textLine("Router#")], { cursorY: 2 }));

    const count = new RetroHighlighter(fake.terminal).apply([
      { pattern: /error/, color: "red", priority: 1 },
    ]);

    expect(count).toBe(2);
    expect(fake.registrations.map((r) => ({
      offset: r.offset,
      x: r.options.x,
      width: r.options.width,
      color: r.options.foregroundColor,
    }))).toEqual([
      { offset: -2, x: 0, width: 3, color: "#FF0000" },
      { offset: -1, x: 0, width: 2, color: "#FF0000" },
    ]);
  });

  it("drops a decoration whose source cells are overwritten", () => {
    let text = "error here";
    const line = {
      get length() {
        return text.length;
      },
      isWrapped: false,
      translateToString: (trimRight = false, start = 0, end = text.length) => {
        const slice = text.slice(start, end);
        return trimRight ? slice.replace(/\s+$/, "") : slice;
      },
      getCell: (x: number) => ({
        getWidth: () => 1,
        getChars: () => text[x] ?? "",
        isFgDefault: () => true,
        isBgDefault: () => true,
      }) as unknown as IBufferCell,
    } as unknown as IBufferLine;

    const fake = fakeTerminal(fakeBuffer([line, textLine("Router#")], { cursorY: 1 }));
    const highlighter = new RetroHighlighter(fake.terminal);
    highlighter.apply(RULES);

    expect(fake.decorations[0].isDisposed).toBe(false);
    text = "ready here";
    const element = { classList: { add: () => {} } } as unknown as HTMLElement;
    for (const callback of fake.renderCallbacks) callback(element);

    expect(fake.decorations[0].isDisposed).toBe(true);
    expect(highlighter.hasDecorations()).toBe(false);
  });

  it("reset drops decorations so a reflowed pass can run again", () => {
    const fake = fakeTerminal(twoOutputRows());
    const highlighter = new RetroHighlighter(fake.terminal);
    highlighter.apply(RULES);

    expect(highlighter.hasDecorations()).toBe(true);
    highlighter.reset();

    expect(highlighter.hasDecorations()).toBe(false);
    expect(fake.decorations.every((decoration) => decoration.isDisposed)).toBe(true);
  });
});

describe("RetroHighlighter.decorateRows", () => {
  const rows = (lines: string[], cursorY = lines.length - 1): IBuffer =>
    fakeBuffer(lines.map((text) => textLine(text)), { cursorY });

  it("paints only the logical lines that touch the given rows", () => {
    const fake = fakeTerminal(rows(["error one", "error two", "Router#"]));
    const highlighter = new RetroHighlighter(fake.terminal);

    expect(highlighter.decorateRows(RULES, 1, 1)).toBe(1);
    expect(fake.registrations).toHaveLength(1);
    expect(fake.registrations[0].offset).toBe(-1);
  });

  it("does not stack a second pass over the same cells", () => {
    const fake = fakeTerminal(rows(["error here", "Router#"]));
    const highlighter = new RetroHighlighter(fake.terminal);

    expect(highlighter.decorateRows(RULES, 0, 0)).toBe(1);
    expect(highlighter.decorateRows(RULES, 0, 0)).toBe(0);
    expect(fake.decorations).toHaveLength(1);
  });

  it("adds the new part when a partial line grows", () => {
    let text = "error";
    const fake = fakeTerminal(
      fakeBuffer([mutableLine(() => text), textLine("Router#")], { cursorY: 1 }),
    );
    const highlighter = new RetroHighlighter(fake.terminal);

    expect(highlighter.decorateRows(RULES, 0, 0)).toBe(1);
    text = "error 10.0.0.1";

    expect(highlighter.decorateRows(RULES, 0, 0)).toBe(1);
    expect(fake.registrations.map((registration) => ({
      x: registration.options.x,
      width: registration.options.width,
    }))).toEqual([
      { x: 0, width: 5 },
      { x: 6, width: 8 },
    ]);
  });

  it("does not duplicate a span the retro pass already painted", () => {
    const fake = fakeTerminal(rows(["error here", "Router#"]));
    const highlighter = new RetroHighlighter(fake.terminal);

    highlighter.apply(RULES);
    const painted = fake.registrations.length;

    expect(highlighter.decorateRows(RULES, 0, 0)).toBe(0);
    expect(fake.registrations).toHaveLength(painted);
  });

  it("skips the alternate buffer", () => {
    const fake = fakeTerminal(
      fakeBuffer([textLine("error here"), textLine("Router#")], {
        type: "alternate",
        cursorY: 1,
      }),
    );

    expect(new RetroHighlighter(fake.terminal).decorateRows(RULES, 0, 0)).toBe(0);
  });

  it("skips a logical line the device coloured", () => {
    const fake = fakeTerminal(
      fakeBuffer([textLine("error here", { deviceColor: true }), textLine("Router#")], {
        cursorY: 1,
      }),
    );

    expect(new RetroHighlighter(fake.terminal).decorateRows(RULES, 0, 0)).toBe(0);
  });

  it("skips the bold rule in the forward path too", () => {
    const fake = fakeTerminal(rows(["MAN PAGE HEADER", "Router#"]));
    const boldRules: HighlightRule[] = [
      { pattern: /MAN PAGE HEADER/, color: "bold", priority: 1 },
    ];

    expect(new RetroHighlighter(fake.terminal).decorateRows(boldRules, 0, 0)).toBe(0);
  });

  it("evicts the oldest decorations when the cap is reached", () => {
    const fake = fakeTerminal(rows(["error one", "error two", "error three", "Router#"]));

    const count = new RetroHighlighter(fake.terminal, 2).decorateRows(RULES, 0, 2);

    expect(count).toBe(3);
    expect(fake.decorations.map((decoration) => decoration.isDisposed))
      .toEqual([true, false, false]);
    expect(fake.decorations[0].marker.isDisposed).toBe(true);
  });

  it("replaces a growing match instead of leaving its suffix plain", () => {
    let text = "https://example";
    const fake = fakeTerminal(
      fakeBuffer([mutableLine(() => text), textLine("Router#")], { cursorY: 1 }),
    );
    const highlighter = new RetroHighlighter(fake.terminal);
    const urlRules: HighlightRule[] = [
      { pattern: /https?:\/\/[A-Za-z0-9_.:/]+/g, color: "blue", priority: 1 },
    ];

    expect(highlighter.decorateRows(urlRules, 0, 0)).toBe(1);
    text = "https://example.com/path";

    expect(highlighter.decorateRows(urlRules, 0, 0)).toBe(1);
    const live = fake.decorations.filter((decoration) => !decoration.isDisposed);
    expect(live).toHaveLength(1);
    expect(fake.registrations[fake.registrations.length - 1].options.width).toBe(text.length);
    expect(fake.decorations[0].isDisposed).toBe(true);
  });

  it("drops a highlight when the device recolours the line", () => {
    let colored = false;
    const fake = fakeTerminal(
      fakeBuffer([mutableLine(() => "10.0.0.1", () => colored), textLine("Router#")], {
        cursorY: 1,
      }),
    );
    const highlighter = new RetroHighlighter(fake.terminal);

    expect(highlighter.decorateRows(RULES, 0, 0)).toBe(1);

    colored = true;
    expect(highlighter.decorateRows(RULES, 0, 0)).toBe(0);
    expect(fake.decorations[0].isDisposed).toBe(true);
    expect(fake.decorations[0].marker.isDisposed).toBe(true);
  });

  it("disposes each decoration's marker when it is released", () => {
    const fake = fakeTerminal(rows(["error one", "error two", "Router#"]));
    const highlighter = new RetroHighlighter(fake.terminal);
    highlighter.apply(RULES);

    const markers = fake.decorations.map((decoration) => decoration.marker);
    expect(markers.every((marker) => !marker.isDisposed)).toBe(true);

    highlighter.reset();

    expect(markers.every((marker) => marker.isDisposed)).toBe(true);
  });

  it("does not let a stale decoration suppress its replacement", () => {
    let text = "down";
    const fake = fakeTerminal(
      fakeBuffer([mutableLine(() => text), textLine("Router#")], { cursorY: 1 }),
    );
    const highlighter = new RetroHighlighter(fake.terminal);
    const statusRules: HighlightRule[] = [
      { pattern: /\bdown\b/, color: "red", priority: 1 },
      { pattern: /\bup\b/, color: "green", priority: 2 },
    ];

    expect(highlighter.decorateRows(statusRules, 0, 0)).toBe(1);
    // The device repaints the same width with a different word, and the write
    // callback runs before render validation would drop the old decoration.
    text = "up  ";

    expect(highlighter.decorateRows(statusRules, 0, 0)).toBe(1);
    const live = fake.decorations.filter((decoration) => !decoration.isDisposed);
    expect(live).toHaveLength(1);
    expect(fake.registrations[fake.registrations.length - 1].options.foregroundColor)
      .toBe("#00AF00");
  });

  it("replaces coverage that carries a different colour", () => {
    const fake = fakeTerminal(rows(["error here", "Router#"]));
    const highlighter = new RetroHighlighter(fake.terminal);

    highlighter.decorateRows([{ pattern: /error/, color: "red", priority: 1 }], 0, 0);
    expect(highlighter.decorateRows([{ pattern: /error/, color: "green", priority: 1 }], 0, 0))
      .toBe(1);

    const live = fake.decorations.filter((decoration) => !decoration.isDisposed);
    expect(live).toHaveLength(1);
    expect(fake.registrations[fake.registrations.length - 1].options.foregroundColor)
      .toBe("#00AF00");
  });

  it("drops a highlight on a skipped chunk the device recoloured", () => {
    let colored = false;
    const fake = fakeTerminal(
      fakeBuffer([mutableLine(() => "10.0.0.1", () => colored), textLine("Router#")], {
        cursorY: 1,
      }),
    );
    const highlighter = new RetroHighlighter(fake.terminal);
    highlighter.decorateRows(RULES, 0, 0);
    expect(highlighter.hasDecorations()).toBe(true);

    // The chunk that recoloured the line was written without painting (burst,
    // passthrough, no rules), so only the sweep runs for it.
    colored = true;
    expect(highlighter.releaseDeviceColored(0, 0)).toBe(1);
    expect(highlighter.hasDecorations()).toBe(false);
    expect(fake.decorations[0].marker.isDisposed).toBe(true);
  });

  it("adds nothing when a skipped chunk is not device coloured", () => {
    const fake = fakeTerminal(rows(["10.0.0.1", "Router#"]));
    const highlighter = new RetroHighlighter(fake.terminal);

    expect(highlighter.releaseDeviceColored(0, 0)).toBe(0);
    expect(fake.registrations).toHaveLength(0);
  });

  it("paints output above a wrapped line when the marker was disposed", () => {
    // A write that scrolled over a soft-wrapped line: "\r\nERROR\r\n" plus a
    // line that wraps. The rows are the ERROR row, the wrapped line's four
    // rows, and the prompt; the estimate must start above the wrapped line.
    const wrapped = fakeLine([..."x".repeat(240)].map((ch) => ({ chars: ch })), {
      wrapped: true,
    });
    const fake = fakeTerminal(fakeBuffer(
      [
        textLine("ERROR"),
        textLine("x".repeat(80)),
        wrapped,
        textLine("x".repeat(80)),
        textLine("x".repeat(78)),
        textLine("Router#"),
      ],
      { cursorY: 5 },
    ));
    const text = `\r\nERROR\r\n${"x".repeat(240)}\r\n`;
    const start = forwardPaintStart({
      startRow: null,
      lineBefore: 5,
      endRow: 5,
      text,
      startRowText: null,
      cols: 80,
    });

    expect(start).toBe(0);
    const highlighter = new RetroHighlighter(fake.terminal);
    expect(highlighter.decorateRows(RULES, start, 5)).toBe(1);
    expect(fake.registrations[0].offset).toBe(-5);
  });
});

describe("RetroHighlightScheduler", () => {
  it("applies once on off -> on and clears once on off", () => {
    const apply = vi.fn();
    const clear = vi.fn();
    const scheduler = new RetroHighlightScheduler(apply, clear, false);
    scheduler.setShown(true);

    scheduler.onToggle(true);
    scheduler.onToggle(false);
    scheduler.onToggle(false);

    expect(apply).toHaveBeenCalledTimes(1);
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it("does not apply when the toggle is already on", () => {
    const apply = vi.fn();
    const clear = vi.fn();
    const scheduler = new RetroHighlightScheduler(apply, clear, true);
    scheduler.setShown(true);

    scheduler.onToggle(true);

    expect(apply).not.toHaveBeenCalled();
    expect(clear).not.toHaveBeenCalled();
  });

  it("defers a hidden session until it is next shown", () => {
    const apply = vi.fn();
    const clear = vi.fn();
    const scheduler = new RetroHighlightScheduler(apply, clear, false);

    scheduler.onToggle(true);
    expect(apply).not.toHaveBeenCalled();

    scheduler.setShown(true);
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it("clears a deferred pass when highlighting is disabled", () => {
    const apply = vi.fn();
    const clear = vi.fn();
    const scheduler = new RetroHighlightScheduler(apply, clear, false);

    scheduler.onToggle(true); // hidden, so the pass is pending
    scheduler.onToggle(false); // disabled before the tab was shown
    scheduler.setShown(true);

    expect(apply).not.toHaveBeenCalled();
    // The pass was pending but no decoration existed, so clearing is still
    // safe and keeps the transition symmetric.
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it("does not clear when the feature was already off", () => {
    const apply = vi.fn();
    const clear = vi.fn();
    const scheduler = new RetroHighlightScheduler(apply, clear, false);

    scheduler.onToggle(false);

    expect(clear).not.toHaveBeenCalled();
  });
});
