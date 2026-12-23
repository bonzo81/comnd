import { afterEach, describe, expect, it, vi } from "vitest";
import type { IDecoration, IDecorationOptions, IMarker } from "@xterm/xterm";
import { createTerminalFake } from "../../tests/harness";
import { applyTerminalEvents, defaultTerminalEvents, eventApplies, matchesEvent } from "./terminal-event-rules";
import { TEMPORARY_COLORS, TEMPORARY_LIMIT, TerminalEvents } from "./terminal-events";

afterEach(() => {
  applyTerminalEvents(defaultTerminalEvents());
  vi.useRealTimers();
});

describe("terminal event matching", () => {
  it("uses literal values, explicit case sensitivity and platform assignments", () => {
    const rule = { ...defaultTerminalEvents().rules[1], values: ["Error.[x]"], platforms: ["cisco-iosxe", "cisco-nxos"] };
    expect(matchesEvent(rule, "error.[x]: failed", false)).toBe(true);
    expect(matchesEvent(rule, "errorZx: failed", false)).toBe(false);
    expect(matchesEvent({ ...rule, case_sensitive: true }, "error.[x]: failed", false)).toBe(false);
    expect(matchesEvent({ ...rule, case_sensitive: true }, "Error.[x]: failed", false)).toBe(true);
    expect(eventApplies(rule, "cisco-nxos")).toBe(true);
    expect(eventApplies(rule, "juniper-junos")).toBe(false);
    expect(matchesEvent({ ...rule, type: "prefix" }, "before Error.[x]", false)).toBe(false);
    expect(matchesEvent(rule, "Error.[x]", true)).toBe(false);
  });
});

function setup(text: string[], prepare?: (config: ReturnType<typeof defaultTerminalEvents>) => void) {
  vi.useFakeTimers();
  const config = defaultTerminalEvents();
  config.enabled = true;
  prepare?.(config);
  applyTerminalEvents(config);
  const fake = createTerminalFake({ cursorY: text.length });
  let markerId = 0;
  const markers: IMarker[] = [];
  const wraps = new Set<number>();
  const decorations: IDecorationOptions[] = [];
  /** Parallel to `decorations`: the dispose spy of each registered mark. */
  const disposers: ReturnType<typeof vi.fn>[] = [];
  const rendered: HTMLElement[] = [];
  Object.defineProperties(fake.terminal.buffer, {
    normal: { value: fake.buffer },
  });
  Object.defineProperty(fake.buffer, "type", { value: "normal", configurable: true });
  fake.buffer.getLine = (row) => row < text.length
    ? { translateToString: (trimRight = false) => trimRight ? text[row].trimEnd() : text[row], isWrapped: wraps.has(row) } : undefined;
  vi.spyOn(fake.terminal, "registerMarker").mockImplementation((offset = 0) => {
    const listeners = new Set<() => void>();
    const marker: IMarker = {
      id: ++markerId, line: fake.buffer.baseY + fake.buffer.cursorY + offset, isDisposed: false,
      onDispose: (listener) => { listeners.add(listener); return { dispose: () => listeners.delete(listener) }; },
      dispose: () => {
        if (marker.isDisposed) return;
        Object.defineProperty(marker, "isDisposed", { value: true });
        for (const listener of listeners) listener();
      },
    };
    markers.push(marker);
    return marker;
  });
  vi.spyOn(fake.terminal, "registerDecoration").mockImplementation((options) => {
    decorations.push(options);
    const index = decorations.length - 1;
    const dispose = vi.fn();
    disposers.push(dispose);
    return {
      isDisposed: false,
      dispose,
      onRender: (callback: (element: HTMLElement) => void) => {
        const element = document.createElement("span");
        rendered[index] = element;
        callback(element);
        return { dispose: () => {} };
      },
    } as unknown as IDecoration;
  });
  const changed = vi.fn();
  const events = new TerminalEvents(fake.terminal, changed);
  events.configure("linux-bash");
  return { fake, events, text, markers, wraps, decorations, disposers, rendered, config };
}

