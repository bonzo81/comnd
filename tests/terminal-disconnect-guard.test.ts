import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { TerminalView } from "../src/components/terminal-view";
import { createTerminalFake, host as hostFixture } from "./harness";
import {
  __configureSidePanel,
  __resetSidePanel,
  getSidePanelState,
  openSidePanel,
  setSidePanelMode,
} from "../src/lib/side-panel";
import type { NetBoxDeviceSummary } from "../src/lib/tauri-api";

// Only the fields this test cares about; the fixture fills the rest of Host.
const host = hostFixture({ id: "h1", display_name: "Test" });

function makeView() {
  const calls: { cb: string }[] = [];
  const view = new TerminalView(
    () => calls.push({ cb: "detach" }),
    () => calls.push({ cb: "disconnect" }),
    () => calls.push({ cb: "session-died" }),
    () => calls.push({ cb: "connection-lost" }),
    () => calls.push({ cb: "request-close" }),
    () => calls.push({ cb: "connect-host" }),
  );
  const container = document.createElement("div");
  // The clean-end branch requires the terminal to be inside a visible .app-view.
  const wrapper = document.createElement("div");
  wrapper.className = "app-view";
  document.body.appendChild(wrapper);
  wrapper.appendChild(container);
  view.mount(container);
  const root = (view as unknown as { root: HTMLElement }).root;
  return {
    view,
    calls,
    root,
    teardown: () => {
      (view as unknown as { cleanup(): void }).cleanup();
      wrapper.remove();
    },
  };
}

type Channel = { sessionId: number | null; state: string; dispose(): void };
function channelOf(view: TerminalView): Channel {
  return (view as unknown as { channel: Channel }).channel;
}

/** Emit an event through the mocked Tauri IPC bus (see tests/setup.ts). */
async function emitTauri(event: string, payload: unknown) {
  const { emit } = await import("@tauri-apps/api/event");
  await emit(event, payload);
}

function tick() {
  return new Promise((r) => setTimeout(r, 20));
}

/**
 * Swap the mounted view's real xterm for the test fake, so a test can read what
 * the session wrote. The gutter was built against the real terminal; this test
 * only exercises the write path, so drop it rather than mix two buffers.
 */
function useTerminalFake(view: TerminalView) {
  const fake = createTerminalFake({ rows: 24, cols: 80 });
  const seam = view as unknown as { terminal: unknown; timestampGutter: unknown };
  seam.terminal = fake.terminal;
  seam.timestampGutter = null;
  return fake;
}

describe("ssh-disconnected before ever connected", () => {
  it("does not bounce to host list; shows error instead", async () => {
    const { view, calls, root, teardown } = makeView();
    // Drive the real connect path: mints a session id + registers listeners.
    await view.connect(host);
    const ch = channelOf(view);

    // Simulate backend channel_eof arriving before ssh-connected ever fired.
    await emitTauri("ssh-disconnected", { reason: "channel_eof", session_id: ch.sessionId });
    await tick();

    // No bounce callbacks — the view stays put with an error overlay.
    expect(calls).toEqual([]);
    expect(ch.state).toBe("error");
    expect(root.querySelector(".tv-overlay-title")?.textContent).toBe("Connection Failed");

    ch.dispose();
    teardown();
  });

  it("still bounces after a real connection", async () => {
    const { view, calls, teardown } = makeView();
    await view.connect(host);
    const ch = channelOf(view);

    // Establish a real connection, then drop it cleanly.
    await emitTauri("ssh-connected", { reason: "ok", session_id: ch.sessionId });
    await tick();
    await emitTauri("ssh-disconnected", { reason: "channel_closed", session_id: ch.sessionId });
    await tick();

    expect(calls).toContainEqual({ cb: "disconnect" });
    expect(calls).not.toContainEqual({ cb: "connection-lost" });

    ch.dispose();
    teardown();
  });
});

