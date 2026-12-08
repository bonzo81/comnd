import { afterEach, describe, expect, it, vi } from "vitest";
import { TerminalView } from "./terminal-view";
import type { SuggestionController } from "../lib/suggestion-controller";
import type { AutoReconnector } from "../lib/auto-reconnect";
import type { SessionEvent } from "../lib/session-channel";
import type { Host } from "../lib/tauri-api";

/**
 * Issue #314 review: the clipboard read is asynchronous, so a secret or auth
 * prompt can end before it resolves. The paste must keep the sink captured at
 * the key press and send nothing once that sink no longer owns the line.
 */
function makeView() {
  const view = new TerminalView(() => {}, () => {}, () => {}, () => {}, () => {}, () => {});
  const priv = view as unknown as {
    channel: { state: string; sessionId: number };
    controller: SuggestionController;
    pasteClipboard(): void;
  };
  // A live shell session; the controller decides secret vs command.
  priv.channel = { state: "connected", sessionId: 1 };
  const paste = vi.spyOn(priv.controller, "paste").mockImplementation(() => {});
  return { priv, paste };
}

function stubClipboard() {
  let resolveRead!: (text: string) => void;
  const readText = vi.fn(() => new Promise<string>((resolve) => {
    resolveRead = resolve;
  }));
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { readText },
  });
  return {
    resolve: (text: string) => resolveRead(text),
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  document.querySelectorAll("body > .modal-backdrop").forEach((el) => el.remove());
  document.getElementById("toast-container")?.remove();
});

describe("TerminalView paste context", () => {
  it("sends no single-line text when the secret prompt ends during the read", async () => {
    const { priv, paste } = makeView();
    priv.controller.onSecretPromptDetected();
    const clipboard = stubClipboard();

    priv.pasteClipboard();
    // The remote prints a normal prompt while the clipboard read is pending.
    priv.controller.onPromptDetected();
    clipboard.resolve("show run");
    await flush();

    expect(paste).not.toHaveBeenCalled();
    expect(priv.controller.input).toBe("");
  });

  it("sends no multi-line text when the secret prompt ends during the read", async () => {
    const { priv, paste } = makeView();
    priv.controller.onSecretPromptDetected();
    const clipboard = stubClipboard();

    priv.pasteClipboard();
    priv.controller.onPromptDetected();
    clipboard.resolve("show run\nshow version\n");
    await flush();

    // The gate still shows the text; Send must reject the stale context.
    const send = document.querySelector<HTMLButtonElement>(".paste-confirm-send");
    expect(send).not.toBeNull();
    send!.click();

    expect(paste).not.toHaveBeenCalled();
    expect(priv.controller.input).toBe("");
  });
});

/**
 * Issue #329: the view starts the reconnect loop only on a `connection_lost`
 * drop, hands automatic attempts to interactive auth, and stops when the
 * setting is off. The DOM-level banner copy is proven by the smoke scenario.
 */
interface ReconnectInternals {
  channel: { state: string; sessionId: number | null };
  host: Host | null;
  autoReconnectEnabled: boolean;
  reconnectLoop: AutoReconnector;
  handleSessionEvent(e: SessionEvent): void;
  connect(host: Host): Promise<void>;
  stopAutoReconnect(): void;
}

const testHost: Host = {
  id: "h-1",
  display_name: "Test Host",
  hostname: "127.0.0.1",
  port: 22,
  username: "smoke",
  credential: { type: "password" },
  platform: "linux-bash",
  os_version: null,
  highlight_profile: null,
  notes: null,
  last_connected: null,
  created_at: "2026-01-01T00:00:00Z",
  sort_order: 0,
  tags: [],
  group_id: null,
  legacy_ssh: { kex: false, group1: false, mac: false, cipher: false },
};

function makeReconnectView() {
  const view = new TerminalView(() => {}, () => {}, () => {}, () => {}, () => {}, () => {});
  const priv = view as unknown as ReconnectInternals;
  priv.channel = { state: "disconnected", sessionId: 1 };
  priv.host = testHost;
  const connect = vi.spyOn(priv, "connect").mockResolvedValue(undefined);
  return { priv, connect };
}

