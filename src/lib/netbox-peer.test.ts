import { describe, expect, it } from "vitest";
import { bareAddress, resolvePeerHost } from "./netbox-peer";
import type { NetBoxDevicePeer } from "./tauri-api";

function peer(over: Partial<NetBoxDevicePeer> = {}): NetBoxDevicePeer {
  return {
    netbox_id: 300,
    name: "peer",
    display: "peer",
    primary_ip: null,
    ...over,
  };
}

const hosts = [
  { id: "netbox:201", hostname: "10.0.0.1", display_name: "core-rtr" },
  { id: "user-edge", hostname: "10.0.0.2", display_name: "edge-by-ip" },
  { id: "user-access", hostname: "access.example", display_name: "Access-SW" },
  { id: "user-v6", hostname: "2001:0db8:0:0:0:0:0:2", display_name: "v6-peer" },
  { id: "user-v6-bracketed", hostname: "[2001:db8::3]", display_name: "v6-bracketed" },
  { id: "user-mapped", hostname: "::ffff:c000:201", display_name: "mapped" },
];

describe("NetBox peer → host matching", () => {
  it("strips a CIDR mask and normalises case", () => {
    expect(bareAddress("10.0.0.1/24")).toBe("10.0.0.1");
    expect(bareAddress("2001:DB8::1/64")).toBe("2001:db8:0:0:0:0:0:1");
    expect(bareAddress(" 10.0.0.1 ")).toBe("10.0.0.1");
  });

  it("canonicalises the IPv6 forms host validation accepts", () => {
    const compressed = bareAddress("2001:db8::1/64");
    expect(bareAddress("2001:0db8:0:0:0:0:0:1")).toBe(compressed);
    expect(bareAddress("[2001:db8::1]")).toBe(compressed);
    expect(bareAddress("::1")).toBe("0:0:0:0:0:0:0:1");
    expect(bareAddress("access.example")).toBe("access.example");
    expect(bareAddress("10.0.0.1")).toBe("10.0.0.1");
  });

  it("canonicalises IPv4-mapped IPv6 literals", () => {
    const mapped = "0:0:0:0:0:ffff:c000:201";
    expect(bareAddress("::ffff:192.0.2.1/128")).toBe(mapped);
    expect(bareAddress("::ffff:c000:201")).toBe(mapped);
  });

  it("matches an expanded or bracketed IPv6 hostname by primary IP", () => {
    expect(
      resolvePeerHost(peer({ netbox_id: 210, primary_ip: "2001:db8::2/64" }), hosts)?.hostId,
    ).toBe("user-v6");
    expect(
      resolvePeerHost(peer({ netbox_id: 211, primary_ip: "2001:DB8::3/64" }), hosts)?.hostId,
    ).toBe("user-v6-bracketed");
    expect(
      resolvePeerHost(peer({ netbox_id: 212, primary_ip: "::ffff:192.0.2.1/128" }), hosts)
        ?.hostId,
    ).toBe("user-mapped");
  });

  it("matches by NetBox id first", () => {
    const found = resolvePeerHost(
      peer({ netbox_id: 201, name: "anything", primary_ip: "10.9.9.9/24" }),
      hosts,
    );
    expect(found).toEqual({ hostId: "netbox:201", label: "core-rtr" });
  });

  it("matches by primary IP when the host id is absent", () => {
    const found = resolvePeerHost(
      peer({ netbox_id: 202, name: "anything", primary_ip: "10.0.0.2/24" }),
      hosts,
    );
    expect(found).toEqual({ hostId: "user-edge", label: "edge-by-ip" });
  });

  it("matches by name, case-insensitively, when id and IP fail", () => {
    const found = resolvePeerHost(
      peer({ netbox_id: 203, name: "access-sw", primary_ip: "10.9.9.9/24" }),
      hosts,
    );
    expect(found).toEqual({ hostId: "user-access", label: "Access-SW" });
  });

  it("returns null for an unmatched peer", () => {
    expect(
      resolvePeerHost(peer({ netbox_id: 204, name: "ghost", primary_ip: "10.9.9.9/24" }), hosts),
    ).toBeNull();
  });

  it("does not match a peer on a chassis-derived display name", () => {
    // Device 2 shows its chassis name (core-sw-1), which collides with the
    // absent device 1's device name. Matching on the display name would
    // resolve peer 1 to device 2.
    const chassisHosts = [
      {
        id: "netbox:2",
        hostname: "10.0.0.12",
        display_name: "core-sw-1",
        netbox_device_name: "core-sw-2",
      },
    ];
    expect(
      resolvePeerHost(peer({ netbox_id: 1, name: "core-sw-1" }), chassisHosts),
    ).toBeNull();
    // The member's own device name still matches, and the row keeps its
    // chassis label.
    expect(
      resolvePeerHost(peer({ netbox_id: 3, name: "core-sw-2" }), chassisHosts),
    ).toEqual({ hostId: "netbox:2", label: "core-sw-1" });
  });

  it("never resolves a peer to a chassis container row", () => {
    const chassisHosts = [
      {
        id: "netbox:vc:900",
        hostname: "",
        display_name: "core-sw",
        netbox_device_name: null,
      },
      {
        id: "netbox:1",
        hostname: "10.0.0.1",
        display_name: "core-sw-1",
        netbox_device_name: "core-sw-1",
      },
    ];
    // The container shares the chassis name but has no address.
    expect(
      resolvePeerHost(peer({ netbox_id: 900, name: "core-sw" }), chassisHosts),
    ).toBeNull();
    expect(
      resolvePeerHost(peer({ netbox_id: 901, name: "core-sw-1" }), chassisHosts)?.hostId,
    ).toBe("netbox:1");
  });

  it("keeps the id pass ahead of IP and name when all three would match", () => {
    const found = resolvePeerHost(
      peer({ netbox_id: 201, name: "Access-SW", primary_ip: "10.0.0.2/24" }),
      hosts,
    );
    expect(found?.hostId).toBe("netbox:201");
  });
});
