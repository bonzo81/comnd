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

  it("reveals a matching member while the chassis stays collapsed", async () => {
    await panel.refresh();
    expect(row("netbox:2")).toBeNull();

    const input = container.querySelector<HTMLInputElement>("#nav-host-search")!;
    input.value = "core-sw-2";
    input.dispatchEvent(new Event("input"));

    await wait(0);
    expect(row("netbox:2")).toBeTruthy();
    expect(row("netbox:vc:900")).toBeTruthy();
    // The reveal is temporary, not saved state.
    expect(localStorage.getItem("comnd.nav.expandedChassis")).toBeNull();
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

describe("nav panel incremental group expansion", () => {
  it("does not duplicate nested members when a group expands", async () => {
    const h = createHarness();
    h.ipc.mock("get_host_groups", [h.fixtures.hostGroup({ id: "g1", name: "DC1", parent_id: null })]);
    const parent = { group_id: "g1", parent_host_id: "netbox:vc:900" };
    h.ipc.mock("get_hosts", [
      h.fixtures.host({
        id: "netbox:vc:900",
        display_name: "core-sw",
        hostname: "",
        source: "netbox",
        group_id: "g1",
        netbox_chassis_member_count: 2,
      }),
      h.fixtures.host({
        id: "netbox:1",
        display_name: "core-sw-1",
        hostname: "10.0.0.1",
        source: "netbox",
        netbox_chassis_member_count: 2,
        ...parent,
      }),
      h.fixtures.host({
        id: "netbox:2",
        display_name: "core-sw-2",
        hostname: "10.0.0.2",
        source: "netbox",
        netbox_chassis_member_count: 2,
        ...parent,
      }),
    ]);
    localStorage.removeItem("comnd.nav.expandedGroups");
    localStorage.removeItem("comnd.nav.expandedChassis");
    const container = h.mount();
    const panel = new NavPanel(container, {
      onSelectHost: vi.fn(),
      onConnectHost: vi.fn(),
      onEditHost: vi.fn(),
      onKbTab: vi.fn(),
      onOpenReplay: vi.fn(),
      onNewConnection: vi.fn(),
      onAddHostToGroup: vi.fn(),
      onTreeChanged: vi.fn(),
      getActiveSessions: () => new Set<string>(),
    });
    await panel.refresh();

    // Expanding the group inserts the chassis, then re-renders its members.
    container.querySelector<HTMLElement>('.nav-group-row[data-group-id="g1"] > .nav-item')!.click();
    await wait(0);

    for (const id of ["netbox:vc:900", "netbox:1", "netbox:2"]) {
      const count = container.querySelectorAll(`.nav-host-row[data-host-id="${id}"]`).length;
      expect(count, `${id} rendered once`).toBeLessThanOrEqual(1);
    }
    // Expanding the chassis adds its members once each.
    container.querySelector<HTMLElement>('.nav-item[data-host-id="netbox:vc:900"]')!.click();
    await wait(260);
    for (const id of ["netbox:1", "netbox:2"]) {
      expect(container.querySelectorAll(`.nav-host-row[data-host-id="${id}"]`).length, id).toBe(1);
    }
  });
});

/**
 * Issue #327: a virtual-chassis member's tooltip names the chassis and the
 * count NetBox reports, which can exceed the members Comnd has synced.
 */
describe("nav panel host tooltip chassis row", () => {
  let container: HTMLElement;
  let panel: NavPanel;
  let cbs: Record<string, ReturnType<typeof vi.fn>>;

  const waitUntil = async (ok: () => boolean, message: string): Promise<void> => {
    for (let i = 0; i < 200; i++) {
      if (ok()) return;
      await wait(25);
    }
    throw new Error(message);
  };

  const waitForRow = async (id: string): Promise<HTMLElement> => {
    await waitUntil(() => row(id) !== null, `host row ${id} did not render`);
    return row(id)!;
  };

  const waitForTooltip = async (): Promise<HTMLElement> => {
    await waitUntil(() => {
      const tip = document.getElementById("nav-host-tooltip");
      return tip !== null && !tip.hidden;
    }, "host tooltip did not appear");
    return document.getElementById("nav-host-tooltip")!;
  };

  const chassisValue = (tip: HTMLElement): string | null => {
    const rowNode = Array.from(tip.querySelectorAll(".nav-host-tip-row")).find(
      (r) => r.querySelector(".nav-host-tip-label")?.textContent === "Virtual chassis",
    );
    return rowNode?.querySelector(".nav-host-tip-value")?.textContent ?? null;
  };

  const row = (id: string) =>
    container.querySelector<HTMLElement>(`.nav-item[data-host-id="${id}"]`);

  beforeEach(() => {
    // Each panel appends its own tooltip to document.body; drop stale ones so
    // getElementById cannot read a previous test's hidden element.
    document.querySelectorAll("#nav-host-tooltip").forEach((el) => el.remove());
    const h = createHarness();
    h.ipc.mock("get_hosts", [
      h.fixtures.host({
        id: "netbox:vc:900",
        display_name: "core-sw",
        hostname: "",
        source: "netbox",
        netbox_chassis_name: "core-sw",
        netbox_chassis_member_count: 8,
        netbox_chassis_members: ["core-sw-1", "core-sw-2"],
      }),
      h.fixtures.host({
        id: "netbox:1",
        display_name: "core-sw-1",
        hostname: "10.0.0.1",
        source: "netbox",
        netbox_chassis_name: "core-sw",
        netbox_chassis_member_count: 8,
        netbox_chassis_members: ["core-sw-1", "core-sw-2"],
        parent_host_id: "netbox:vc:900",
      }),
      h.fixtures.host({
        id: "netbox:9",
        display_name: "edge-rtr",
        hostname: "10.0.0.9",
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

  it("shows the chassis name and NetBox's count on hover of a member", async () => {
    await panel.refresh();
    row("netbox:vc:900")!.click();
    const member = await waitForRow("netbox:1");

    member.closest(".nav-host-row")!.dispatchEvent(new Event("pointerenter"));
    const tip = await waitForTooltip();

    // Only two members are synced; NetBox reports eight.
    expect(chassisValue(tip)).toBe("core-sw (8 members)");
    expect(tip.textContent).not.toContain("2 members");
  });

  it("shows the same chassis row on keyboard focus as on hover", async () => {
    await panel.refresh();
    row("netbox:vc:900")!.click();
    const member = await waitForRow("netbox:1");

    const hostRow = member.closest(".nav-host-row") as HTMLElement;
    hostRow.dispatchEvent(new Event("pointerenter"));
    const hoverTip = await waitForTooltip();
    const hoverValue = chassisValue(hoverTip);
    expect(hoverValue).toBe("core-sw (8 members)");

    hostRow.dispatchEvent(new Event("pointerleave"));
    await waitUntil(
      () => document.getElementById("nav-host-tooltip")?.hidden === true,
      "tooltip did not hide after the hover ended",
    );

    member.focus();
    const focusTip = await waitForTooltip();
    expect(chassisValue(focusTip)).toBe(hoverValue);
  });

  it("shows no chassis row for a standalone host", async () => {
    await panel.refresh();

    row("netbox:9")!.focus();
    const tip = await waitForTooltip();

    expect(tip.textContent).toContain("10.0.0.9");
    expect(chassisValue(tip)).toBeNull();
  });
});