const drop = (reason: string): SessionEvent => ({
  type: "disconnected",
  reason,
  wasConnected: true,
});

describe("TerminalView auto-reconnect (#329)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("retries a connection_lost drop after 1s and settles on reconnect", () => {
    vi.useFakeTimers();
    const { priv, connect } = makeReconnectView();

    priv.handleSessionEvent(drop("connection_lost"));
    expect(priv.reconnectLoop.state).toEqual({ kind: "waiting", attempt: 1, delayMs: 1_000 });

    vi.advanceTimersByTime(999);
    expect(connect).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(connect).toHaveBeenCalledTimes(1);

    priv.handleSessionEvent({ type: "connected" });
    expect(priv.reconnectLoop.state).toEqual({ kind: "settling", attempt: 1 });
  });

  it.each(["channel_closed", "channel_eof"])("never retries a clean %s end", (reason) => {
    vi.useFakeTimers();
    const { priv, connect } = makeReconnectView();

    priv.handleSessionEvent(drop(reason));
    expect(priv.reconnectLoop.state).toEqual({ kind: "idle" });
    vi.advanceTimersByTime(60_000);
    expect(connect).not.toHaveBeenCalled();
  });

  it("does not retry when the global setting is off", () => {
    vi.useFakeTimers();
    const { priv, connect } = makeReconnectView();
    window.dispatchEvent(new CustomEvent("comnd:auto-reconnect", { detail: false }));
    expect(priv.autoReconnectEnabled).toBe(false);

    priv.handleSessionEvent(drop("connection_lost"));
    expect(priv.reconnectLoop.state).toEqual({ kind: "idle" });
    vi.advanceTimersByTime(60_000);
    expect(connect).not.toHaveBeenCalled();
  });

  it.each(["auth-interactive", "auth-round", "auth-url", "tofu-pending"] as const)(
    "hands an automatic attempt over to %s and stops without spinning",
    (type) => {
      vi.useFakeTimers();
      const { priv, connect } = makeReconnectView();

      priv.handleSessionEvent(drop("connection_lost"));
      vi.advanceTimersByTime(1_000);
      expect(connect).toHaveBeenCalledTimes(1);

      const event = type === "auth-url"
        ? { type, url: "https://idp.example/device" }
        : type === "auth-round"
          ? { type, prompts: [{ prompt: "Password: ", echo: false }] }
          : type === "tofu-pending"
            ? { type, hostKey: "ssh-ed25519 AAAA", fingerprint: "SHA256:x", keyType: "ssh-ed25519" }
            : { type };
      priv.handleSessionEvent(event as SessionEvent);

      expect(priv.reconnectLoop.state).toEqual({ kind: "stopped", reason: "auth" });
      vi.advanceTimersByTime(60 * 60 * 1_000);
      expect(connect).toHaveBeenCalledTimes(1);
    },
  );

  it("stops the loop when the user gives up, and keeps the manual path", () => {
    vi.useFakeTimers();
    const { priv, connect } = makeReconnectView();

    priv.handleSessionEvent(drop("connection_lost"));
    priv.stopAutoReconnect();

    expect(priv.reconnectLoop.state).toEqual({ kind: "idle" });
    vi.advanceTimersByTime(60_000);
    expect(connect).not.toHaveBeenCalled();
  });

  it("does not show the connect error overlay for a failed automatic attempt", () => {
    vi.useFakeTimers();
    const { priv } = makeReconnectView();
    // The loop owns the failure only once it has dispatched an attempt.
    expect(priv.reconnectLoop.ownsFailure).toBe(false);
    priv.handleSessionEvent(drop("connection_lost"));
    vi.advanceTimersByTime(1_000);
    expect(priv.reconnectLoop.ownsFailure).toBe(true);
    priv.handleSessionEvent({ type: "connect-failed", reason: "connection_lost" });
    expect(priv.reconnectLoop.state).toEqual({ kind: "waiting", attempt: 2, delayMs: 2_000 });
  });
});
