import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppView } from "./app-view";
import { bindGlobalShortcuts, type GlobalShortcutDeps } from "./global-shortcuts";

let unbind: (() => void) | null = null;

afterEach(() => {
  unbind?.();
  unbind = null;
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

function setup(initial: { view?: AppView; active?: number | null; navCollapsed?: boolean } = {}) {
  let view: AppView = initial.view ?? "terminal";
  let active = initial.active === undefined ? 1 : initial.active;
  let navCollapsed = initial.navCollapsed ?? false;

  const deps: Required<GlobalShortcutDeps> = {
    getView: vi.fn(() => view),
    getActiveSessionId: vi.fn(() => active),
    showView: vi.fn((next: AppView) => { view = next; }),
    detachSession: vi.fn(),
    closeSessionTab: vi.fn(),
    openNewConnection: vi.fn(),
    isNavCollapsed: vi.fn(() => navCollapsed),
    setNavCollapsed: vi.fn((collapsed: boolean) => { navCollapsed = collapsed; }),
    focusSearch: vi.fn(),
    toggleShortcutsModal: vi.fn(),
    cycleSidePanel: vi.fn(),
    getFontSize: vi.fn(() => 14),
    setFontSize: vi.fn(),
  };

  unbind = bindGlobalShortcuts(deps);
  return {
    deps,
    setView: (next: AppView) => { view = next; },
    setActive: (next: number | null) => { active = next; },
    getNavCollapsed: () => navCollapsed,
  };
}

function press(key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key, cancelable: true, bubbles: true, ...init });
  window.dispatchEvent(event);
  return event;
}

