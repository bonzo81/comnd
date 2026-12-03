import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import { mountPanelWindow, applyPanelPreferences, type PanelWindowBridge } from "./panel-window";
import { ariaKeyShortcuts, platformMod, setOverrides } from "../lib/shortcuts";
import type { NetBoxResolvedSummary, SidePanelAction, SidePanelState } from "../lib/side-panel";
import { command } from "../../tests/harness";

/**
 * The undocked panel is the only window the user can close, dock or navigate
 * without the terminal, so its controls are the ones a regression would strand
 * them with. These tests drive it through a fake bridge: no Tauri, no window.
 */

const detailCommand = command("show", {
  syntax: "show version",
  description: "Device version",
  category: "show",
  mode: "exec",
  examples: [{ command: "show version", description: "IOS version" }],
});

const state = (over: Partial<SidePanelState> = {}): SidePanelState => ({
  open: true,
  undocked: true,
  dockedWidth: 320,
  mode: "kb",
  netboxHostId: null,
  snapshot: { kind: "placeholder", text: "Start typing to see suggestions" },
  ...over,
});

function netboxSummary(): NetBoxResolvedSummary {
  return {
    netbox_id: 201,
    name: "tab-device",
    status: "active",
    status_label: "Active",
    tags: [],
    device_type: null,
    device_type_id: null,
    site: null,
    site_id: null,
    location: null,
    location_id: null,
    rack: null,
    rack_id: null,
    position: null,
    face: null,
    primary_ip: "127.0.0.1/32",
    url: "https://nb.example.com/dcim/devices/201/",
    device_type_url: null,
    site_url: null,
    location_url: null,
    rack_url: null,
    interfaces: [],
    vlans: [
      {
        id: 1,
        vid: 10,
        name: "users",
        group_id: 1,
        group: "DC1",
        url: "https://nb.example.com/ipam/vlans/1/",
      },
      {
        id: 3,
        vid: 100,
        name: "mgmt",
        group_id: 2,
        group: "MGMT",
        url: "https://nb.example.com/ipam/vlans/3/",
      },
    ],
    subnets: [
      {
        id: 601,
        prefix: "10.0.0.0/24",
        vrf: null,
        url: "https://nb.example.com/ipam/prefixes/601/",
      },
    ],
    peers: [
      {
        netbox_id: 201,
        name: "core",
        display: null,
        primary_ip: null,
        hostId: "netbox:201",
        label: "core",
        sessionId: null,
        sessionLabel: null,
        url: "https://nb.example.com/dcim/devices/201/",
      },
    ],
  };
}

interface FakeBridge extends PanelWindowBridge {
  send: Mock<(action: SidePanelAction) => void>;
  requestState: Mock<() => void>;
  push: (next: SidePanelState) => void;
}

function bridge(): FakeBridge {
  let listener: ((state: SidePanelState) => void) | null = null;
  const send: Mock<(action: SidePanelAction) => void> = vi.fn();
  const requestState: Mock<() => void> = vi.fn();
  return {
    send,
    requestState,
    push: (next) => listener?.(next),
    onState: async (fn) => {
      listener = fn;
      return () => {
        listener = null;
      };
    },
  };
}

const mounted: (() => void)[] = [];

function mount() {
  const root = document.createElement("div");
  document.body.appendChild(root);
  const b = bridge();
  const teardown = mountPanelWindow(root, b);
  mounted.push(() => {
    teardown();
    root.remove();
  });
  return { root, b };
}

const key = (k: string, mods: { ctrl?: boolean; meta?: boolean; shift?: boolean } = {}) => {
  const e = new KeyboardEvent("keydown", {
    key: k,
    ctrlKey: !!mods.ctrl,
    metaKey: !!mods.meta,
    shiftKey: !!mods.shift,
    bubbles: true,
    cancelable: true,
  });
  document.dispatchEvent(e);
  return e;
};

/** "Mod" is Ctrl on Windows/Linux and Cmd on macOS — the same resolution
 *  `matches()` applies, so this test follows the platform it runs on. */
const modChord = () =>
  platformMod() === "Cmd" ? { meta: true, shift: true } : { ctrl: true, shift: true };

afterEach(() => {
  while (mounted.length) mounted.pop()!();
  delete document.documentElement.dataset.comndWindow;
  setOverrides({});
});

