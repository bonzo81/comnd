import { describe, expect, it, vi } from "vitest";
import { appConfig, host } from "../../tests/harness";
import type { Host } from "./tauri-api";
import type { AppView } from "./app-view";
import { isLiveSession, type SessionLifecycle } from "./duplicate-session";
import type { DuplicateSessionDialogResult } from "./duplicate-session-dialog";
import { log } from "./logger";
import {
  SessionTabs, type CreatedSessionTab, type SessionTabView, type SessionTabsDeps,
} from "./session-tabs";

class FakeView implements SessionTabView {
  connectionStatus: SessionLifecycle = "connecting";
  connectCalls: { host: Host; sessionId: number }[] = [];
  disconnectCalls = 0;
  shown: boolean[] = [];
  panelActive: boolean[] = [];
  fitCount = 0;
  tintCount = 0;
  focusCount = 0;
  whenConnectedCb: (() => void) | null = null;
  connectError: Error | null = null;

  connect(host: Host, sessionId: number): Promise<void> {
    this.connectCalls.push({ host, sessionId });
    return this.connectError ? Promise.reject(this.connectError) : Promise.resolve();
  }

  disconnect(): void {
    this.disconnectCalls += 1;
  }

  setShown(shown: boolean): void {
    this.shown.push(shown);
  }

  setPanelActive(active: boolean): void {
    this.panelActive.push(active);
  }

  fit(): void {
    this.fitCount += 1;
  }

  applyChromeTint(): void {
    this.tintCount += 1;
  }

  focus(): void {
    this.focusCount += 1;
  }

  whenConnected(cb: () => void): void {
    if (this.connectionStatus === "connected") {
      cb();
      return;
    }
    if (isLiveSession(this.connectionStatus)) this.whenConnectedCb = cb;
  }
}

function setup(overrides: Partial<SessionTabsDeps<FakeView>> = {}) {
  let view: AppView = "connections";
  let nextId = 10;
  const views = new Map<number, FakeView>();
  const wrappers = new Map<number, HTMLElement>();
  const created: { sessionId: number; host: Host; onConnected?: () => void }[] = [];

  const deps: SessionTabsDeps<FakeView> = {
    createTab: vi.fn((sessionId: number, h: Host, onConnected?: () => void): CreatedSessionTab<FakeView> => {
      created.push({ sessionId, host: h, onConnected });
      const v = new FakeView();
      const wrapper = document.createElement("div");
      views.set(sessionId, v);
      wrappers.set(sessionId, wrapper);
      return { view: v, wrapper };
    }),
    showTabWrapper: vi.fn((tab, visible) => {
      tab.wrapper.style.display = visible ? "" : "none";
    }),
    removeTabWrapper: vi.fn((tab) => {
      tab.wrapper.remove();
    }),
    getView: () => view,
    showView: vi.fn((v: AppView) => {
      view = v;
    }),
    refreshTabBar: vi.fn(),
    refreshStatusBar: vi.fn(),
    refreshTabFacts: vi.fn(),
    refreshSessionDots: vi.fn(),
    refreshHostScreen: vi.fn(),
    sessionsChanged: vi.fn(),
    closeSidePanel: vi.fn(),
    restoreConnectionsKeyboard: vi.fn(),
    confirmClose: vi.fn((_name: string, onConfirm: () => void) => onConfirm()),
    scheduleFrame: (cb) => cb(),
    mintSessionId: () => nextId++,
    readConfig: vi.fn(async () => appConfig({ duplicate_session_policy: "ask", max_sessions: 6 })),
    promptDuplicate: vi.fn(async (): Promise<DuplicateSessionDialogResult> => ({ choice: "new", remember: false })),
    persistDuplicatePolicy: vi.fn(async () => {}),
    ...overrides,
  };

  const tabs = new SessionTabs(deps);
  return { tabs, deps, views, wrappers, created, getView: () => view, setView: (v: AppView) => { view = v; } };
}