describe("dropped connection", () => {
  beforeEach(() => __resetSidePanel());
  afterEach(() => __resetSidePanel());

  function netboxSummary(): NetBoxDeviceSummary {
    return {
      netbox_id: 201,
      name: "edge-01",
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
      interfaces: [],
      vlans: [],
      subnets: [],
      peers: [],
    };
  }

  it("keeps the tab and the banner so Reconnect stays reachable", async () => {
    const { view, calls, root, teardown } = makeView();
    await view.connect(host);
    const ch = channelOf(view);

    await emitTauri("ssh-connected", { reason: "ok", session_id: ch.sessionId });
    await tick();
    await emitTauri("ssh-disconnected", { reason: "connection_lost", session_id: ch.sessionId });
    await tick();

    // The app is told to keep the tab, never to remove it.
    expect(calls).toContainEqual({ cb: "connection-lost" });
    expect(calls).not.toContainEqual({ cb: "session-died" });
    expect(calls).not.toContainEqual({ cb: "disconnect" });
    expect(root.querySelector(".tv-banner")?.classList.contains("hidden")).toBe(false);

    // The banner talks about hosts, as the rest of the app does (issue #282).
    const message = root.querySelector(".tv-banner-msg")?.textContent ?? "";
    expect(message).toContain("host");
    expect(message).not.toContain("server");

    ch.dispose();
    teardown();
  });

  it("keeps the dropped session's output and separates the reconnected one", async () => {
    const { view, root, teardown } = makeView();
    const fake = useTerminalFake(view);
    await view.connect(host);
    const ch = channelOf(view);
    const firstSession = ch.sessionId;

    await emitTauri("ssh-connected", { reason: "ok", session_id: firstSession });
    await tick();
    // No newline: the remote dropping mid-line is the case the separator has
    // to start on a fresh line for.
    await emitTauri("ssh-output", { data: btoa("before-drop output"), session_id: firstSession });
    await tick();
    expect(fake.content).toContain("before-drop output");

    await emitTauri("ssh-disconnected", { reason: "connection_lost", session_id: firstSession });
    await tick();

    root.querySelector<HTMLButtonElement>(".tv-banner-reconnect")!.click();
    await vi.waitFor(() => expect(channelOf(view).sessionId).not.toBe(firstSession));
    const nextSession = channelOf(view).sessionId;

    // Clicking Reconnect must not wipe what explains the drop.
    expect(fake.content).toContain("before-drop output");

    await emitTauri("ssh-connected", { reason: "ok", session_id: nextSession });
    await tick();
    await emitTauri("ssh-output", { data: btoa("after-reconnect output"), session_id: nextSession });
    await tick();

    expect(fake.content).toContain("before-drop output");
    const separator = "── reconnected ";
    expect(fake.content).toMatch(/── reconnected \d{2}:\d{2}:\d{2} ──/);
    expect(fake.content.indexOf(separator)).toBeLessThan(
      fake.content.indexOf("after-reconnect output"),
    );
    // Dim (SGR 2) rather than a fixed colour, so it follows the terminal theme.
    expect(
      fake.written.some((chunk) => chunk.includes("\x1b[2m") && chunk.includes(separator)),
    ).toBe(true);

    ch.dispose();
    teardown();
  });

  it("fetches NetBox again after the dropped connection is republished", async () => {
    let fetches = 0;
    __configureSidePanel({
      loadNetbox: async () => {
        fetches += 1;
        return netboxSummary();
      },
    });
    const netboxHost = hostFixture({
      id: "netbox:201",
      display_name: "edge-01",
      source: "netbox",
    });
    const { view, calls, root, teardown } = makeView();

    // The app makes the tab the panel's subject before its first connect.
    view.setPanelActive(true);
    await view.connect(netboxHost);
    const ch = channelOf(view);
    await emitTauri("ssh-connected", { reason: "ok", session_id: ch.sessionId });
    await tick();

    openSidePanel();
    setSidePanelMode("netbox");
    await vi.waitFor(() =>
      expect(getSidePanelState().snapshot).toMatchObject({ kind: "netbox", phase: "ready" }),
    );
    expect(fetches).toBe(1);

    await emitTauri("ssh-disconnected", { reason: "connection_lost", session_id: ch.sessionId });
    await tick();
    expect(calls).toContainEqual({ cb: "connection-lost" });
    expect(getSidePanelState().snapshot).toMatchObject({
      kind: "netbox",
      phase: "empty",
      hostName: null,
    });

    // Reconnect is the banner's own control: it republishes this host, and the
    // dropped connection's summary is gone, so the panel fetches again.
    root.querySelector<HTMLButtonElement>(".tv-banner-reconnect")!.click();
    await vi.waitFor(() =>
      expect(getSidePanelState().snapshot).toMatchObject({ kind: "netbox", phase: "ready" }),
    );
    expect(fetches).toBe(2);

    ch.dispose();
    teardown();
  });

  it("does not reuse a summary fetched while disconnected for the new connection", async () => {
    let fetches = 0;
    __configureSidePanel({
      loadNetbox: async () => {
        fetches += 1;
        return netboxSummary();
      },
    });
    const netboxHost = hostFixture({
      id: "netbox:201",
      display_name: "edge-01",
      source: "netbox",
    });
    const { view, root, teardown } = makeView();

    view.setPanelActive(true);
    await view.connect(netboxHost);
    const ch = channelOf(view);
    await emitTauri("ssh-connected", { reason: "ok", session_id: ch.sessionId });
    await tick();
    openSidePanel();
    setSidePanelMode("netbox");
    await vi.waitFor(() =>
      expect(getSidePanelState().snapshot).toMatchObject({ kind: "netbox", phase: "ready" }),
    );
    expect(fetches).toBe(1);

    await emitTauri("ssh-disconnected", { reason: "connection_lost", session_id: ch.sessionId });
    await tick();

    // The user visits another tab and comes back before reconnecting. The
    // retained view republishes its host, so the page loads again while no SSH
    // session is live.
    view.setPanelActive(false);
    view.setPanelActive(true);
    await vi.waitFor(() =>
      expect(getSidePanelState().snapshot).toMatchObject({ kind: "netbox", phase: "ready" }),
    );
    expect(fetches).toBe(2);

    // Reconnect must not treat that summary as belonging to the new session:
    // the connection boundary drops it and the republish fetches once more.
    root.querySelector<HTMLButtonElement>(".tv-banner-reconnect")!.click();
    await vi.waitFor(() => expect(fetches).toBe(3));
    await vi.waitFor(() =>
      expect(getSidePanelState().snapshot).toMatchObject({ kind: "netbox", phase: "ready" }),
    );

    ch.dispose();
    teardown();
  });
});

