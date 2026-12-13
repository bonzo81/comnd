import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildSessionMenuModel, renderSessionMenu, sessionMenuButtonLabel, showSessionMenu,
  type SessionMenuTab,
} from "./session-menu";

function tab(
  overrides: Partial<SessionMenuTab> & Pick<SessionMenuTab, "sessionId" | "hostId" | "displayName">,
): SessionMenuTab {
  return { status: "connected", ...overrides };
}

const anchors: HTMLElement[] = [];

function openMenu(tabs: SessionMenuTab[], activeSessionId: number | null = null) {
  const anchor = document.createElement("button");
  anchor.className = "sb-sessions";
  document.body.appendChild(anchor);
  anchors.push(anchor);

  const onSelect = vi.fn();
  const onClose = vi.fn();
  const handle = showSessionMenu({
    model: buildSessionMenuModel(tabs, activeSessionId),
    anchor,
    onSelect,
    onClose,
  });
  return { anchor, handle, onSelect, onClose };
}

function press(key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const target = document.activeElement ?? document.body;
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
}

const duplicateTabs: SessionMenuTab[] = [
  tab({ sessionId: 1, hostId: "a", displayName: "core-rtr-lon01" }),
  tab({ sessionId: 2, hostId: "a", displayName: "core-rtr-lon01", status: "connecting" }),
  tab({ sessionId: 3, hostId: "b", displayName: "edge-sw" }),
];

afterEach(() => {
  document.querySelectorAll("#session-menu").forEach((el) => el.remove());
  for (const anchor of anchors.splice(0)) anchor.remove();
});

describe("session menu model", () => {
  it("lists and counts only live sessions", () => {
    const model = buildSessionMenuModel([
      tab({ sessionId: 1, hostId: "a", displayName: "core-rtr" }),
      tab({ sessionId: 2, hostId: "b", displayName: "edge", status: "error" }),
      tab({ sessionId: 3, hostId: "c", displayName: "fw", status: "disconnected" }),
      tab({ sessionId: 4, hostId: "d", displayName: "lab", status: "connecting" }),
    ], 1);

    expect(model.count).toBe(2);
    expect(model.countLabel).toBe("2 sessions");
    // One of the two live sessions is still dialling — the status bar's LED
    // breathes for exactly this case.
    expect(model.connectingCount).toBe(1);
    expect(model.items.map((item) => (
      item.kind === "session" ? item.sessionId : item.hostId
    ))).toEqual([1, 4]);
  });

  it("groups duplicate sessions under their device in tab order", () => {
    const model = buildSessionMenuModel(duplicateTabs, null);

    expect(model.items).toHaveLength(2);
    const group = model.items[0];
    expect(group.kind).toBe("group");
    if (group.kind !== "group") throw new Error("expected a group");
    expect(group.label).toBe("core-rtr-lon01");
    expect(group.sessions.map((session) => session.label)).toEqual([
      "core-rtr-lon01",
      "core-rtr-lon01",
    ]);
    expect(group.sessions.map((session) => session.accessibleLabel)).toEqual([
      "core-rtr-lon01, session 1 of 2",
      "core-rtr-lon01, session 2 of 2",
    ]);
    expect(group.sessions[1].stateLabel).toBe("Connecting");
    expect(model.items[1].kind).toBe("session");
  });

  it("keeps visible rows clean while the accessible name carries position and state", () => {
    const menu = renderSessionMenu(buildSessionMenuModel(duplicateTabs, 2));
    const rows = menu.querySelectorAll<HTMLElement>(
      ".session-menu-submenu .session-menu-item",
    );

    expect([...rows].map((row) => row.querySelector(".session-menu-label")?.textContent))
      .toEqual(["core-rtr-lon01", "core-rtr-lon01"]);
    expect(rows[0].getAttribute("aria-label")).toContain("core-rtr-lon01, session 1 of 2");
    expect(rows[0].getAttribute("aria-label")).toContain("Connected");
    expect(rows[1].getAttribute("aria-label")).toContain("core-rtr-lon01, session 2 of 2");

    // "Connected" is not painted on every row; a connecting session still says so.
    expect(rows[0].querySelector(".session-menu-state")).toBeNull();
    expect(rows[1].querySelector(".session-menu-state")?.textContent).toBe("Connecting");
  });

  it("marks the active session in the model and in the markup", () => {
    const model = buildSessionMenuModel(duplicateTabs, 2);
    const group = model.items[0];
    if (group.kind !== "group") throw new Error("expected a group");
    expect(group.containsActive).toBe(true);
    expect(group.sessions.map((session) => session.active)).toEqual([false, true]);

    const menu = renderSessionMenu(model);
    const current = menu.querySelectorAll<HTMLElement>('[aria-current="true"]');
    expect(current).toHaveLength(1);
    expect(current[0].dataset.sessionId).toBe("2");
    expect(menu.querySelector<HTMLElement>(".session-menu-trigger")?.textContent)
      .toContain("core-rtr-lon01");
  });

  it("keeps the visible button text inside its accessible name", () => {
    expect(sessionMenuButtonLabel(0)).toBe("0 sessions — no live sessions");
    expect(sessionMenuButtonLabel(1)).toBe("1 session — open list");
    expect(sessionMenuButtonLabel(2)).toBe("2 sessions — open list");
    expect(buildSessionMenuModel([], null)).toMatchObject({
      count: 0,
      countLabel: "0 sessions",
      buttonLabel: "0 sessions — no live sessions",
      items: [],
    });
  });
});

