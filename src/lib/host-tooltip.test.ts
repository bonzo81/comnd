import { describe, expect, it } from "vitest";
import type { Host } from "./tauri-api";
import { HOST_TOOLTIP_ID, HostTooltip, hostTooltipRows, renderHostTooltipHtml } from "./host-tooltip";

function makeHost(overrides: Partial<Host> = {}): Host {
  return {
    id: "h1",
    display_name: "Core Router",
    hostname: "192.168.1.1",
    port: 22,
    username: "admin",
    platform: "cisco-iosxe",
    os_version: "17.6",
    highlight_profile: null,
    notes: "rack A4, keep secret",
    last_connected: null,
    created_at: "2026-01-01T00:00:00Z",
    sort_order: 0,
    tags: ["core"],
    group_id: "folder/lab",
    legacy_ssh: { kex: false, group1: false, mac: false, cipher: false },
    source: null,
    ...overrides,
  };
}

describe("hostTooltipRows", () => {
  it("shows hostname, port, platform, and os version when set", () => {
    expect(hostTooltipRows(makeHost())).toEqual([
      { label: "Hostname/IP", value: "192.168.1.1" },
      { label: "Port", value: "22" },
      { label: "Platform", value: "Cisco IOS-XE" },
      { label: "OS Version", value: "17.6" },
    ]);
  });

  it("omits the os version row entirely when null — no empty row, no 'null'", () => {
    const rows = hostTooltipRows(makeHost({ os_version: null }));
    expect(rows.map((r) => r.label)).toEqual(["Hostname/IP", "Port", "Platform"]);
  });

  it("also omits the os version row when it is an empty string", () => {
    const rows = hostTooltipRows(makeHost({ os_version: "" }));
    expect(rows).toHaveLength(3);
    expect(rows.some((r) => r.value === "")).toBe(false);
  });

  it("maps known platforms to their display label and falls back to the raw id", () => {
    expect(hostTooltipRows(makeHost({ platform: "cisco-nxos" }))[2].value).toBe("Cisco NX-OS");
    expect(hostTooltipRows(makeHost({ platform: "custom-fw" }))[2].value).toBe("custom-fw");
  });

  it("shows the chassis name and NetBox's count, not the synced member count", () => {
    const rows = hostTooltipRows(
      makeHost({
        netbox_chassis_name: "core-sw",
        netbox_chassis_member_count: 8,
        // Only two members are in Comnd's synced list; NetBox reports eight.
        netbox_chassis_members: ["core-sw-1", "core-sw-2"],
      }),
    );
    expect(rows[3]).toEqual({ label: "Virtual chassis", value: "core-sw (8 members)" });
    expect(rows[3].value).not.toContain("2 members");
  });

  it("omits the chassis row for a standalone host", () => {
    const rows = hostTooltipRows(makeHost());
    expect(rows.some((r) => r.label === "Virtual chassis")).toBe(false);
    expect(rows[3]).toEqual({ label: "OS Version", value: "17.6" });
  });

  it("shows no chassis row when the chassis has no name or no count", () => {
    expect(
      hostTooltipRows(makeHost({ netbox_chassis_name: "  ", netbox_chassis_member_count: 4 })).some(
        (r) => r.label === "Virtual chassis",
      ),
    ).toBe(false);
    expect(
      hostTooltipRows(makeHost({ netbox_chassis_name: "core-sw", netbox_chassis_member_count: null })).some(
        (r) => r.label === "Virtual chassis",
      ),
    ).toBe(false);
  });

  it("shows an em dash for a NetBox device with no primary IP", () => {
    const rows = hostTooltipRows(makeHost({ hostname: "", source: "netbox" }));
    expect(rows[0]).toEqual({ label: "Hostname/IP", value: "—" });
  });

  it("drops the address and port rows for a chassis row", () => {
    const rows = hostTooltipRows(
      makeHost({
        id: "netbox:vc:900",
        hostname: "",
        source: "netbox",
        netbox_chassis_name: "core-sw",
        netbox_chassis_member_count: 4,
        netbox_chassis_members: ["a (1)", "a (2)", "a (3)", "a (4)"],
      }),
    );
    expect(rows.map((r) => r.label)).toEqual(["Platform", "Virtual chassis", "OS Version"]);
    expect(rows[1].value).toBe("core-sw (4 members)");
  });
});

describe("renderHostTooltipHtml", () => {
  it("renders exactly one row per entry", () => {
    expect(renderHostTooltipHtml(makeHost()).match(/nav-host-tip-row/g)).toHaveLength(4);
    expect(renderHostTooltipHtml(makeHost({ os_version: null })).match(/nav-host-tip-row/g)).toHaveLength(3);
  });

  it("lists the chassis members under the rows", () => {
    const html = renderHostTooltipHtml(
      makeHost({
        netbox_chassis_member_count: 2,
        netbox_chassis_members: ["switch-DC-1 (1)", "switch-DC-1 (2)"],
      }),
    );
    expect(html.match(/class="nav-host-tip-member"/g)).toHaveLength(2);
    expect(html).toContain("switch-DC-1 (1)");
    expect(html).toContain("switch-DC-1 (2)");
  });

  it("omits the member block when there is no list", () => {
    expect(renderHostTooltipHtml(makeHost())).not.toContain("nav-host-tip-members");
    expect(
      renderHostTooltipHtml(makeHost({ netbox_chassis_members: [] })),
    ).not.toContain("nav-host-tip-members");
  });

  it("escapes html in member names", () => {
    const html = renderHostTooltipHtml(
      makeHost({ netbox_chassis_members: ["<img src=x onerror=alert(1)>"] }),
    );
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
  });

  it("escapes html in the chassis name", () => {
    const html = renderHostTooltipHtml(
      makeHost({ netbox_chassis_name: "<img src=x onerror=alert(1)>", netbox_chassis_member_count: 2 }),
    );
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
  });

  it("never includes username, site/location, folder path, or any other host field", () => {
    const html = renderHostTooltipHtml(makeHost());
    expect(html).not.toContain("admin");
    expect(html).not.toContain("rack A4");
    expect(html).not.toContain("core");
    expect(html).not.toContain("folder/lab");
    expect(html).not.toContain("Core Router");
  });

  it("escapes html in labels and values", () => {
    const html = renderHostTooltipHtml(
      makeHost({ hostname: "<script>alert(1)</script>", os_version: "<b>17</b>" }),
    );
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<b>17</b>");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("&lt;b&gt;17&lt;/b&gt;");
  });
});

describe("HostTooltip", () => {
  it("shows beside a row, links it via aria-describedby, and hides cleanly", () => {
    document.body.innerHTML = "";
    const tip = new HostTooltip();
    const row = document.createElement("div");
    const btn = document.createElement("button");
    btn.className = "nav-item";
    row.appendChild(btn);
    document.body.appendChild(row);

    expect(tip.visible).toBe(false);
    expect(tip.anchorRow).toBeNull();

    tip.show(makeHost(), row);
    expect(tip.visible).toBe(true);
    expect(tip.anchorRow).toBe(row);
    expect(btn.getAttribute("aria-describedby")).toBe(HOST_TOOLTIP_ID);
    const el = document.getElementById(HOST_TOOLTIP_ID);
    expect(el?.getAttribute("role")).toBe("tooltip");
    expect(el?.textContent).toContain("192.168.1.1");
    expect(el?.textContent).toContain("17.6");

    tip.hide();
    expect(tip.visible).toBe(false);
    expect(tip.anchorRow).toBeNull();
    expect(btn.hasAttribute("aria-describedby")).toBe(false);
    expect(el?.hidden).toBe(true);
  });
});
