/**
 * Strict ssh:// link parsing and resolution (issue #358).
 *
 * Only the forms the issue allows are accepted: ssh://host, ssh://host:port,
 * ssh://user@host and ssh://user@host:port, including bracketed IPv6 literals.
 * Credentials, paths, queries, fragments and trailing garbage are rejected
 * rather than guessed at. Parsing lives in the frontend so validation does not
 * depend on the backend and runs on every incoming link, with the dialog on or
 * off.
 */

import { isChassisContainerHost, isNetboxHost } from "./host-filters";
import type { Host, SshLinkTarget } from "./tauri-api";

export interface SshLink {
  /** URL username, or null when the link omitted one. */
  username: string | null;
  /** Normalized host: lowercase DNS/IPv4, canonical unbracketed IPv6. */
  host: string;
  port: number;
}

export type SshLinkParseResult =
  | { ok: true; link: SshLink }
  | { ok: false; error: string };

export type SshLinkUsernameResult =
  | { ok: true; username: string }
  | { ok: false; error: string };

export interface ResolvedSshLink {
  /** Connectable host object; transient for unsaved links, never persisted. */
  host: Host;
  target: SshLinkTarget;
  /** Username to prefill in the confirmation dialog. */
  initialUsername: string;
  savedHost: Host | null;
}

const SSH_PREFIX = /^ssh:\/\//i;
const USERNAME_RE = /^[A-Za-z0-9._~-]+$/;
const DNS_LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const NUMERIC_HOST_RE = /^[0-9.]+$/;
const PORT_RE = /^[1-9]\d{0,4}$/;

function fail(error: string): SshLinkParseResult {
  return { ok: false, error };
}

function canonicalizeIpv6(literal: string): string | null {
  if (!literal || literal.includes("%") || !/^[0-9A-Fa-f:.]+$/.test(literal)) return null;
  try {
    const hostname = new URL(`http://[${literal}]/`).hostname;
    if (!hostname.startsWith("[") || !hostname.endsWith("]")) return null;
    const inner = hostname.slice(1, -1);
    return inner.includes(":") ? inner.toLowerCase() : null;
  } catch {
    return null;
  }
}

function normalizeIpv4(host: string): string | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith("0")) return null;
    if (Number(part) > 255) return null;
  }
  return parts.map((part) => String(Number(part))).join(".");
}

function normalizeDnsHost(host: string): string | null {
  if (host.length > 253 || host.endsWith(".")) return null;
  const labels = host.split(".");
  if (labels.some((label) => !DNS_LABEL_RE.test(label))) return null;
  return labels.map((label) => label.toLowerCase()).join(".");
}

/** Normalize a saved hostname for matching against a parsed link host. */
export function normalizeLinkHost(raw: string): string {
  const host = raw.trim();
  if (!host) return "";
  if (host.startsWith("[") && host.endsWith("]")) {
    return canonicalizeIpv6(host.slice(1, -1)) ?? host.toLowerCase();
  }
  if (host.includes(":")) {
    return canonicalizeIpv6(host) ?? host.toLowerCase();
  }
  if (NUMERIC_HOST_RE.test(host)) {
    return normalizeIpv4(host) ?? host;
  }
  return normalizeDnsHost(host) ?? host.toLowerCase().replace(/\.$/, "");
}

/** Username a connection actually authenticates with (link override wins). */
export function effectiveConnectUsername(host: Pick<Host, "username" | "link_target">): string {
  return (host.link_target?.username ?? host.username).trim();
}

/** True when two host objects describe the same saved host and account. */
export function isSameConnectAccount(
  a: Pick<Host, "id" | "username" | "link_target">,
  b: Pick<Host, "id" | "username" | "link_target">,
): boolean {
  return a.id === b.id && effectiveConnectUsername(a) === effectiveConnectUsername(b);
}

/** Duplicate-session guard key: the saved host plus the effective account. */
export function connectAccountKey(host: Pick<Host, "id" | "username" | "link_target">): string {
  return `${host.id}\u0000${effectiveConnectUsername(host)}`;
}

/** Human-readable host:port, bracketing IPv6 literals. */
export function formatSshLinkEndpoint(link: Pick<SshLink, "host" | "port">): string {
  const host = link.host.includes(":") ? `[${link.host}]` : link.host;
  return `${host}:${link.port}`;
}