describe("session menu keyboard", () => {
  it("opens no row or submenu until the user navigates, then moves between levels", () => {
    const { handle, onSelect } = openMenu(duplicateTabs, 1);
    const menu = handle.element;
    const trigger = menu.querySelector<HTMLElement>(".session-menu-trigger")!;
    const nested = menu.querySelectorAll<HTMLElement>(".session-menu-submenu .session-menu-item");

    // Nothing is focused or selected on open, and focus alone never opens the
    // submenu.
    expect(document.activeElement).not.toBe(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    press("ArrowDown");
    expect(document.activeElement).toBe(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    press("ArrowRight");
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(nested[0]);

    press("ArrowDown");
    expect(document.activeElement).toBe(nested[1]);

    press("ArrowUp");
    expect(document.activeElement).toBe(nested[0]);

    press("ArrowLeft");
    expect(document.activeElement).toBe(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    press("ArrowRight");
    press("Enter");
    expect(onSelect).toHaveBeenCalledWith(1);
    expect(document.getElementById("session-menu")).toBeNull();
  });

  it("walks the top level without focusing alone expanding a submenu", () => {
    const { handle } = openMenu(duplicateTabs, null);
    const menu = handle.element;
    // Top-level rows: the device group first, then the single-session leaf.
    const leaf = menu.lastElementChild as HTMLElement;
    const trigger = menu.querySelector<HTMLElement>(".session-menu-trigger")!;

    press("ArrowDown");
    expect(document.activeElement).toBe(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    press("ArrowDown");
    expect(document.activeElement).toBe(leaf);
    press("ArrowUp");
    expect(document.activeElement).toBe(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });

  it("opens a submenu on hover or activation only", () => {
    const { handle } = openMenu(duplicateTabs, null);
    const menu = handle.element;
    const trigger = menu.querySelector<HTMLElement>(".session-menu-trigger")!;

    trigger.focus();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    trigger.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    trigger.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    trigger.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
  });

  it("closes on Escape and restores focus to the status-bar button", () => {
    const { anchor, onClose } = openMenu(duplicateTabs, null);
    press("ArrowDown");

    const event = press("Escape");

    expect(event.defaultPrevented).toBe(true);
    expect(document.getElementById("session-menu")).toBeNull();
    expect(document.activeElement).toBe(anchor);
    expect(onClose).toHaveBeenCalled();
  });

  it("never claims Ctrl+W, so the shell still gets delete-word", () => {
    const { handle } = openMenu(duplicateTabs, null);
    press("ArrowDown");

    const event = press("w", { ctrlKey: true });

    expect(event.defaultPrevented).toBe(false);
    expect(handle.element.isConnected).toBe(true);
  });

  it("dismisses when focus leaves and never steals keys from another field", () => {
    const { handle, onClose } = openMenu(duplicateTabs, null);
    const input = document.createElement("input");
    document.body.appendChild(input);
    try {
      input.focus();
      expect(handle.element.isConnected).toBe(false);
      expect(onClose).toHaveBeenCalled();

      const event = press("ArrowDown");
      expect(event.defaultPrevented).toBe(false);
    } finally {
      input.remove();
    }
  });
});
