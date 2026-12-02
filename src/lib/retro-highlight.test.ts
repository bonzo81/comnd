import { describe, expect, it, vi } from "vitest";
import type { IBuffer, IBufferCell, IBufferLine, IDecoration, IMarker, IDecorationOptions } from "@xterm/xterm";
import type { HighlightRule } from "./highlight-rules";
import {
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

function fakeLine(cells: CellSpec[]): IBufferLine {
  const text = cells.map((cell) => cell.chars).join("");
  const objects = cells.map((cell) => ({
    getWidth: () => cell.width ?? 1,
    getChars: () => cell.chars,
    isFgDefault: () => cell.fgDefault ?? true,
    isBgDefault: () => cell.bgDefault ?? true,
  })) as unknown as IBufferCell[];

  return {
    length: cells.length,
    isWrapped: false,
    translateToString: () => text,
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

  const terminal = {
    buffer: { active: buffer },
    registerMarker: (offset: number) => {
      const cursorRow = buffer.baseY + buffer.cursorY;
      const marker = {
        id: registrations.length,
        line: cursorRow + offset,
        isDisposed: false,
        dispose() {
          marker.isDisposed = true;
          marker.line = -1;
        },
        onDispose: () => ({ dispose() {} }),
      };
      return marker as unknown as IMarker;
    },
    registerDecoration: (options: IDecorationOptions) => {
      const decoration = {
        marker: options.marker,
        options,
        element: undefined,
        isDisposed: false,
        onRender: () => ({ dispose() {} }),
        onDispose: () => ({ dispose() {} }),
        dispose() {
          decoration.isDisposed = true;
          decoration.marker.dispose();
        },
      };
      const marker = options.marker;
      registrations.push({
        offset: marker.line - (buffer.baseY + buffer.cursorY),
        options,
      });
      decorations.push(decoration as unknown as IDecoration);
      return decoration as unknown as IDecoration;
    },
  };

  return { terminal: terminal as unknown as RetroTerminal, registrations, decorations };
}

const RULES: HighlightRule[] = [
  { pattern: /error/gi, color: "red", priority: 1 },
  { pattern: /\d+\.\d+\.\d+\.\d+/g, color: "yellow", priority: 2 },
  { pattern: /\bup\b/g, color: "green", priority: 3 },
];

describe("planRetroWindow", () => {
  const lineBuffer = (rows: number, lineLength: number): PlannerBuffer => ({
    length: rows,
    getLine: () => ({ translateToString: () => "x".repeat(lineLength) }),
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
});

describe("RetroHighlightScheduler", () => {
  it("applies once on off -> on and does nothing when turned off", () => {
    const apply = vi.fn();
    const scheduler = new RetroHighlightScheduler(apply, false);
    scheduler.setShown(true);

    scheduler.onToggle(true);
    scheduler.onToggle(false);
    scheduler.onToggle(false);

    expect(apply).toHaveBeenCalledTimes(1);
  });

  it("does not apply when the toggle is already on", () => {
    const apply = vi.fn();
    const scheduler = new RetroHighlightScheduler(apply, true);
    scheduler.setShown(true);

    scheduler.onToggle(true);

    expect(apply).not.toHaveBeenCalled();
  });

  it("defers a hidden session until it is next shown", () => {
    const apply = vi.fn();
    const scheduler = new RetroHighlightScheduler(apply, false);

    scheduler.onToggle(true);
    expect(apply).not.toHaveBeenCalled();

    scheduler.setShown(true);
    expect(apply).toHaveBeenCalledTimes(1);
  });
});