export function parseSshLink(input: string): SshLinkParseResult {
  if (input.trim() === "") return fail("The ssh:// link is empty.");
  const prefix = SSH_PREFIX.exec(input);
  if (!prefix) return fail("Only ssh:// links are supported.");
  if (input !== input.trim() || /[\s\x00-\x1f\x7f]/.test(input)) {
    return fail("The ssh:// link contains whitespace or control characters.");
  }

  let rest = input.slice(prefix[0].length);
  if (rest === "") return fail("The ssh:// link is missing a host.");
  // Windows and browsers commonly serialize ssh://host as ssh://host/ (an empty
  // path). Accept exactly that; any real path, query, fragment or second slash
  // is still rejected.
  if (rest.endsWith("/")) rest = rest.slice(0, -1);
  if (/[/?#\\]/.test(rest)) {
    return fail("The ssh:// link has extra path, query or fragment components.");
  }

  const at = rest.indexOf("@");
  let hostPort = rest;
  if (at !== -1) {
    if (rest.indexOf("@", at + 1) !== -1) {
      return fail("The ssh:// link contains more than one '@'.");
    }
    const userinfo = rest.slice(0, at);
    hostPort = rest.slice(at + 1);
    if (userinfo.includes(":")) {
      return fail("Credentials are not allowed in an ssh:// link.");
    }
    if (userinfo === "") return fail("The ssh:// link has an empty username before '@'.");
    if (!USERNAME_RE.test(userinfo)) {
      return fail("The username in the ssh:// link contains characters that are not allowed.");
    }
  }

  if (hostPort === "") return fail("The ssh:// link is missing a host.");

  let host: string;
  let portText: string | null = null;

  if (hostPort.startsWith("[")) {
    const close = hostPort.indexOf("]");
    if (close === -1) return fail("The IPv6 address in the ssh:// link is malformed.");
    const literal = hostPort.slice(1, close);
    if (literal.includes("[") || literal.includes("]")) {
      return fail("The IPv6 address in the ssh:// link is malformed.");
    }
    const canonical = canonicalizeIpv6(literal);
    if (!canonical) return fail("The IPv6 address in the ssh:// link is malformed.");
    const after = hostPort.slice(close + 1);
    if (after !== "") {
      if (!after.startsWith(":")) {
        return fail("The ssh:// link has extra components after the host.");
      }
      portText = after.slice(1);
    }
    host = canonical;
  } else {
    if (hostPort.includes("[") || hostPort.includes("]")) {
      return fail("The host in the ssh:// link is malformed.");
    }
    const firstColon = hostPort.indexOf(":");
    let hostname = hostPort;
    if (firstColon !== -1) {
      if (hostPort.indexOf(":", firstColon + 1) !== -1) {
        return fail("An IPv6 address must be enclosed in brackets, for example ssh://[2001:db8::1]:2222.");
      }
      hostname = hostPort.slice(0, firstColon);
      portText = hostPort.slice(firstColon + 1);
    }
    if (hostname === "") return fail("The ssh:// link is missing a host.");
    if (NUMERIC_HOST_RE.test(hostname)) {
      const ipv4 = normalizeIpv4(hostname);
      if (!ipv4) return fail("The host in the ssh:// link is not valid.");
      host = ipv4;
    } else {
      const dns = normalizeDnsHost(hostname);
      if (!dns) return fail("The host in the ssh:// link is not valid.");
      host = dns;
    }
  }

  let port = 22;
  if (portText !== null) {
    if (!PORT_RE.test(portText)) {
      return fail("The port in the ssh:// link must be a number from 1 to 65535.");
    }
    const parsed = Number(portText);
    if (parsed > 65535) {
      return fail("The port in the ssh:// link must be a number from 1 to 65535.");
    }
    port = parsed;
  }

  return {
    ok: true,
    link: { username: at === -1 ? null : rest.slice(0, at), host, port },
  };
}

export function validateSshLinkUsername(value: string): SshLinkUsernameResult {
  const username = value.trim();
  if (!username) return { ok: false, error: "Enter a username to connect." };
  if (/[\s\x00-\x1f\x7f]/.test(username) || !USERNAME_RE.test(username)) {
    return {
      ok: false,
      error: "The username can use letters, digits, dot, underscore, tilde and hyphen only.",
    };
  }
  return { ok: true, username };
}

/**
 * Find a saved connection by normalized hostname + port. Prefers a user host
 * over a NetBox duplicate and skips virtual-chassis container rows.
 */
export function findMatchingHost(
  hosts: readonly Host[],
  link: Pick<SshLink, "host" | "port">,
): Host | null {
  let netboxMatch: Host | null = null;
  for (const host of hosts) {
    if (!host.id || isChassisContainerHost(host)) continue;
    if (!host.hostname || host.hostname.trim() === "") continue;
    if (host.port !== link.port) continue;
    if (normalizeLinkHost(host.hostname) !== link.host) continue;
    if (!isNetboxHost(host)) return host;
    netboxMatch ??= host;
  }
  return netboxMatch;
}

/**
 * Build the connectable host and transient link target for a parsed link.
 * A saved host is cloned so its settings are reused without being modified or
 * saved; an unsaved link gets a synthetic id that matches no stored host.
 */
export function resolveSshLinkHost(
  link: SshLink,
  savedHost: Host | null,
  usernameInput?: string | null,
): ResolvedSshLink {
  const username =
    usernameInput === undefined || usernameInput === null
      ? (link.username ?? savedHost?.username ?? "").trim()
      : usernameInput.trim();
  const target: SshLinkTarget = {
    hostname: link.host,
    port: link.port,
    username: username || null,
  };

  if (savedHost) {
    return {
      host: {
        ...savedHost,
        username: username || savedHost.username,
        legacy_ssh: { ...savedHost.legacy_ssh },
        link_target: target,
      },
      target,
      initialUsername: (link.username ?? savedHost.username ?? "").trim(),
      savedHost,
    };
  }

  return {
    host: {
      id: `ssh-link:${link.host}:${link.port}`,
      display_name: link.host,
      hostname: link.host,
      port: link.port,
      username,
      credential: { type: "password" },
      platform: "linux-bash",
      os_version: null,
      highlight_profile: null,
      notes: null,
      last_connected: null,
      created_at: "",
      sort_order: 0,
      tags: [],
      group_id: null,
      legacy_ssh: { kex: false, group1: false, mac: false, cipher: false },
      source: null,
      link_target: target,
    },
    target,
    initialUsername: (link.username ?? "").trim(),
    savedHost: null,
  };
}
