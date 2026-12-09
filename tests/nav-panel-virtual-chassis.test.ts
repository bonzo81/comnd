import { describe, it, expect, beforeEach, vi } from "vitest";
import { NavPanel, NavCallbacks } from "../src/components/nav-panel";
import { createHarness } from "./harness";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A virtual chassis is one host row with its members nested beneath it, not a
 * folder: the row carries the stack glyph, the member-count badge, expands on
 * a click and is not a connection target.
 */
describe("nav panel virtual chassis", () => {
  let container: HTMLElement;
  let panel: NavPanel;
  let cbs: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    const h = createHarness();
    h.ipc.mock("get_hosts", [
      h.fixtures.host({
        id: "netbox:vc:900",
        display_name: "core-sw",
        hostname: "",
        source: "netbox",
        netbox_chassis_member_count: 2,
        netbox_chassis_members: ["core-sw-1", "core-sw-2"],
      }),
      h.fixtures.host({
        id: "netbox:1",
        display_name: "core-sw-1",
        hostname: "10.0.0.1",
        source: "netbox",
        netbox_chassis_member_count: 2,
        netbox_chassis_members: ["core-sw-1", "core-sw-2"],
        parent_host_id: "netbox:vc:900",
      }),
      h.fixtures.host({
        id: "netbox:2",
        display_name: "core-sw-2",
        hostname: "10.0.0.2",
        source: "netbox",
        netbox_chassis_member_count: 2,
        netbox_chassis_members: ["core-sw-1", "core-sw-2"],
        parent_host_id: "netbox:vc:900",
      }),
      h.fixtures.host({
        id: "netbox:9",
        display_name: "no-ip-device",
        hostname: "",
        source: "netbox",
      }),
    ]);
    h.ipc.mock("get_host_groups", []);
    cbs = {};
    for (const k of [
      "onSelectHost",
      "onConnectHost",
      "onEditHost",
      "onKbTab",
      "onNewConnection",
      "onAddHostToGroup",
      "onTreeChanged",
    ]) {
      cbs[k] = vi.fn();
    }
    cbs.getActiveSessions = vi.fn(() => new Set<string>());
    localStorage.removeItem("comnd.nav.expandedGroups");
    localStorage.removeItem("comnd.nav.expandedChassis");
    container = h.mount();
    panel = new NavPanel(container, cbs as unknown as NavCallbacks);
  });

  const row = (id: string) =>
    container.querySelector<HTMLElement>(`.nav-item[data-host-id="${id}"]`);

  it("renders the chassis as one host row with a stack glyph and a count badge", async () => {
    await panel.refresh();

    const chassis = row("netbox:vc:900")!;
    expect(chassis).toBeTruthy();
    expect(chassis.querySelector(".nav-vc-icon svg")).not.toBeNull();
    expect(chassis.querySelector(".nav-host-dot")).toBeNull();
    const badge = chassis.querySelector(".nav-host-badge")!;
    expect(badge.textContent).toBe("2");
    expect(badge.getAttribute("aria-label")).toBe("2 members");
    expect(chassis.getAttribute("aria-expanded")).toBe("false");
    // Collapsed by default: the members are not rendered.
    expect(row("netbox:1")).toBeNull();
    expect(row("netbox:2")).toBeNull();
  });

  it("expands on a single click and collapses on the next", async () => {
    await panel.refresh();

    row("netbox:vc:900")!.click();
    await wait(260);
    const child = row("netbox:1");
    expect(child).toBeTruthy();
    expect(row("netbox:vc:900")!.getAttribute("aria-expanded")).toBe("true");
    // The member keeps its connection dot and gets no badge.
    expect(child!.querySelector(".nav-host-dot")).not.toBeNull();
    expect(child!.querySelector(".nav-host-badge")).toBeNull();
    // The expansion survives a re-render (persisted state).
    expect(localStorage.getItem("comnd.nav.expandedChassis")).toContain("netbox:vc:900");

    row("netbox:vc:900")!.click();
    await wait(260);
    expect(row("netbox:1")).toBeNull();
    expect(row("netbox:2")).toBeNull();
  });

  it("does not select the chassis row in the content area", async () => {
    await panel.refresh();

    row("netbox:vc:900")!.click();
    await wait(260);

    expect(cbs.onSelectHost).not.toHaveBeenCalled();
    expect(
      row("netbox:vc:900")!.closest(".nav-host-row")!.classList.contains("nav-selected"),
    ).toBe(false);
  });

  it("cancels the expansion when the click turns into a double-click", async () => {
    await panel.refresh();

    row("netbox:vc:900")!.click();
    row("netbox:vc:900")!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));

    await wait(260);
    expect(row("netbox:1")).toBeNull();
    expect(cbs.onConnectHost).toHaveBeenCalledWith("netbox:vc:900");
  });

  it("renders exactly one badge for the chassis branch", async () => {
    await panel.refresh();
    expect(container.querySelectorAll(".nav-host-badge")).toHaveLength(1);
  });

  it("marks a device with no primary IP with a hollow dot that survives status refreshes", async () => {
    await panel.refresh();

    const row = container.querySelector<HTMLElement>('.nav-host-row[data-host-id="netbox:9"]')!;
    const dot = row.querySelector<HTMLElement>(".nav-host-dot")!;
    expect(dot.classList.contains("nav-host-dot-empty")).toBe(true);
    expect(dot.getAttribute("title")).toBe("No primary IP — cannot connect");
    // A session-status refresh must not relabel it as "Never connected".
    cbs.getActiveSessions.mockReturnValue(new Set(["netbox:vc:900"]));
    panel.refreshSessionDots();
    expect(dot.getAttribute("title")).toBe("No primary IP — cannot connect");
    expect(dot.classList.contains("dot-ok")).toBe(false);
  });
});
