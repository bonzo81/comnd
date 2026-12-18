import { describe, expect, it } from "vitest";
import { host } from "../../tests/harness";
import {
  connectAccountKey, effectiveConnectUsername, findMatchingHost, formatSshLinkEndpoint,
  isSameConnectAccount, normalizeLinkHost, parseSshLink, resolveSshLinkHost,
  validateSshLinkUsername,
} from "./ssh-link";

function parsed(input: string) {
  const result = parseSshLink(input);
  if (!result.ok) throw new Error(`expected ${input} to parse: ${result.error}`);
  return result.link;
}

describe("parseSshLink", () => {
  it("accepts host, host:port, user@host and user@host:port", () => {
    expect(parsed("ssh://core-sw1.example.com")).toEqual({
      username: null,
      host: "core-sw1.example.com",
      port: 22,
    });
    expect(parsed("ssh://core-sw1.example.com:2222")).toEqual({
      username: null,
      host: "core-sw1.example.com",
      port: 2222,
    });
    expect(parsed("ssh://admin@Core-SW1.Example.COM")).toEqual({
      username: "admin",
      host: "core-sw1.example.com",
      port: 22,
    });
    expect(parsed("SSH://admin@core-sw1.example.com:2200")).toEqual({
      username: "admin",
      host: "core-sw1.example.com",
      port: 2200,
    });
  });

  it("accepts a single trailing slash from OS and browser link normalization", () => {
    expect(parsed("ssh://core-sw1.example.com/")).toEqual({
      username: null,
      host: "core-sw1.example.com",
      port: 22,
    });
    expect(parsed("ssh://admin@[2001:db8::1]:2222/")).toEqual({
      username: "admin",
      host: "2001:db8::1",
      port: 2222,
    });
  });

  it("accepts IPv4 and canonicalizes bracketed IPv6 literals", () => {
    expect(parsed("ssh://192.0.2.10:2222")).toEqual({
      username: null,
      host: "192.0.2.10",
      port: 2222,
    });
    expect(parsed("ssh://[2001:DB8:0:0::1]:2222")).toEqual({
      username: null,
      host: "2001:db8::1",
      port: 2222,
    });
    expect(formatSshLinkEndpoint({ host: "2001:db8::1", port: 2222 })).toBe(
      "[2001:db8::1]:2222",
    );
  });

  it("accepts the port bounds and rejects out-of-range or malformed ports", () => {
    expect(parsed("ssh://host:1").port).toBe(1);
    expect(parsed("ssh://host:65535").port).toBe(65535);
    for (const input of [
      "ssh://host:0",
      "ssh://host:65536",
      "ssh://host:-1",
      "ssh://host:",
      "ssh://host:22a",
      "ssh://host:022",
      "ssh://host:999999",
      "ssh://host:22:33",
      "ssh://[2001:db8::1]:0",
      "ssh://[2001:db8::1]:",
    ]) {
      expect(parseSshLink(input).ok, input).toBe(false);
    }
  });

  it("rejects credentials, garbage components and malformed hosts", () => {
    for (const input of [
      "",
      "   ",
      "http://host",
      "ssh:host",
      " ssh://host",
      "ssh://host ",
      "ssh://host/path",
      "ssh://host//",
      "ssh://host/?name=1",
      "ssh://host/#frag",
      "ssh://host?name=1",
      "ssh://host#frag",
      "ssh://host\\path",
      "ssh://host.",
      "ssh://host_name",
      "ssh://host..example.com",
      "ssh://user:password@host",
      "ssh://@host",
      "ssh://user@@host",
      "ssh://user@",
      "ssh://",
      "ssh://:22",
      "ssh://user name@host",
      "ssh://999.1.1.1",
      "ssh://010.0.0.1",
      "ssh://2001:db8::1",
      "ssh://[2001:db8::1",
      "ssh://[2001:db8::1]junk",
      "ssh://[not-ipv6]",
      "ssh://[2001:db8::1%25eth0]",
      'ssh://host"',
      'ssh://admin@host"',
      '"ssh://host"',
    ]) {
      expect(parseSshLink(input).ok, input).toBe(false);
    }
  });
});

describe("validateSshLinkUsername", () => {
  it("trims and accepts safe usernames", () => {
    expect(validateSshLinkUsername("  netops.user_1 ")).toEqual({
      ok: true,
      username: "netops.user_1",
    });
  });

  it("rejects empty and unsafe usernames", () => {
    for (const value of ["", "   ", "user name", "user:pass", "user@host", "user/name", "user\nname", "user\tname"]) {
      expect(validateSshLinkUsername(value).ok, JSON.stringify(value)).toBe(false);
    }
  });
});

