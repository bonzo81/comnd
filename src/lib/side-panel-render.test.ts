/**
 * The detail branch is the single renderer both panel homes use, so its
 * reference-link wiring is proven here once rather than per window.
 */
import { describe, expect, it, vi } from "vitest";
import { command } from "../../tests/harness";
import { openUrl } from "./tauri-api";
import type { NetBoxResolvedSummary } from "./side-panel";
import { renderSidePanel, type SidePanelHandlers } from "./side-panel-render";

vi.mock("./tauri-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./tauri-api")>();
  return { ...actual, openUrl: vi.fn() };
});

function handlers(over: Partial<SidePanelHandlers> = {}): SidePanelHandlers {
  return {
    play: vi.fn(),
    add: vi.fn(),
    runExample: vi.fn(),
    retryNetbox: vi.fn(),
    refreshNetbox: vi.fn(),
    connect: vi.fn(),
    switchSession: vi.fn(),
    openLink: vi.fn(),
    ...over,
  };
}

function resolvedSummary(): NetBoxResolvedSummary {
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
    vlans: [],
    subnets: [],
    peers: [],
  };
}

describe("renderSidePanel detail", () => {
  it("opens the platform reference link through openUrl", () => {
    vi.mocked(openUrl).mockReset().mockResolvedValue(undefined);
    const root = document.createElement("div");

    renderSidePanel(
      root,
      {
        kind: "detail",
        command: command("show version"),
        referenceUrl: "https://example.test/iosxe",
      },
      handlers(),
    );

    root.querySelector<HTMLElement>(".cmd-ref-link")!.click();

    expect(openUrl).toHaveBeenCalledWith("https://example.test/iosxe");
  });
});

describe("renderSidePanel netbox", () => {
  it("names the host in the empty pane", () => {
    const root = document.createElement("div");
    renderSidePanel(
      root,
      { kind: "netbox", phase: "empty", hostName: "switch-01" },
      handlers(),
    );
    expect(root.textContent).toContain("switch-01");
    expect(root.querySelector(".nbd-refresh")).toBeNull();
    expect(root.querySelector(".nbd-retry")).toBeNull();
  });

  it("says there is no active session when the pane has no host", () => {
    const root = document.createElement("div");
    renderSidePanel(root, { kind: "netbox", phase: "empty", hostName: null }, handlers());
    expect(root.textContent).toContain("No active session");
  });

  it("offers a visible, named Refresh control on the ready pane", () => {
    const root = document.createElement("div");
    const refreshNetbox = vi.fn();
    renderSidePanel(
      root,
      { kind: "netbox", hostId: "netbox:201", phase: "ready", summary: resolvedSummary() },
      handlers({ refreshNetbox }),
    );

    const refresh = root.querySelector<HTMLButtonElement>(".nbd-refresh");
    expect(refresh).not.toBeNull();
    expect(refresh!.tagName).toBe("BUTTON");
    expect(refresh!.hasAttribute("hidden")).toBe(false);
    expect(refresh!.getAttribute("aria-label")).toBe("Refresh NetBox device details");
    expect(refresh!.textContent?.trim()).toBe("Refresh");

    refresh!.click();
    expect(refreshNetbox).toHaveBeenCalledTimes(1);
  });

  it("keeps Retry on the error pane and nothing else", () => {
    const root = document.createElement("div");
    const retryNetbox = vi.fn();
    renderSidePanel(
      root,
      { kind: "netbox", hostId: "netbox:201", phase: "error", message: "boom" },
      handlers({ retryNetbox }),
    );

    expect(root.querySelector(".nbd-refresh")).toBeNull();
    const retry = root.querySelector<HTMLButtonElement>(".nbd-retry");
    expect(retry).not.toBeNull();
    retry!.click();
    expect(retryNetbox).toHaveBeenCalledTimes(1);
  });
});