describe("undocked panel window", () => {
  it("replaces event content on session switches and routes actions to the new owner", () => {
    const { root, b } = mount();
    const publish = (owner: string, text: string) => b.push(state({
      mode: "events", eventsEnabled: true,
      snapshot: {
        kind: "events", owner, enabled: true, query: "", querySeq: 0, selected: null, total: 1,
        filters: [{ id: "errors", name: "Errors", color: "#ff0000", checked: true, count: 1 }],
        items: [{ id: "1:errors", ruleId: "errors", name: "Errors", color: "#ff0000", text, line: 1 }],
      },
    }));
    publish("terminal-a", "error: first device");
    const search = root.querySelector<HTMLInputElement>("#event-search")!;
    search.value = "first";
    search.dispatchEvent(new Event("input"));
    expect(b.send).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "event-filter", owner: "terminal-a", query: "first",
    }));
    publish("terminal-b", "error: second device");
    expect(root.textContent).not.toContain("first device");
    expect(root.textContent).toContain("second device");
    expect(root.querySelector<HTMLInputElement>("#event-search")!.value).toBe("");
    root.querySelector<HTMLButtonElement>(".event-item")!.click();
    expect(b.send).toHaveBeenLastCalledWith({ type: "event-navigate", owner: "terminal-b", target: "1:errors" });
  });

  it("routes temporary event creation and removal to the owning terminal", () => {
    const { root, b } = mount();
    b.push(state({
      mode: "events", eventsEnabled: true,
      snapshot: {
        kind: "events", owner: "terminal-a", enabled: true, query: "", querySeq: 0, selected: null, total: 0,
        filters: [{ id: "temporary-1", name: "10.0.0.1", color: "#f87171", checked: true, count: 0, temporary: true }],
        items: [],
      },
    }));
    const form = root.querySelector<HTMLFormElement>("#event-temporary-form")!;
    const input = root.querySelector<HTMLInputElement>("#event-temporary-input")!;
    input.value = "bgp";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(b.send).toHaveBeenLastCalledWith({ type: "event-add-temporary", owner: "terminal-a", text: "bgp" });
    root.querySelector<HTMLButtonElement>('[data-event-remove="temporary-1"]')!.click();
    expect(b.send).toHaveBeenLastCalledWith({ type: "event-remove-temporary", owner: "terminal-a", id: "temporary-1" });
  });

  it("marks the document as the panel window and asks for state on mount", async () => {
    const { root, b } = mount();
    expect(document.documentElement.dataset.comndWindow).toBe("panel");
    // The snapshot request is an event: it goes out only once the subscription
    // is live, so the reply cannot arrive before anything is listening.
    await Promise.resolve();
    expect(b.requestState).toHaveBeenCalledTimes(1);
    expect(root.querySelector(".pw-title")?.textContent).toBe("Panel");
  });

  it("offers a dock control that is reachable by keyboard and names its shortcut", () => {
    const { root, b } = mount();
    const dock = root.querySelector<HTMLButtonElement>("#panel-dock")!;
    expect(dock.textContent).toBe("Dock");
    // Resolved, not hard-coded: the platform modifier and any saved override.
    expect(dock.getAttribute("aria-keyshortcuts")).toBe(ariaKeyShortcuts("toggle-side-panel"));
    expect(dock.getAttribute("aria-keyshortcuts")).toMatch(/^(Control|Meta)\+Shift\+B$/);
    dock.click();
    expect(b.send).toHaveBeenCalledWith({ type: "dock" });
  });

  it("makes the frameless window draggable from its header", () => {
    const { root } = mount();
    // The window has no decorations, so this attribute is the only way to move it.
    expect(root.querySelector(".pw-head")!.getAttribute("data-tauri-drag-region")).toBe("deep");
  });

  it("offers a close control after Dock that closes the window without docking", () => {
    const { root, b } = mount();
    const controls = [...root.querySelectorAll<HTMLButtonElement>(".pw-head button")].map((el) => el.id);
    // Dock stays first: Tab from the header reaches the way back before the exit.
    expect(controls).toEqual(["panel-dock", "panel-close"]);

    const close = root.querySelector<HTMLButtonElement>("#panel-close")!;
    expect(close.querySelector("svg")).not.toBeNull();
    expect(close.getAttribute("aria-label")).toBe("Close panel");
    expect(close.getAttribute("aria-keyshortcuts")).toBe("Escape");
    close.click();
    expect(b.send).toHaveBeenCalledWith({ type: "close" });
    expect(b.send).not.toHaveBeenCalledWith({ type: "dock" });
  });

  it("renders the published snapshot and the tab state", () => {
    const { root, b } = mount();
    b.push(state({ mode: "replay", snapshot: { kind: "replay", items: [], platform: "linux-bash" } }));
    expect(root.querySelector(".sb-toggle-replay")!.classList.contains("active")).toBe(true);
    expect(root.querySelector(".sb-content")!.textContent).toContain("No saved commands yet");
    expect(root.querySelector(".sb-content")!.querySelector("[role=tab]")).toBeNull();
  });

  it("does not re-render when only the mode changes", () => {
    const { root, b } = mount();
    const snapshot = { kind: "placeholder", text: "unchanged" } as const;
    b.push(state({ mode: "kb", snapshot }));
    const first = root.querySelector(".sb-content p");
    b.push(state({ mode: "replay", snapshot }));
    expect(root.querySelector(".sb-content p")).toBe(first);
    expect(root.querySelector(".sb-toggle-replay")!.classList.contains("active")).toBe(true);
  });

  it("returns tab clicks to the main window as mode actions", () => {
    const { root, b } = mount();
    root.querySelector<HTMLButtonElement>(".sb-toggle-replay")!.click();
    expect(b.send).toHaveBeenCalledWith({ type: "mode", mode: "replay" });
    root.querySelector<HTMLButtonElement>(".sb-toggle-kb")!.click();
    expect(b.send).toHaveBeenCalledWith({ type: "mode", mode: "kb" });
  });

  it("renders icon-only tabs, each with an accessible name", () => {
    const { root } = mount();
    const tabs = [...root.querySelectorAll<HTMLButtonElement>(".sb-toggle-btn")];
    expect(tabs.length).toBe(4);
    for (const tab of tabs) {
      expect(tab.textContent?.trim()).toBe("");
      expect(tab.querySelector("svg")).not.toBeNull();
      expect(tab.getAttribute("aria-label")).toBeTruthy();
    }
  });

  it("shows the NetBox tab while NetBox is available or selected", () => {
    const { root, b } = mount();
    const tab = root.querySelector<HTMLButtonElement>(".sb-toggle-netbox")!;
    expect(tab.hidden).toBe(true);
    expect(tab.getAttribute("aria-label")).toBe("NetBox device details");

    b.push(state({ netboxHostId: "netbox:201" }));
    expect(tab.hidden).toBe(false);
    tab.click();
    expect(b.send).toHaveBeenCalledWith({ type: "mode", mode: "netbox" });

    // The empty NetBox pane is a selected page with no device behind it.
    b.push(state({ netboxHostId: null, mode: "netbox" }));
    expect(tab.hidden).toBe(false);

    // Leaving it for a non-NetBox host hides the tab.
    b.push(state({ netboxHostId: null, mode: "kb" }));
    expect(tab.hidden).toBe(true);
  });

  it("forwards a NetBox retry as an action", () => {
    const { root, b } = mount();
    b.push(
      state({
        mode: "netbox",
        netboxHostId: "netbox:201",
        snapshot: { kind: "netbox", hostId: "netbox:201", phase: "error", message: "boom" },
      }),
    );
    root.querySelector<HTMLButtonElement>(".nbd-retry")!.click();
    expect(b.send).toHaveBeenCalledWith({ type: "retry-netbox" });
  });

  it("forwards a NetBox refresh as an action", () => {
    const { root, b } = mount();
    b.push(
      state({
        mode: "netbox",
        netboxHostId: "netbox:201",
        snapshot: {
          kind: "netbox",
          hostId: "netbox:201",
          phase: "ready",
          summary: netboxSummary(),
        },
      }),
    );
    root.querySelector<HTMLButtonElement>(".nbd-refresh")!.click();
    expect(b.send).toHaveBeenCalledWith({ type: "refresh-netbox" });
  });

  it("forwards Switch for a peer with a live session", () => {
    const { root, b } = mount();
    const summary = netboxSummary();
    summary.peers[0].sessionId = 9;
    summary.peers[0].sessionLabel = "core, session 1 of 2";
    b.push(
      state({
        mode: "netbox",
        netboxHostId: "netbox:201",
        snapshot: { kind: "netbox", hostId: "netbox:201", phase: "ready", summary },
      }),
    );

    const switchButton = root.querySelector<HTMLButtonElement>(".nbd-switch")!;
    expect(switchButton.textContent).toBe("Switch");
    expect(switchButton.getAttribute("aria-label")).toBe("Switch to core, session 1 of 2");
    switchButton.click();
    expect(b.send).toHaveBeenCalledWith({ type: "switch", sessionId: 9 });
    expect(root.querySelector(".nbd-connect")).toBeNull();
  });

  it("forwards a NetBox link through the same action channel", () => {
    const { root, b } = mount();
    b.push(
      state({
        mode: "netbox",
        netboxHostId: "netbox:201",
        snapshot: {
          kind: "netbox",
          hostId: "netbox:201",
          phase: "ready",
          summary: netboxSummary(),
        },
      }),
    );

    const deviceLink = root.querySelector<HTMLButtonElement>(".nbd-name .nbd-link")!;
    expect(deviceLink.tagName).toBe("BUTTON");
    expect(deviceLink.getAttribute("aria-label")).toBe("Open device tab-device in NetBox");
    deviceLink.click();
    expect(b.send).toHaveBeenCalledWith({
      type: "open-url",
      url: "https://nb.example.com/dcim/devices/201/",
    });
  });

  it("renders the same NetBox sections from the published snapshot and forwards Connect", () => {
    const { root, b } = mount();
    b.push(
      state({
        mode: "netbox",
        netboxHostId: "netbox:201",
        snapshot: {
          kind: "netbox",
          hostId: "netbox:201",
          phase: "ready",
          summary: netboxSummary(),
        },
      }),
    );

    // The sections come from the snapshot; this window has no host list.
    const groups = [...root.querySelectorAll(".nbd-vlan-group")];
    expect(groups.map((group) => group.querySelector(".nbd-vlan-group-name")?.textContent)).toEqual([
      "DC1",
      "MGMT",
    ]);
    expect(root.querySelector(".nbd-subnet-prefix")?.textContent).toBe("10.0.0.0/24");
    expect(root.querySelector(".nbd-peer-name")?.textContent).toBe("core");

    const connect = root.querySelector<HTMLButtonElement>(".nbd-connect")!;
    expect(connect.getAttribute("aria-label")).toBe("Connect to core");
    connect.click();
    expect(b.send).toHaveBeenCalledWith({ type: "connect", hostId: "netbox:201" });
  });

  it("closes the panel on Escape without docking it", () => {
    const { b } = mount();
    const e = key("Escape");
    expect(e.defaultPrevented).toBe(true);
    expect(b.send).toHaveBeenCalledWith({ type: "close" });
  });

  it("does not ask for a snapshot before the subscription is live", async () => {
    const root = document.createElement("div");
    document.body.appendChild(root);
    let release: (() => void) | null = null;
    const requestState = vi.fn();
    const teardown = mountPanelWindow(root, {
      send: vi.fn(),
      requestState,
      onState: () =>
        new Promise<() => void>((resolve) => {
          release = () => resolve(() => {});
        }),
    });
    expect(requestState).not.toHaveBeenCalled();
    release!();
    await Promise.resolve();
    expect(requestState).toHaveBeenCalledTimes(1);
    teardown();
    root.remove();
  });

  it("applies the theme and reading scale the main window publishes", () => {
    applyPanelPreferences({
      theme: "solarized-light",
      readingComfort: { prevFontSize: 14, uiScale: 1.4, lineHeight: 1.4, letterSpacing: 2 },
    });
    expect(document.documentElement.dataset.theme).toBe("solarized-light");
    expect(document.documentElement.dataset.readingComfort).toBe("on");
    expect(document.documentElement.style.getPropertyValue("--text-scale")).toBe("1.4");

    applyPanelPreferences({ theme: "dark", readingComfort: null });
    expect(document.documentElement.dataset.readingComfort).toBeUndefined();
    expect(document.documentElement.style.getPropertyValue("--text-scale")).toBe("");
  });

  it("sets the advertised shortcut as an attribute, not as markup", () => {
    // A saved binding can hold a quote. Applied with setAttribute after render,
    // it sets the value instead of truncating the attribute or the element.
    setOverrides({ "toggle-side-panel": 'Mod+Shift+"' });
    const { root } = mount();
    const dock = root.querySelector<HTMLButtonElement>("#panel-dock")!;
    const expected = ariaKeyShortcuts("toggle-side-panel");
    expect(dock.getAttribute("aria-keyshortcuts")).toBe(expected);
    expect(expected).toContain('"');
    expect(dock.querySelector("span")?.textContent).toBe("Dock");
    expect(root.querySelectorAll(".pw-head button")).toHaveLength(2);
    expect(root.querySelector(".pw-title")?.textContent).toBe("Panel");
  });

  it("keeps a crafted override out of the rendered markup", () => {
    // The combo parser accepts any trailing token, so an override can carry
    // markup. It must land in an attribute value, never in the document.
    setOverrides({ "toggle-side-panel": 'Mod+Shift+"><img src=x onerror=alert(1)>' });
    const { root } = mount();
    expect(root.querySelector("img")).toBeNull();
    const dock = root.querySelector<HTMLButtonElement>("#panel-dock")!;
    expect(dock.getAttribute("aria-keyshortcuts")).toContain('<img');
    expect(dock.querySelector("span")?.textContent).toBe("Dock");
    expect(root.querySelectorAll(".pw-head button")).toHaveLength(2);
  });

  it("follows a rebound panel shortcut in its advertised combination", () => {
    const { root } = mount();
    const dock = root.querySelector<HTMLButtonElement>("#panel-dock")!;
    setOverrides({ "toggle-side-panel": "Mod+Alt+B" });
    expect(dock.getAttribute("aria-keyshortcuts")).toBe(ariaKeyShortcuts("toggle-side-panel"));
    expect(dock.getAttribute("aria-keyshortcuts")).toMatch(/^(Control|Meta)\+Alt\+B$/);
  });

  it("docks on the toggle-panel shortcut, the same key that undocked it", () => {
    const { b } = mount();
    key("B", modChord());
    expect(b.send).toHaveBeenCalledWith({ type: "dock" });
  });

  it("leaves other shortcuts and modified Escape alone", () => {
    const { b } = mount();
    key("Escape", { shift: true });
    key("B");
    expect(b.send).not.toHaveBeenCalled();
  });

  it("forwards replay and example interactions as actions, never as markup", () => {
    const { root, b } = mount();
    b.push(
      state({
        mode: "replay",
        snapshot: {
          kind: "replay",
          platform: "linux-bash",
          items: [
            { id: "r-1", command: "show ver", variables: [], platform: "linux-bash", created_at: "2026-01-01T00:00:00.000Z" },
          ],
        },
      }),
    );
    root.querySelector<HTMLButtonElement>(".replay-play")!.click();
    expect(b.send).toHaveBeenCalledWith({ type: "play", id: "r-1" });

    root.querySelector<HTMLButtonElement>(".replay-add")!.click();
    expect(b.send).toHaveBeenCalledWith({ type: "add" });

    b.push(
      state({
        snapshot: {
          kind: "replay",
          platform: "",
          items: [
            { id: "r-1", command: "show ver", variables: [], platform: "linux-bash", created_at: "2026-01-01T00:00:00.000Z" },
          ],
        },
      }),
    );
    expect(root.querySelectorAll(".replay-item")).toHaveLength(1);
  });

  it("sends example commands to the main window, which owns the session", () => {
    const { root, b } = mount();
    b.push(state({ snapshot: { kind: "detail", command: detailCommand, referenceUrl: null } }));
    const example = root.querySelector<HTMLElement>(".example-item");
    expect(example?.dataset.command).toBe("show version");
    example!.click();
    expect(b.send).toHaveBeenCalledWith({ type: "run", command: "show version" });
  });

  it("stops listening after teardown", () => {
    const { root, b } = mount();
    mounted.pop()!();
    key("Escape");
    // The controls are still in the detached DOM, so a leaked listener shows up
    // here as a message sent by a window that no longer exists.
    root.querySelector<HTMLButtonElement>("#panel-dock")!.click();
    root.querySelector<HTMLButtonElement>("#panel-close")!.click();
    expect(document.documentElement.dataset.comndWindow).toBeUndefined();
    expect(b.send).not.toHaveBeenCalled();
  });
});