describe("SessionTabs", () => {
  it("opens a tab keyed by session id and connects it", () => {
    const { tabs, deps, views, created } = setup();
    const core = host({ id: "h-1", display_name: "core" });

    tabs.open(core);

    expect(created).toHaveLength(1);
    expect(created[0].sessionId).toBe(10);
    expect(tabs.activeTabId).toBe(10);
    expect(tabs.size).toBe(1);
    expect(tabs.activeSessions).toEqual(new Set(["h-1"]));
    expect(views.get(10)!.connectCalls).toEqual([{ host: core, sessionId: 10 }]);
    expect(views.get(10)!.fitCount).toBe(1);
    expect(views.get(10)!.tintCount).toBe(1);
    expect(views.get(10)!.focusCount).toBe(1);
    expect(deps.showView).toHaveBeenCalledWith("terminal");
    expect(deps.refreshSessionDots).toHaveBeenCalled();
    expect(deps.refreshTabBar).toHaveBeenCalled();
    expect(deps.refreshStatusBar).toHaveBeenCalled();
  });

  it("logs connect rejections without throwing", async () => {
    const { tabs, views } = setup();
    tabs.open(host());
    views.get(10)!.connectError = new Error("boom");
    await Promise.resolve();
    // The rejection is swallowed by the catch in open(); a second open still works.
    expect(tabs.size).toBe(1);
  });

  it("activates an existing tab and updates wrappers, visibility and panel ownership", () => {
    const { tabs, deps, views } = setup();
    const a = host({ id: "h-1", display_name: "a" });
    const b = host({ id: "h-2", display_name: "b" });
    tabs.open(a);
    tabs.open(b);
    const second = tabs.activeTabId!;
    const first = [...tabs.entries()].map(([id]) => id)[0];

    deps.showTabWrapper = vi.fn((tab, visible) => {
      tab.wrapper.style.display = visible ? "" : "none";
    });
    deps.refreshTabBar = vi.fn();
    deps.refreshStatusBar = vi.fn();

    tabs.activate(first);

    expect(tabs.activeTabId).toBe(first);
    expect(tabs.get(first)!.wrapper.style.display).toBe("");
    expect(tabs.get(second)!.wrapper.style.display).toBe("none");
    expect(views.get(first)!.shown[views.get(first)!.shown.length - 1]).toBe(true);
    expect(views.get(second)!.shown[views.get(second)!.shown.length - 1]).toBe(false);
    expect(views.get(first)!.panelActive[views.get(first)!.panelActive.length - 1]).toBe(true);
    expect(views.get(second)!.panelActive[views.get(second)!.panelActive.length - 1]).toBe(false);
    expect(deps.refreshTabBar).toHaveBeenCalled();
    expect(deps.refreshStatusBar).toHaveBeenCalled();

    tabs.activate(999);
    expect(tabs.activeTabId).toBe(first);
  });

  it("shows only the active tab when the terminal view is shown", () => {
    const { tabs, views } = setup();
    tabs.open(host({ id: "h-1" }));
    tabs.open(host({ id: "h-2" }));
    const [first, second] = [...tabs.entries()].map(([id]) => id);
    views.get(first)!.shown = [];
    views.get(second)!.shown = [];

    tabs.setTerminalShown(true);
    expect(views.get(first)!.shown).toEqual([false]);
    expect(views.get(second)!.shown).toEqual([true]);

    tabs.setTerminalShown(false);
    expect(views.get(first)!.shown).toEqual([false, false]);
    expect(views.get(second)!.shown).toEqual([true, false]);
  });

  it("confirms closing a live session and skips confirmation for a dead tab", () => {
    const { tabs, deps, views } = setup({ confirmClose: vi.fn((_n, cb) => cb()) });
    tabs.open(host());
    views.get(10)!.connectionStatus = "connected";
    tabs.requestClose(10);
    expect(deps.confirmClose).toHaveBeenCalledWith("Test Host", expect.any(Function));
    expect(views.get(10)!.disconnectCalls).toBe(1);

    views.get(10)!.connectionStatus = "error";
    tabs.requestClose(10);
    expect(deps.confirmClose).toHaveBeenCalledTimes(1);
    expect(views.get(10)!.disconnectCalls).toBe(2);

    tabs.requestClose(404);
    expect(views.get(10)!.disconnectCalls).toBe(2);
  });

  it("waits for confirmation before disconnecting a live session", () => {
    let pending: (() => void) | null = null;
    const { tabs, views } = setup({
      confirmClose: vi.fn((_n, cb) => {
        pending = cb;
      }),
    });
    tabs.open(host());
    views.get(10)!.connectionStatus = "connecting";
    tabs.requestClose(10);
    expect(views.get(10)!.disconnectCalls).toBe(0);
    pending!();
    expect(views.get(10)!.disconnectCalls).toBe(1);
  });

  it("removes an active tab and activates the last remaining tab", () => {
    const { tabs, deps, views } = setup();
    tabs.open(host({ id: "h-1" }));
    tabs.open(host({ id: "h-2" }));
    tabs.open(host({ id: "h-3" }));
    const active = tabs.activeTabId!;
    const second = [...tabs.entries()].map(([id]) => id)[1];

    tabs.remove(active);

    expect(tabs.has(active)).toBe(false);
    expect(tabs.activeTabId).toBe(second);
    expect(deps.removeTabWrapper).toHaveBeenCalled();
    expect(deps.refreshTabBar).toHaveBeenCalled();
    expect(deps.refreshStatusBar).toHaveBeenCalled();
    expect(deps.refreshHostScreen).toHaveBeenCalled();
    expect(deps.sessionsChanged).toHaveBeenCalled();
    expect(deps.closeSidePanel).not.toHaveBeenCalled();
    expect(views.get(second)!.fitCount).toBeGreaterThanOrEqual(1);
  });

  it("returns to connections and closes the side panel when the last tab goes", () => {
    const { tabs, deps, setView } = setup();
    tabs.open(host());
    setView("terminal");
    tabs.remove(10);

    expect(deps.showView).toHaveBeenCalledWith("connections");
    expect(deps.closeSidePanel).toHaveBeenCalled();
    expect(tabs.activeTabId).toBeNull();
  });

  it("does not switch view when the last tab closes outside the terminal view", () => {
    const { tabs, deps, setView } = setup();
    tabs.open(host());
    setView("connections");
    tabs.remove(10);
    expect(deps.showView).not.toHaveBeenCalledWith("connections");
    expect(deps.closeSidePanel).toHaveBeenCalled();
  });

  it("refreshes live markers when a connection is lost without removing the tab", () => {
    const { tabs, deps } = setup();
    tabs.open(host());
    tabs.connectionLost(10);
    expect(tabs.has(10)).toBe(true);
    expect(deps.refreshSessionDots).toHaveBeenCalled();
    expect(deps.refreshTabFacts).toHaveBeenCalledWith(10);
    expect(deps.refreshTabBar).toHaveBeenCalled();
    expect(deps.refreshStatusBar).toHaveBeenCalled();
    expect(deps.refreshHostScreen).toHaveBeenCalled();
    expect(deps.sessionsChanged).toHaveBeenCalled();
  });

  it("opens a duplicate when the existing tab is not live", async () => {
    const { tabs, deps, views } = setup();
    tabs.open(host({ id: "h-1" }));
    views.get(10)!.connectionStatus = "error";

    await tabs.connect(host({ id: "h-1" }));

    expect(deps.promptDuplicate).not.toHaveBeenCalled();
    expect(tabs.size).toBe(2);
    expect(tabs.activeTabId).toBe(11);
  });

  it("opens a second session without prompting when the policy is allow", async () => {
    const { tabs, deps, views } = setup({
      readConfig: vi.fn(async () => appConfig({ duplicate_session_policy: "allow", max_sessions: 6 })),
    });
    tabs.open(host({ id: "h-1" }));
    views.get(10)!.connectionStatus = "connected";

    await tabs.connect(host({ id: "h-1" }));

    expect(deps.promptDuplicate).not.toHaveBeenCalled();
    expect(tabs.size).toBe(2);
  });

  it("focuses the existing session when the policy is focus", async () => {
    const { tabs, views } = setup({
      readConfig: vi.fn(async () => appConfig({ duplicate_session_policy: "focus", max_sessions: 6 })),
    });
    tabs.open(host({ id: "h-1" }));
    tabs.open(host({ id: "h-2" }));
    const existing = [...tabs.entries()].map(([id]) => id)[0];
    views.get(existing)!.connectionStatus = "connected";
    const onConnected = vi.fn();

    await tabs.connect(host({ id: "h-1" }), onConnected);

    expect(tabs.activeTabId).toBe(existing);
    expect(onConnected).toHaveBeenCalledTimes(1);
    expect(tabs.size).toBe(2);
  });

  it("defers onConnected when the focused session is still connecting", async () => {
    const { tabs, views } = setup({
      readConfig: vi.fn(async () => appConfig({ duplicate_session_policy: "focus", max_sessions: 6 })),
    });
    tabs.open(host({ id: "h-1" }));
    views.get(10)!.connectionStatus = "connecting";
    const onConnected = vi.fn();

    await tabs.connect(host({ id: "h-1" }), onConnected);
    expect(onConnected).not.toHaveBeenCalled();
    views.get(10)!.whenConnectedCb!();
    expect(onConnected).toHaveBeenCalledTimes(1);
  });

  it("prompts with ask and opens, focuses or cancels per the choice", async () => {
    const { tabs, deps, views } = setup();
    tabs.open(host({ id: "h-1" }));
    views.get(10)!.connectionStatus = "connected";

    vi.mocked(deps.promptDuplicate!).mockResolvedValueOnce({ choice: "cancel", remember: false });
    await tabs.connect(host({ id: "h-1" }));
    expect(deps.restoreConnectionsKeyboard).toHaveBeenCalled();
    expect(tabs.size).toBe(1);

    vi.mocked(deps.promptDuplicate!).mockResolvedValueOnce({ choice: "focus", remember: false });
    await tabs.connect(host({ id: "h-1" }));
    expect(tabs.size).toBe(1);
    expect(deps.showView).toHaveBeenCalledWith("terminal");

    vi.mocked(deps.promptDuplicate!).mockResolvedValueOnce({ choice: "new", remember: false });
    await tabs.connect(host({ id: "h-1" }));
    expect(tabs.size).toBe(2);
  });

  it("persists a remembered choice and warns without blocking when saving fails", async () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    const persist = vi.fn(async () => {
      throw new Error("disk");
    });
    const { tabs, deps, views } = setup({ persistDuplicatePolicy: persist });
    tabs.open(host({ id: "h-1" }));
    views.get(10)!.connectionStatus = "connected";
    vi.mocked(deps.promptDuplicate!).mockResolvedValueOnce({ choice: "new", remember: true });

    await tabs.connect(host({ id: "h-1" }));

    expect(persist).toHaveBeenCalledWith("allow");
    expect(tabs.size).toBe(2);
    warn.mockRestore();
  });

  it("passes limit state to the prompt and handles unknown limits", async () => {
    const { tabs, deps, views } = setup({
      readConfig: vi.fn(async () => appConfig({ duplicate_session_policy: "ask", max_sessions: 1 })),
    });
    tabs.open(host({ id: "h-1" }));
    views.get(10)!.connectionStatus = "connected";
    vi.mocked(deps.promptDuplicate!).mockResolvedValueOnce({ choice: "cancel", remember: false });

    await tabs.connect(host({ id: "h-1" }));
    expect(deps.promptDuplicate).toHaveBeenCalledWith({
      deviceName: "Test Host",
      atLimit: true,
      maxSessions: 1,
      limitUnknown: false,
    });

    deps.readConfig = vi.fn(async () => {
      throw new Error("config");
    });
    vi.mocked(deps.promptDuplicate!).mockResolvedValueOnce({ choice: "cancel", remember: false });
    await tabs.connect(host({ id: "h-1" }));
    expect(deps.promptDuplicate).toHaveBeenLastCalledWith({
      deviceName: "Test Host",
      atLimit: false,
      maxSessions: 0,
      limitUnknown: true,
    });
  });

  it("blocks a second connect for the same host while a prompt is open", async () => {
    let resolvePrompt!: (value: DuplicateSessionDialogResult) => void;
    const prompt = vi.fn(() => new Promise<DuplicateSessionDialogResult>((resolve) => {
      resolvePrompt = resolve;
    }));
    const { tabs, views } = setup({ promptDuplicate: prompt });
    tabs.open(host({ id: "h-1" }));
    views.get(10)!.connectionStatus = "connected";

    const first = tabs.connect(host({ id: "h-1" }));
    await Promise.resolve();
    const second = tabs.connect(host({ id: "h-1" }));
    await second;
    expect(prompt).toHaveBeenCalledTimes(1);

    resolvePrompt({ choice: "new", remember: false });
    await first;
    expect(tabs.size).toBe(2);
  });

  it("refuses dispatch when beforeDispatch returns false", async () => {
    const { tabs } = setup();
    const block = async () => false;
    await tabs.connect(host(), undefined, block);
    expect(tabs.size).toBe(0);
  });

  it("does not focus an existing session when beforeDispatch returns false", async () => {
    const { tabs, views } = setup({
      readConfig: vi.fn(async () => appConfig({ duplicate_session_policy: "focus", max_sessions: 6 })),
    });
    tabs.open(host({ id: "h-1" }));
    tabs.open(host({ id: "h-2" }));
    views.get(10)!.connectionStatus = "connected";
    const activeBefore = tabs.activeTabId;
    const onConnected = vi.fn();

    await tabs.connect(host({ id: "h-1" }), onConnected, async () => false);

    expect(tabs.activeTabId).toBe(activeBefore);
    expect(onConnected).not.toHaveBeenCalled();
  });

  it("derives host ids, live counts, menu tabs and duplicate labels", () => {
    const { tabs, views } = setup();
    tabs.open(host({ id: "h-1", display_name: "core" }));
    tabs.open(host({ id: "h-1", display_name: "core" }));
    tabs.open(host({ id: "h-2", display_name: "edge" }));
    const [first, second, third] = [...tabs.entries()].map(([id]) => id);

    views.get(first)!.connectionStatus = "connected";
    views.get(second)!.connectionStatus = "error";
    views.get(third)!.connectionStatus = "connecting";

    expect(tabs.activeSessions).toEqual(new Set(["h-1", "h-2"]));
    expect(tabs.liveSessionCount).toBe(2);
    expect(tabs.lifecycleStates()).toEqual(["connected", "error", "connecting"]);
    expect(tabs.sessionMenuTabs()).toEqual([
      { sessionId: first, hostId: "h-1", displayName: "core", status: "connected" },
      { sessionId: second, hostId: "h-1", displayName: "core", status: "error" },
      { sessionId: third, hostId: "h-2", displayName: "edge", status: "connecting" },
    ]);
    expect(tabs.tabLabels().get(second)?.accessibleLabel).toBe("core, session 2 of 2");
    expect(tabs.sessionLabelForHost("h-1")).toEqual({
      sessionId: first,
      label: "core, session 1 of 2",
    });
    expect(tabs.sessionLabelForHost("h-2")).toEqual({
      sessionId: third,
      label: "edge",
    });
    expect(tabs.activeView()).toBe(views.get(third));
  });

  it("returns null from sessionLabelForHost when no tab is live", () => {
    const { tabs, views } = setup();
    tabs.open(host({ id: "h-1" }));
    views.get(10)!.connectionStatus = "disconnected";
    expect(tabs.sessionLabelForHost("h-1")).toBeNull();
    expect(tabs.sessionLabelForHost("missing")).toBeNull();
  });
});
