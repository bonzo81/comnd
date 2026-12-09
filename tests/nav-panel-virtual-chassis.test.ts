import { describe, it, expect, beforeEach, vi } from "vitest";
import { NavPanel, NavCallbacks } from "../src/components/nav-panel";
import { createHarness } from "./harness";

/**
 * A virtual chassis is one host row with its members nested beneath it, not a
 * folder: the row carries the member-count badge and expands on a click.
 */
describe("nav panel virtual chassis", () => {
  let container: HTMLElement;
  let panel: NavPanel;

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
    ]);
    h.ipc.mock("get_host_groups", []);
    const cb = {} as Record<string, ReturnType<typeof vi.fn>>;
    for (const k of [
      "onSelectHost",
      "onConnectHost",
      "onEditHost",
      "onKbTab",
      "onNewConnection",
      "onAddHostToGroup",
      "onTreeChanged",
    ]) {
      cb[k] = vi.fn();
    }
    cb.getActiveSessions = vi.fn(() => new Set<string>());
    localStorage.removeItem("comnd.nav.expandedGroups");
    localStorage.removeItem("comnd.nav.expandedChassis");
    container = h.mount();
    panel = new NavPanel(container, cb as unknown as NavCallbacks);
  });

  const row = (id: string) =>
    container.querySelector<HTMLElement>(`.nav-item[data-host-id="${id}"]`);

  it("renders the chassis as one host row with a member-count badge", async () => {
    await panel.refresh();

    const chassis = row("netbox:vc:900")!;
    expect(chassis).toBeTruthy();
    expect(chassis.querySelector(".nav-host-badge")?.textContent).toBe("2");
    expect(chassis.getAttribute("aria-expanded")).toBe("false");
    // Collapsed by default: the member is not rendered.
    expect(row("netbox:1")).toBeNull();
    expect(row("netbox:2")).toBeNull();
  });

  it("expands on a single click and collapses on the next", async () => {
    await panel.refresh();

    row("netbox:vc:900")!.click();
    const child = row("netbox:1");
    expect(child).toBeTruthy();
    expect(row("netbox:vc:900")!.getAttribute("aria-expanded")).toBe("true");
    // The member keeps its own row and no badge.
    expect(child!.querySelector(".nav-host-badge")).toBeNull();
    // The expansion survives a re-render (persisted state).
    expect(localStorage.getItem("comnd.nav.expandedChassis")).toContain("netbox:vc:900");

    row("netbox:vc:900")!.click();
    expect(row("netbox:1")).toBeNull();
    expect(row("netbox:2")).toBeNull();
  });

  it("keeps a badge for a chassis whose members are all collapsed", async () => {
    await panel.refresh();
    expect(
      container.querySelectorAll(".nav-host-badge"),
    ).toHaveLength(1);
  });
});
