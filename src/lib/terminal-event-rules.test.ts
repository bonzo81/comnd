import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHarness } from "../../tests/harness";
import {
  __resetTerminalEventsLoader,
  applyTerminalEvents,
  defaultTerminalEvents,
  getTerminalEvents,
  loadTerminalEvents,
  type TerminalEventConfig,
} from "./terminal-event-rules";

function savedEvents(): TerminalEventConfig {
  return {
    enabled: true,
    rules: [
      {
        id: "hidden", name: "Hidden", color: "#123456", type: "contains",
        values: ["secret"], platforms: ["*"], case_sensitive: false, visible: false,
      },
    ],
  };
}

describe("terminal event config loader", () => {
  beforeEach(() => {
    applyTerminalEvents(defaultTerminalEvents());
    __resetTerminalEventsLoader();
  });

  afterEach(() => {
    applyTerminalEvents(defaultTerminalEvents());
    __resetTerminalEventsLoader();
    vi.restoreAllMocks();
  });

  it("applies saved events after a deferred read and only reads once", async () => {
    const h = createHarness();
    let resolveConfig!: (value: ReturnType<typeof h.fixtures.appConfig>) => void;
    h.ipc.mockImpl("get_app_config", () => new Promise((resolve) => { resolveConfig = resolve; }));
    const loading = loadTerminalEvents();
    await vi.waitFor(() => expect(h.ipc.calls("get_app_config")).toHaveLength(1));
    expect(getTerminalEvents().rules.some((rule) => rule.id === "hidden")).toBe(false);
    resolveConfig(h.fixtures.appConfig({ terminal_events: savedEvents() }));
    await loading;
    expect(getTerminalEvents().rules).toEqual(savedEvents().rules);
    await loadTerminalEvents();
    expect(h.ipc.calls("get_app_config")).toHaveLength(1);
  });

  it("keeps an optimistic apply when a stale startup read resolves later", async () => {
    const h = createHarness();
    let resolveConfig!: (value: ReturnType<typeof h.fixtures.appConfig>) => void;
    h.ipc.mockImpl("get_app_config", () => new Promise((resolve) => { resolveConfig = resolve; }));
    const loading = loadTerminalEvents();
    await vi.waitFor(() => expect(h.ipc.calls("get_app_config")).toHaveLength(1));
    const fresh = savedEvents();
    fresh.rules[0].visible = true;
    applyTerminalEvents(fresh);
    resolveConfig(h.fixtures.appConfig({ terminal_events: savedEvents() }));
    await loading;
    expect(getTerminalEvents().rules[0].visible).toBe(true);
  });

  it("treats an explicit apply as loaded even when it matches the current config", async () => {
    const h = createHarness();
    applyTerminalEvents(defaultTerminalEvents());
    await loadTerminalEvents();
    expect(h.ipc.calls("get_app_config")).toHaveLength(0);
  });

  it("retries loading after a failed read", async () => {
    const h = createHarness();
    let attempts = 0;
    h.ipc.mockImpl("get_app_config", () => {
      attempts += 1;
      if (attempts === 1) return Promise.reject(new Error("offline"));
      return h.fixtures.appConfig({ terminal_events: savedEvents() });
    });
    await expect(loadTerminalEvents()).rejects.toThrow("offline");
    await loadTerminalEvents();
    expect(attempts).toBe(2);
    expect(getTerminalEvents().rules.some((rule) => rule.id === "hidden")).toBe(true);
  });
});