describe("findMatchingHost", () => {
  it("matches host + port case-insensitively and normalizes bracketed IPv6", () => {
    const saved = host({ id: "h-1", hostname: "Core-SW1.Example.com", port: 2222 });
    expect(findMatchingHost([saved], parsed("ssh://core-sw1.example.com:2222"))).toBe(saved);
    expect(findMatchingHost([saved], parsed("ssh://core-sw1.example.com"))).toBeNull();

    const v6 = host({ id: "h-2", hostname: "[2001:DB8::1]", port: 22 });
    expect(findMatchingHost([v6], parsed("ssh://[2001:db8::1]"))).toBe(v6);
  });

  it("skips virtual-chassis containers and empty hostnames", () => {
    const chassis = host({ id: "netbox:vc:1", hostname: "core", port: 22 });
    const empty = host({ id: "h-empty", hostname: "  ", port: 22 });
    const real = host({ id: "h-real", hostname: "core", port: 22 });
    expect(findMatchingHost([chassis, empty, real], parsed("ssh://core"))).toBe(real);
  });

  it("prefers a user host over a NetBox duplicate", () => {
    const netbox = host({ id: "netbox:9", hostname: "core", port: 22, source: "netbox" });
    const user = host({ id: "h-user", hostname: "core", port: 22, source: null });
    expect(findMatchingHost([netbox, user], parsed("ssh://core"))).toBe(user);
    expect(findMatchingHost([netbox], parsed("ssh://core"))).toBe(netbox);
  });
});

describe("resolveSshLinkHost", () => {
  it("clones a saved host with the link target and does not mutate the saved host", () => {
    const saved = host({
      id: "h-1",
      display_name: "Core Switch",
      hostname: "core.example.com",
      port: 2222,
      username: "saved-user",
      tags: ["prod"],
    });
    const link = parsed("ssh://link-user@core.example.com:2222");
    const resolved = resolveSshLinkHost(link, saved);

    expect(resolved.host.id).toBe("h-1");
    expect(resolved.host.display_name).toBe("Core Switch");
    expect(resolved.host.username).toBe("link-user");
    expect(resolved.host.tags).toEqual(["prod"]);
    expect(resolved.host.link_target).toEqual({
      hostname: "core.example.com",
      port: 2222,
      username: "link-user",
    });
    expect(resolved.initialUsername).toBe("link-user");
    expect(resolved.savedHost).toBe(saved);
    expect(saved.username).toBe("saved-user");
    expect(saved.link_target).toBeUndefined();
  });

  it("falls back to the saved username when the link omits one", () => {
    const saved = host({ id: "h-1", hostname: "core", port: 22, username: "saved-user" });
    const resolved = resolveSshLinkHost(parsed("ssh://core"), saved);
    expect(resolved.initialUsername).toBe("saved-user");
    expect(resolved.host.username).toBe("saved-user");
    expect(resolved.target.username).toBe("saved-user");
  });

  it("builds a transient host for an unsaved link with no stored id", () => {
    const link = parsed("ssh://admin@[2001:db8::1]:2222");
    const resolved = resolveSshLinkHost(link, null);

    expect(resolved.host.id).toBe("ssh-link:2001:db8::1:2222");
    expect(resolved.host.hostname).toBe("2001:db8::1");
    expect(resolved.host.port).toBe(2222);
    expect(resolved.host.username).toBe("admin");
    expect(resolved.host.credential).toEqual({ type: "password" });
    expect(resolved.host.source).toBeNull();
    expect(resolved.host.link_target).toEqual({
      hostname: "2001:db8::1",
      port: 2222,
      username: "admin",
    });
    expect(resolved.savedHost).toBeNull();
  });

  it("normalizes saved hostnames for matching", () => {
    expect(normalizeLinkHost(" Core.Example.COM ")).toBe("core.example.com");
    expect(normalizeLinkHost("[2001:DB8::1]")).toBe("2001:db8::1");
    expect(normalizeLinkHost("010.0.0.1")).toBe("010.0.0.1");
  });
});

describe("account-aware connection identity", () => {
  it("uses the link username override when present", () => {
    const saved = host({ id: "h-1", username: "saved" });
    expect(effectiveConnectUsername(saved)).toBe("saved");
    expect(
      effectiveConnectUsername({
        ...saved,
        link_target: { hostname: "core", port: 22, username: "override" },
      }),
    ).toBe("override");
    expect(
      effectiveConnectUsername({
        ...saved,
        link_target: { hostname: "core", port: 22, username: null },
      }),
    ).toBe("saved");
  });

  it("matches only the same host id and effective account", () => {
    const saved = host({ id: "h-1", hostname: "core", port: 22, username: "saved" });
    const same = resolveSshLinkHost(parsed("ssh://saved@core"), saved).host;
    const different = resolveSshLinkHost(parsed("ssh://admin@core"), saved).host;
    const otherHost = host({ id: "h-2", hostname: "core", port: 22, username: "saved" });

    expect(isSameConnectAccount(saved, same)).toBe(true);
    expect(isSameConnectAccount(saved, different)).toBe(false);
    expect(isSameConnectAccount(saved, otherHost)).toBe(false);
    expect(connectAccountKey(saved)).toBe(connectAccountKey(same));
    expect(connectAccountKey(saved)).not.toBe(connectAccountKey(different));
  });

  it("separates accounts on the same unsaved endpoint", () => {
    const alice = resolveSshLinkHost(parsed("ssh://alice@core:2222"), null).host;
    const bob = resolveSshLinkHost(parsed("ssh://bob@core:2222"), null).host;
    const aliceAgain = resolveSshLinkHost(parsed("ssh://alice@core:2222"), null).host;

    expect(isSameConnectAccount(alice, bob)).toBe(false);
    expect(isSameConnectAccount(alice, aliceAgain)).toBe(true);
  });
});