/**
 * Issue #329 review follow-ups: what the retry loop may not do to the view's
 * own UI — hide the banner under the connect overlay, keep retrying after the
 * setting turns off, or leave the tab claiming "connecting" between attempts.
 */
describe("automatic reconnect UI", () => {
  beforeEach(() => __resetSidePanel());
  afterEach(() => __resetSidePanel());

  async function droppedView() {
    const made = makeView();
    await made.view.connect(host);
    const ch = channelOf(made.view);
    await emitTauri("ssh-connected", { reason: "ok", session_id: ch.sessionId });
    await tick();
    await emitTauri("ssh-disconnected", { reason: "connection_lost", session_id: ch.sessionId });
    await tick();
    return { ...made, ch };
  }

  const bannerText = (root: HTMLElement) =>
    root.querySelector(".tv-banner-msg")?.textContent ?? "";
  const overlayHidden = (root: HTMLElement) =>
    root.querySelector(".tv-overlay")?.classList.contains("hidden") ?? false;

  it("reports the wait in the banner and stops claiming the tab is connecting", async () => {
    const { view, root, ch, teardown } = await droppedView();

    expect(bannerText(root)).toMatch(/reconnecting to the host in 1s \(attempt 1\/6\)/);
    // No attempt is running during the backoff, so the tab must say disconnected.
    expect(view.connectionStatus).toBe("disconnected");

    ch.dispose();
    teardown();
  });

  it("keeps the connect overlay down while an automatic attempt runs", async () => {
    const { root, ch, teardown } = await droppedView();
    expect(overlayHidden(root)).toBe(true);

    // Let the 1s timer fire and the attempt start.
    await new Promise((resolve) => setTimeout(resolve, 1_200));

    expect(overlayHidden(root)).toBe(true);
    expect(root.querySelector(".tv-banner")?.classList.contains("hidden")).toBe(false);

    ch.dispose();
    teardown();
  });

  it("stops the pending retry when the setting is turned off", async () => {
    const { view, root, ch, teardown } = await droppedView();
    const sessionBefore = ch.sessionId;

    window.dispatchEvent(new CustomEvent("comnd:auto-reconnect", { detail: false }));
    expect(bannerText(root)).toBe("Connection lost — network dropped or host unreachable");

    // The 1s attempt must never happen, and no new session id is minted.
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(channelOf(view).sessionId).toBe(sessionBefore);

    ch.dispose();
    teardown();
  });

  it("raises the login overlay for an auth URL that arrives on an automatic attempt", async () => {
    const { view, root, ch, teardown } = await droppedView();
    // Let the 1s timer fire: the attempt runs with the overlay kept down.
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(overlayHidden(root)).toBe(true);

    // Browser auth arrives on the attempt's own session id, with no
    // ssh-auth-interactive event first.
    await emitTauri("ssh-auth-url", {
      url: "https://login.example/device",
      session_id: channelOf(view).sessionId,
    });
    await tick();

    expect(overlayHidden(root)).toBe(false);
    expect(root.querySelector(".tv-open-auth")?.textContent).toBe("Open login page");
    expect(bannerText(root)).toMatch(/Automatic reconnect to the host stopped/);

    ch.dispose();
    teardown();
  });

  it("does not open a session when the view is torn down during the settings read", async () => {
    const { view, teardown } = makeView();
    const pending = view.connect(host);
    // Teardown while the setting read / platform-index load is still pending.
    (view as unknown as { cleanup(): void }).cleanup();
    await pending;

    expect(channelOf(view).state).toBe("idle");
    expect(channelOf(view).sessionId).toBeNull();

    teardown();
  });
});