describe("session terminal events", () => {
  it("keeps live filters and text search synchronized with native ruler decorations", () => {
    const { events, decorations, fake } = setup(["ERROR: disk full", "warning: warm", "normal"]);
    vi.runAllTimers();
    const snapshot = events.snapshot();
    expect(snapshot.total).toBe(2);
    expect(decorations.map((decoration) => decoration.overviewRulerOptions?.color)).toEqual(["#f87171", "#fbbf24"]);
    events.filter(snapshot.owner, "", "errors", false);
    expect(events.snapshot().items.map((item) => item.ruleId)).toEqual(["warnings"]);
    events.filter(snapshot.owner, "disk", "errors", true, "edit-7");
    expect(events.snapshot().total).toBe(1);
    expect(events.snapshot().queryId).toBe("edit-7");
    const navigate = vi.spyOn(fake.terminal, "scrollToLine");
    events.navigate(snapshot.owner, "next");
    expect(navigate).toHaveBeenCalledWith(0);
    events.filter("another-session", "nothing");
    expect(events.snapshot().total).toBe(1);
    events.dispose();
  });

  it("adds session-only matches with distinct automatic colors, toggles and removes them", () => {
    const { events, decorations, disposers } = setup(["10.0.0.1 unreachable", "10.0.0.2 unreachable"]);
    vi.runAllTimers();
    const owner = events.snapshot().owner;
    expect(events.addTemporary(owner, "10.0.0.1")).toBe(true);
    expect(events.addTemporary(owner, "10.0.0.2")).toBe(true);
    expect(events.addTemporary(owner, "10.0.0.1")).toBe(false);
    expect(events.addTemporary(owner, "   ")).toBe(false);
    expect(events.addTemporary("another-session", "ignored")).toBe(false);
    vi.runAllTimers();
    const snapshot = events.snapshot();
    const temporary = snapshot.filters.filter((filter) => filter.temporary);
    expect(temporary.map((filter) => filter.name)).toEqual(["10.0.0.1", "10.0.0.2"]);
    expect(new Set(temporary.map((filter) => filter.color)).size).toBe(2);
    expect(snapshot.items.some((item) => item.ruleId === temporary[0].id)).toBe(true);
    const marks = decorations
      .map((decoration, index) => ({ color: decoration.overviewRulerOptions?.color, index }))
      .filter((mark) => mark.color === temporary[0].color);
    expect(marks).toHaveLength(1);

    events.filter(owner, "", temporary[0].id, false);
    expect(events.snapshot().items.some((item) => item.ruleId === temporary[0].id)).toBe(false);
    expect(disposers[marks[0].index]).toHaveBeenCalled();
    expect(decorations.some((decoration) => decoration.overviewRulerOptions?.color === temporary[1].color)).toBe(true);
    events.removeTemporary(owner, temporary[0].id);
    vi.runAllTimers();
    const remaining = events.snapshot();
    expect(remaining.filters.some((filter) => filter.id === temporary[0].id)).toBe(false);
    expect(remaining.items.some((item) => item.ruleId === temporary[0].id)).toBe(false);
    expect(remaining.filters.find((filter) => filter.id === temporary[1].id)!.name).toBe("10.0.0.2");
    events.dispose();
  });

  it("avoids colours used by saved event rules for any platform", () => {
    const { events, config } = setup(["10.0.0.1 unreachable"]);
    const owner = events.snapshot().owner;
    const otherPlatformRule = config.rules.find((rule) => rule.id === "pools")!;
    otherPlatformRule.platforms = ["f5-tmos"];
    otherPlatformRule.color = "#f472b6";
    applyTerminalEvents(config);
    expect(events.addTemporary(owner, "10.0.0.1")).toBe(true);
    vi.runAllTimers();
    const temporary = events.snapshot().filters.find((filter) => filter.temporary)!;
    const savedColors = new Set(config.rules.map((rule) => rule.color.toLowerCase()));
    expect(savedColors.has("#f472b6")).toBe(true);
    expect(temporary.color.toLowerCase()).not.toBe("#f472b6");
    expect(savedColors.has(temporary.color.toLowerCase())).toBe(false);
    events.dispose();
  });

  it("keeps all temporary event colours distinct up to the session limit", () => {
    const { events, config } = setup([]);
    const owner = events.snapshot().owner;
    const originalPalette = ["#f87171", "#fbbf24", "#4ade80", "#38bdf8", "#a78bfa", "#f472b6", "#2dd4bf", "#fb923c"];
    config.rules.forEach((rule, index) => { rule.color = originalPalette[index % originalPalette.length]; });
    applyTerminalEvents(config);
    for (let index = 0; index < TEMPORARY_LIMIT; index++) {
      expect(events.addTemporary(owner, `temp-${index}`)).toBe(true);
    }
    expect(events.addTemporary(owner, "too-many")).toBe(false);
    const temporary = events.snapshot().filters.filter((filter) => filter.temporary);
    expect(temporary).toHaveLength(TEMPORARY_LIMIT);
    const colors = temporary.map((filter) => filter.color.toLowerCase());
    expect(new Set(colors).size).toBe(TEMPORARY_LIMIT);
    const savedColors = new Set(config.rules.map((rule) => rule.color.toLowerCase()));
    expect(colors.some((color) => savedColors.has(color))).toBe(false);
    events.dispose();
  });

  it("generates distinct colours after saved rules occupy the palette and first generated colour", () => {
    const { events, config } = setup([]);
    const owner = events.snapshot().owner;
    const occupiedColors = [...TEMPORARY_COLORS, "#cc3333"];
    config.rules = occupiedColors.map((color, index) => ({
      ...config.rules[0],
      id: `occupied-${index}`,
      name: `Occupied ${index}`,
      color,
      values: [`occupied-${index}`],
    }));
    applyTerminalEvents(config);
    for (let index = 0; index < TEMPORARY_LIMIT; index++) {
      expect(events.addTemporary(owner, `temp-${index}`)).toBe(true);
    }
    const temporary = events.snapshot().filters.filter((filter) => filter.temporary);
    expect(temporary).toHaveLength(TEMPORARY_LIMIT);
    const colors = temporary.map((filter) => filter.color.toLowerCase());
    expect(new Set(colors).size).toBe(TEMPORARY_LIMIT);
    const savedColors = new Set(config.rules.map((rule) => rule.color.toLowerCase()));
    expect(colors.some((color) => savedColors.has(color))).toBe(false);
    expect(colors.every((color) => /^#[0-9a-f]{6}$/.test(color))).toBe(true);
    expect(colors).not.toContain("#cc3333");
    events.dispose();
  });

  it("highlights the clicked event's whole line and moves the highlight with the selection", () => {
    const { events, decorations, disposers, rendered, fake } = setup(["error: first", "error: second"]);
    vi.runAllTimers();
    const owner = events.snapshot().owner;
    const items = events.snapshot().items;
    const lineHighlights = () => decorations
      .map((options, index) => ({ options, index }))
      .filter(({ options }) => !options.overviewRulerOptions)
      .map(({ index }) => index);
    expect(lineHighlights()).toHaveLength(0);

    events.navigate(owner, items[0].id);
    const [first] = lineHighlights();
    expect(decorations[first]).toMatchObject({ x: 0, width: fake.cols, layer: "top" });
    expect(rendered[first].classList.contains("terminal-event-highlight")).toBe(true);

    events.navigate(owner, items[1].id);
    expect(disposers[first]).toHaveBeenCalled();
    expect(events.snapshot().selected).toBe(items[1].id);
    const second = lineHighlights().find((index) => index !== first)!;

    events.filter(owner, "", "errors", false);
    expect(disposers[second]).toHaveBeenCalled();
    expect(events.snapshot().selected).toBeNull();
    events.dispose();
  });

  it("rescans from the first row when a temporary event arrives mid-pass", () => {
    const { events } = setup(Array.from({ length: 700 }, (_, index) => `error: ${index}`));
    // One pass covers 512 rows and leaves a continuation marker behind.
    vi.advanceTimersByTime(40);
    expect(events.snapshot().total).toBe(512);
    const owner = events.snapshot().owner;
    events.addTemporary(owner, "error: 0");
    vi.runAllTimers();
    // Row 0 sits before the interrupted pass's resume point, so only a restart
    // from the first row can match it.
    const temporary = events.snapshot().filters.find((filter) => filter.temporary)!;
    expect(temporary.count).toBe(1);
    events.dispose();
  });

  it("drops events when native markers expire, including a terminal clear", () => {
    const { events, markers, fake } = setup(["error: first", "error: second"]);
    vi.runAllTimers();
    const first = events.snapshot().items[0];
    markers.find((marker) => marker.id === Number(first.id.split(":")[0]))!.dispose();
    fake.buffer.getLine = () => undefined;
    vi.runAllTimers();
    expect(events.snapshot().items).toHaveLength(0);
    events.dispose();
  });

  it("joins wrapped output and re-evaluates case-sensitive rule edits", () => {
    const { events, wraps, config } = setup(["ERROR: ", "wrapped"]);
    wraps.add(1);
    vi.runAllTimers();
    expect(events.snapshot().items[0].text).toBe("ERROR: wrapped");
    config.rules[1].case_sensitive = true;
    applyTerminalEvents(config);
    vi.runAllTimers();
    expect(events.snapshot().total).toBe(0);
    events.dispose();
  });

  it("marks only observed submissions and reads their text from completed remote echo", () => {
    const { events, fake, text } = setup([]);
    events.noteCommand();
    text.push("router# show version");
    fake.buffer.cursorY = 1;
    fake.emitWriteParsed();
    vi.runAllTimers();
    expect(events.snapshot().items.map((item) => item.ruleId)).toEqual(["commands"]);
    text.push("Password:");
    fake.buffer.cursorY = 2;
    fake.emitWriteParsed();
    vi.runAllTimers();
    expect(events.snapshot().items.filter((item) => item.ruleId === "commands")).toHaveLength(1);
    events.dispose();
  });

  it("collects large output in bounded passes and never scans the alternate screen", () => {
    const { events, fake, text } = setup(Array.from({ length: 1200 }, (_, index) => `error: ${index}`));
    vi.runAllTimers();
    expect(events.snapshot().total).toBe(1200);
    expect(events.snapshot().items).toHaveLength(200);
    Object.defineProperty(fake.buffer, "type", { value: "alternate", configurable: true });
    text.push("error: alternate");
    fake.buffer.cursorY++;
    fake.emitWriteParsed();
    vi.runAllTimers();
    expect(events.snapshot().total).toBe(1200);
    events.dispose();
  });

  it("keeps live visibility when saved defaults change and updates marker colors", () => {
    const { events, config, decorations } = setup(["error: first"]);
    vi.runAllTimers();
    config.rules[1].visible = false;
    config.rules[1].color = "#123456";
    applyTerminalEvents(config);
    vi.runAllTimers();
    expect(events.snapshot().filters.find((filter) => filter.id === "errors")!.checked).toBe(true);
    expect(decorations[decorations.length - 1]?.overviewRulerOptions?.color).toBe("#123456");
    events.dispose();
  });

  it("omits a rule saved hidden from filters, rows and ruler marks", () => {
    const { events, decorations } = setup(["error: hidden"], (config) => {
      config.rules.find((rule) => rule.id === "errors")!.visible = false;
    });
    vi.runAllTimers();
    const snapshot = events.snapshot();
    expect(snapshot.filters.some((filter) => filter.id === "errors")).toBe(false);
    expect(snapshot.filters.some((filter) => filter.id === "interfaces")).toBe(false);
    expect(snapshot.items).toEqual([]);
    expect(snapshot.total).toBe(0);
    expect(decorations).toHaveLength(0);
    events.dispose();
  });

  it("keeps a live filter chip visible when switched off during the session", () => {
    const { events } = setup(["error: live"]);
    vi.runAllTimers();
    const owner = events.snapshot().owner;
    events.filter(owner, "", "errors", false);
    const snapshot = events.snapshot();
    expect(snapshot.filters.find((filter) => filter.id === "errors")).toMatchObject({ checked: false });
    expect(snapshot.items).toEqual([]);
    events.dispose();
  });
});