describe("bindGlobalShortcuts", () => {
  it("prevents the browser default for Ctrl+W in the terminal but never routes it", () => {
    const h = setup({ view: "terminal", active: 7 });
    const event = press("w", { ctrlKey: true });

    expect(event.defaultPrevented).toBe(true);
    expect(h.deps.showView).not.toHaveBeenCalled();
    expect(h.deps.cycleSidePanel).not.toHaveBeenCalled();
    expect(h.deps.closeSessionTab).not.toHaveBeenCalled();
    expect(h.deps.setFontSize).not.toHaveBeenCalled();
  });

  it("leaves Ctrl+W alone outside the terminal view", () => {
    const h = setup({ view: "connections", active: 7 });
    const event = press("w", { ctrlKey: true });

    expect(event.defaultPrevented).toBe(false);
    expect(h.deps.closeSessionTab).not.toHaveBeenCalled();
  });

  it("still passes Ctrl+Shift+W to the close-session-tab action", () => {
    const h = setup({ view: "terminal", active: 7 });
    const event = press("W", { ctrlKey: true, shiftKey: true });

    expect(event.defaultPrevented).toBe(true);
    expect(h.deps.closeSessionTab).toHaveBeenCalledWith(7);
  });

  it("maps Ctrl+Shift+Q to closing the active session tab too", () => {
    const h = setup({ view: "terminal", active: 9 });
    const event = press("Q", { ctrlKey: true, shiftKey: true });

    expect(event.defaultPrevented).toBe(true);
    expect(h.deps.closeSessionTab).toHaveBeenCalledWith(9);
  });

  it("does not close or preventDefault when no session tab is active", () => {
    const h = setup({ view: "terminal", active: null });
    const event = press("W", { ctrlKey: true, shiftKey: true });

    expect(event.defaultPrevented).toBe(false);
    expect(h.deps.closeSessionTab).not.toHaveBeenCalled();
  });

  it("cycles the side panel from the terminal when a session is active", () => {
    const h = setup({ view: "terminal", active: 5 });
    const event = press("B", { ctrlKey: true, shiftKey: true });

    expect(event.defaultPrevented).toBe(true);
    expect(h.deps.cycleSidePanel).toHaveBeenCalledTimes(1);
  });

  it("ignores the side-panel shortcut without an active session or outside the terminal", () => {
    const h = setup({ view: "terminal", active: null });
    const first = press("B", { ctrlKey: true, shiftKey: true });
    expect(first.defaultPrevented).toBe(false);
    expect(h.deps.cycleSidePanel).not.toHaveBeenCalled();

    h.setActive(5);
    h.setView("connections");
    const second = press("B", { ctrlKey: true, shiftKey: true });
    expect(second.defaultPrevented).toBe(false);
    expect(h.deps.cycleSidePanel).not.toHaveBeenCalled();
  });

  it("opens the Knowledge Base from the connections view", () => {
    const h = setup({ view: "connections" });
    const event = press("K", { ctrlKey: true, shiftKey: true });

    expect(event.defaultPrevented).toBe(true);
    expect(h.deps.detachSession).not.toHaveBeenCalled();
    expect(h.deps.showView).toHaveBeenCalledWith("knowledge-base");
  });

  it("detaches the active terminal session before opening the Knowledge Base", () => {
    const h = setup({ view: "terminal", active: 12 });
    const event = press("K", { ctrlKey: true, shiftKey: true });

    expect(event.defaultPrevented).toBe(true);
    expect(h.deps.detachSession).toHaveBeenCalledWith(12);
    expect(h.deps.showView).toHaveBeenCalledWith("knowledge-base");
    const detachOrder = (h.deps.detachSession as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0];
    const showOrder = (h.deps.showView as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0];
    expect(detachOrder).toBeLessThan(showOrder);
  });

  it("returns from the Knowledge Base to connections instead of detaching", () => {
    const h = setup({ view: "knowledge-base" });
    const event = press("K", { ctrlKey: true, shiftKey: true });

    expect(event.defaultPrevented).toBe(true);
    expect(h.deps.detachSession).not.toHaveBeenCalled();
    expect(h.deps.showView).toHaveBeenCalledWith("connections");
  });

  it("toggles the nav column and inverts its current state", () => {
    const h = setup({ navCollapsed: false });
    const open = press("N", { ctrlKey: true, shiftKey: true });
    expect(open.defaultPrevented).toBe(true);
    expect(h.deps.setNavCollapsed).toHaveBeenLastCalledWith(true);
    expect(h.getNavCollapsed()).toBe(true);

    const close = press("N", { ctrlKey: true, shiftKey: true });
    expect(close.defaultPrevented).toBe(true);
    expect(h.deps.setNavCollapsed).toHaveBeenLastCalledWith(false);
    expect(h.getNavCollapsed()).toBe(false);
  });

  it("opens a new connection from the connections view", () => {
    const h = setup({ view: "terminal", active: 1 });
    const event = press("n", { ctrlKey: true });

    expect(event.defaultPrevented).toBe(true);
    expect(h.deps.showView).toHaveBeenCalledWith("connections");
    expect(h.deps.openNewConnection).toHaveBeenCalledTimes(1);
    const showOrder = (h.deps.showView as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0];
    const openOrder = (h.deps.openNewConnection as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0];
    expect(showOrder).toBeLessThan(openOrder);
  });

  it("opens settings with Mod+,", () => {
    const h = setup({ view: "connections" });
    const event = press(",", { ctrlKey: true });

    expect(event.defaultPrevented).toBe(true);
    expect(h.deps.showView).toHaveBeenCalledWith("settings");
  });

  it("zooms the terminal font in, out and back to default while a session is active", () => {
    const h = setup({ view: "terminal", active: 3 });

    expect(press("=", { ctrlKey: true }).defaultPrevented).toBe(true);
    expect(h.deps.setFontSize).toHaveBeenLastCalledWith(16);

    expect(press("-", { ctrlKey: true }).defaultPrevented).toBe(true);
    expect(h.deps.setFontSize).toHaveBeenLastCalledWith(12);

    expect(press("0", { ctrlKey: true }).defaultPrevented).toBe(true);
    expect(h.deps.setFontSize).toHaveBeenLastCalledWith(14);
  });

  it("does not zoom outside the terminal or without an active session", () => {
    const h = setup({ view: "terminal", active: null });
    expect(press("=", { ctrlKey: true }).defaultPrevented).toBe(false);
    expect(h.deps.setFontSize).not.toHaveBeenCalled();

    h.setActive(3);
    h.setView("connections");
    expect(press("=", { ctrlKey: true }).defaultPrevented).toBe(false);
    expect(h.deps.setFontSize).not.toHaveBeenCalled();
  });

  it("focuses global search on a bare slash", () => {
    const h = setup({ view: "terminal", active: 2 });
    const event = press("/");

    expect(event.defaultPrevented).toBe(true);
    expect(h.deps.focusSearch).toHaveBeenCalledTimes(1);
  });

  it("skips bare-key shortcuts while an input has focus", () => {
    const h = setup({ view: "connections", active: null });
    const input = document.createElement("input");
    document.body.appendChild(input);
    input.focus();

    const event = press("/");
    expect(event.defaultPrevented).toBe(false);
    expect(h.deps.focusSearch).not.toHaveBeenCalled();
  });

  it("toggles the shortcuts modal on a bare question mark", () => {
    const h = setup({ view: "connections", active: null });
    const event = press("?");

    expect(event.defaultPrevented).toBe(true);
    expect(h.deps.toggleShortcutsModal).toHaveBeenCalledTimes(1);
  });

  it("returns to connections on Escape only from Knowledge Base or Settings", () => {
    const h = setup({ view: "knowledge-base", active: null });
    const kb = press("Escape");
    expect(kb.defaultPrevented).toBe(true);
    expect(h.deps.showView).toHaveBeenLastCalledWith("connections");

    h.setView("settings");
    const settings = press("Escape");
    expect(settings.defaultPrevented).toBe(true);
    expect(h.deps.showView).toHaveBeenLastCalledWith("connections");

    h.setView("terminal");
    const terminal = press("Escape");
    expect(terminal.defaultPrevented).toBe(false);
    expect(h.deps.showView).toHaveBeenCalledTimes(2);
  });

  it("ignores modified Escape and unrelated keys", () => {
    const h = setup({ view: "settings", active: null });
    expect(press("Escape", { ctrlKey: true }).defaultPrevented).toBe(false);
    expect(press("Escape", { altKey: true }).defaultPrevented).toBe(false);
    expect(press("Escape", { metaKey: true }).defaultPrevented).toBe(false);
    expect(press("x").defaultPrevented).toBe(false);
    expect(h.deps.showView).not.toHaveBeenCalled();
  });

  it("removes the listener when unbound", () => {
    const h = setup({ view: "connections", active: null });
    unbind?.();
    unbind = null;

    const event = press(",", { ctrlKey: true });
    expect(event.defaultPrevented).toBe(false);
    expect(h.deps.showView).not.toHaveBeenCalled();
  });
});
