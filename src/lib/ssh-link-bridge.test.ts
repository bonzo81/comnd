import { afterEach, describe, expect, it, vi } from "vitest";
import { appConfig, host } from "../../tests/harness";
import type { AppConfig, Host } from "./tauri-api";
import type { SshLinkDialogOptions, SshLinkDialogResult } from "./ssh-link-dialog";
import { log } from "./logger";
import { createSshLinkBridge, type SshLinkBridgeDeps } from "./ssh-link-bridge";

interface SetupOptions {
  readConfig?: () => Promise<AppConfig>;
  pending?: () => Promise<string[]>;
  prompt?: (options: SshLinkDialogOptions) => Promise<SshLinkDialogResult>;
  subscribe?: (onLink: () => void) => Promise<unknown>;
  loadHosts?: () => Promise<readonly Host[]>;
  fallbackHosts?: readonly Host[];
  connect?: SshLinkBridgeDeps["connect"];
  confirmOff?: () => Promise<void>;
  reloadSettings?: () => Promise<void>;
}

function setup(overrides: SetupOptions = {}) {
  let listener: (() => void) | null = null;
  const notify = vi.fn();
  const connect = vi.fn(overrides.connect ?? (async () => {}));
  const prompt = vi.fn(overrides.prompt ?? (async (): Promise<SshLinkDialogResult> => ({
    action: "connect", username: "admin", dontAskAgain: false,
  })));
  const takePending = vi.fn(overrides.pending ?? (async () => []));
  const readConfig = vi.fn(overrides.readConfig ?? (async () =>
    appConfig({ ssh_link_handler: true, confirm_ssh_link: true })));
  const confirmOff = vi.fn(overrides.confirmOff ?? (async () => {}));
  const reloadSettings = vi.fn(overrides.reloadSettings ?? (async () => {}));
  const loadHosts = vi.fn(overrides.loadHosts ?? (async () => [host()]));
  const subscribe = vi.fn(overrides.subscribe ?? (async (onLink: () => void) => {
    listener = onLink;
    return () => {};
  }));

  const deps: SshLinkBridgeDeps = {
    connect,
    loadHosts,
    getHostsFallback: () => overrides.fallbackHosts ?? [host()],
    reloadSettings,
    subscribe,
    takePending,
    readConfig,
    confirmOff,
    prompt,
    notify,
  };
  const bridge = createSshLinkBridge(deps);
  return {
    bridge,
    notify,
    connect,
    prompt,
    takePending,
    readConfig,
    confirmOff,
    reloadSettings,
    loadHosts,
    subscribe,
    fireLink: () => listener?.(),
  };
}

function pendingOnce(urls: string[]): () => Promise<string[]> {
  let calls = 0;
  return async () => (calls++ === 0 ? urls : []);
}

const onConfig = (overrides: Partial<AppConfig> = {}) =>
  appConfig({ ssh_link_handler: true, confirm_ssh_link: true, ...overrides });

afterEach(() => {
  vi.restoreAllMocks();
});

describe("createSshLinkBridge", () => {
  it("attaches the listener before draining links queued at startup", async () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    const pending = vi.fn()
      .mockResolvedValueOnce(["ssh://admin@10.0.0.1"])
      .mockResolvedValueOnce([]);
    const h = setup({ pending });

    let subscribed = false;
    h.subscribe.mockImplementation(async (onLink: () => void) => {
      subscribed = true;
      expect(pending).not.toHaveBeenCalled();
      void onLink;
      return () => {};
    });

    await h.bridge.whenIdle();
    expect(subscribed).toBe(true);
    expect(pending).toHaveBeenCalled();
    expect(h.prompt).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it("ignores pending links while the handler is off, without prompting or connecting", async () => {
    vi.spyOn(log, "info").mockImplementation(() => {});
    const h = setup({
      pending: pendingOnce(["ssh://admin@10.0.0.1"]),
      readConfig: async () => appConfig({ ssh_link_handler: false }),
    });

    await h.bridge.whenIdle();
    expect(h.prompt).not.toHaveBeenCalled();
    expect(h.connect).not.toHaveBeenCalled();
    expect(h.notify).not.toHaveBeenCalled();
  });

  it("prompts with the saved host and links through the connect seam after confirmation", async () => {
    const h = setup({
      pending: pendingOnce(["ssh://ops@10.0.0.1"]),
      prompt: async () => ({ action: "connect", username: "deploy", dontAskAgain: false }),
    });

    await h.bridge.whenIdle();

    expect(h.prompt).toHaveBeenCalledWith({
      link: { username: "ops", host: "10.0.0.1", port: 22 },
      initialUsername: "ops",
      savedHostName: "Test Host",
    });
    expect(h.connect).toHaveBeenCalledTimes(1);
    const [resolved, onConnected, beforeDispatch] = h.connect.mock.calls[0] as [
      Host, (() => void) | undefined, () => Promise<boolean>,
    ];
    expect(resolved.hostname).toBe("10.0.0.1");
    expect(resolved.username).toBe("deploy");
    expect(resolved.link_target).toEqual({ hostname: "10.0.0.1", port: 22, username: "deploy" });
    expect(onConnected).toBeUndefined();
    await expect(beforeDispatch()).resolves.toBe(true);
  });

  it("does nothing when the confirmation dialog is dismissed", async () => {
    const h = setup({
      pending: pendingOnce(["ssh://10.0.0.1"]),
      prompt: async () => ({ action: "cancel" }),
    });

    await h.bridge.whenIdle();
    expect(h.prompt).toHaveBeenCalledTimes(1);
    expect(h.connect).not.toHaveBeenCalled();
  });

  it("uses the saved host username and display name when the link omits a username", async () => {
    const h = setup({
      pending: pendingOnce(["ssh://10.0.0.1"]),
      loadHosts: async () => [host({ display_name: "Core Switch", username: "netops" })],
    });

    await h.bridge.whenIdle();
    expect(h.prompt).toHaveBeenCalledWith(expect.objectContaining({
      initialUsername: "netops",
      savedHostName: "Core Switch",
    }));
  });

  it("falls back to nav-panel hosts when loading hosts fails", async () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    const h = setup({
      pending: pendingOnce(["ssh://10.0.0.1"]),
      loadHosts: async () => { throw new Error("ipc failed"); },
      fallbackHosts: [host({ display_name: "Fallback Host" })],
    });

    await h.bridge.whenIdle();
    expect(h.prompt).toHaveBeenCalledWith(expect.objectContaining({
      savedHostName: "Fallback Host",
    }));
    const message = String(warn.mock.calls[0]?.[1] ?? "");
    expect(message).toContain("Could not load hosts for ssh:// link matching:");
  });

  it("turns confirmation off after a confirmed connection when 'don't ask again' is ticked", async () => {
    const h = setup({
      pending: pendingOnce(["ssh://10.0.0.1"]),
      prompt: async () => ({ action: "connect", username: "admin", dontAskAgain: true }),
    });

    await h.bridge.whenIdle();
    const [, onConnected] = h.connect.mock.calls[0] as [Host, (() => void) | undefined];
    expect(onConnected).toBeTypeOf("function");
    onConnected?.();

    await vi.waitFor(() => expect(h.reloadSettings).toHaveBeenCalled());
    expect(h.confirmOff).toHaveBeenCalledTimes(1);
  });

  it("reports a failure to save the confirmation setting and skips settings reload", async () => {
    vi.spyOn(log, "warn").mockImplementation(() => {});
    const h = setup({
      pending: pendingOnce(["ssh://10.0.0.1"]),
      prompt: async () => ({ action: "connect", username: "admin", dontAskAgain: true }),
      confirmOff: async () => { throw new Error("write failed"); },
    });

    await h.bridge.whenIdle();
    const [, onConnected] = h.connect.mock.calls[0] as [Host, (() => void) | undefined];
    onConnected?.();

    await vi.waitFor(() => expect(h.notify).toHaveBeenCalledWith(
      "Could not save the ssh:// link confirmation setting", "error", 6000,
    ));
    expect(h.reloadSettings).not.toHaveBeenCalled();
  });

  it("aborts after the dialog if the handler was switched off while it was open", async () => {
    vi.spyOn(log, "info").mockImplementation(() => {});
    const response = [onConfig(), onConfig(), onConfig({ ssh_link_handler: false })];
    const h = setup({
      pending: pendingOnce(["ssh://10.0.0.1"]),
      readConfig: async () => response.shift() ?? onConfig({ ssh_link_handler: false }),
    });

    await h.bridge.whenIdle();
    expect(h.prompt).toHaveBeenCalledTimes(1);
    expect(h.connect).not.toHaveBeenCalled();
    expect(h.notify).toHaveBeenCalledWith(
      "ssh:// link handling is off — the link was not opened", "info", 6000,
    );
  });

  it("connects without a dialog when confirmation is off, re-checking settings before dispatch", async () => {
    vi.spyOn(log, "info").mockImplementation(() => {});
    let config = onConfig({ confirm_ssh_link: false });
    const h = setup({
      pending: pendingOnce(["ssh://10.0.0.1"]),
      readConfig: async () => config,
    });

    await h.bridge.whenIdle();
    expect(h.prompt).not.toHaveBeenCalled();
    expect(h.connect).toHaveBeenCalledTimes(1);
    const [resolved, onConnected, beforeDispatch] = h.connect.mock.calls[0] as [
      Host, (() => void) | undefined, () => Promise<boolean>,
    ];
    expect(resolved.username).toBe("admin");
    expect(onConnected).toBeUndefined();

    await expect(beforeDispatch()).resolves.toBe(true);
    config = onConfig({ confirm_ssh_link: true });
    await expect(beforeDispatch()).resolves.toBe(false);
    expect(h.notify).toHaveBeenCalledWith(
      "ssh:// link confirmation is on — open the link again to confirm", "info", 6000,
    );
  });

  it("connects to an unsaved link using the username from the URL", async () => {
    const h = setup({
      pending: pendingOnce(["ssh://deploy@bare.example:2222"]),
      readConfig: async () => onConfig({ confirm_ssh_link: false }),
      loadHosts: async () => [],
    });

    await h.bridge.whenIdle();
    const [resolved] = h.connect.mock.calls[0] as [Host];
    expect(resolved.hostname).toBe("bare.example");
    expect(resolved.port).toBe(2222);
    expect(resolved.username).toBe("deploy");
    expect(resolved.link_target).toEqual({ hostname: "bare.example", port: 2222, username: "deploy" });
  });

  it("rejects an unsaved link with no username when confirmation is off", async () => {
    const h = setup({
      pending: pendingOnce(["ssh://10.0.0.1"]),
      readConfig: async () => onConfig({ confirm_ssh_link: false }),
      loadHosts: async () => [],
    });

    await h.bridge.whenIdle();
    expect(h.connect).not.toHaveBeenCalled();
    expect(h.notify).toHaveBeenCalledWith(
      "Could not open ssh://10.0.0.1:22: no username was given and no saved connection has one",
      "error",
      8000,
    );
  });

  it("rejects a saved host whose username is not valid for a link", async () => {
    const h = setup({
      pending: pendingOnce(["ssh://10.0.0.1"]),
      readConfig: async () => onConfig({ confirm_ssh_link: false }),
      loadHosts: async () => [host({ username: "bad user" })],
    });

    await h.bridge.whenIdle();
    expect(h.connect).not.toHaveBeenCalled();
    expect(h.notify).toHaveBeenCalledWith(
      "Could not open ssh:// link: The username can use letters, digits, dot, underscore, tilde and hyphen only.",
      "error",
      8000,
    );
  });

  it("rejects a malformed link before loading hosts or prompting", async () => {
    vi.spyOn(log, "warn").mockImplementation(() => {});
    const h = setup({ pending: pendingOnce(["ssh://user:secret@10.0.0.1"]) });

    await h.bridge.whenIdle();
    expect(h.loadHosts).not.toHaveBeenCalled();
    expect(h.prompt).not.toHaveBeenCalled();
    expect(h.connect).not.toHaveBeenCalled();
    expect(h.notify).toHaveBeenCalledWith(
      "Could not open ssh:// link: Credentials are not allowed in an ssh:// link.",
      "error",
      8000,
    );
  });

  it("reports a config read failure and leaves the link unopened", async () => {
    vi.spyOn(log, "warn").mockImplementation(() => {});
    const h = setup({
      pending: pendingOnce(["ssh://10.0.0.1"]),
      readConfig: async () => { throw new Error("ipc failed"); },
    });

    await h.bridge.whenIdle();
    expect(h.prompt).not.toHaveBeenCalled();
    expect(h.connect).not.toHaveBeenCalled();
    expect(h.notify).toHaveBeenCalledWith(
      "Could not check ssh:// link settings", "error", 6000,
    );
  });

  it("still drains startup links when listener registration fails", async () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    const h = setup({
      pending: vi.fn()
        .mockResolvedValueOnce(["ssh://10.0.0.1"])
        .mockResolvedValueOnce([]),
      subscribe: async () => { throw new Error("event bridge unavailable"); },
    });

    await h.bridge.whenIdle();
    expect(h.prompt).toHaveBeenCalledTimes(1);
    expect(h.connect).toHaveBeenCalledTimes(1);
    const message = String(warn.mock.calls[0]?.[1] ?? "");
    expect(message).toContain("Could not listen for ssh:// links:");
  });

  it("serialises overlapping link events through one queue", async () => {
    const resolvers: Array<(result: SshLinkDialogResult) => void> = [];
    const prompt = vi.fn((_opts: SshLinkDialogOptions) =>
      new Promise<SshLinkDialogResult>((resolve) => {
        resolvers.push((result) => resolve(result));
      }));

    const batches = [
      ["ssh://first@10.0.0.1"], [],
      ["ssh://second@10.0.0.1"], [],
    ];
    const h = setup({
      prompt,
      pending: async () => batches.shift() ?? [],
    });

    await h.bridge.start();
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(1));
    h.fireLink();
    await Promise.resolve();
    expect(prompt).toHaveBeenCalledTimes(1);

    resolvers[0]?.({ action: "connect", username: "first", dontAskAgain: false });
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(2));
    resolvers[1]?.({ action: "connect", username: "second", dontAskAgain: false });
    await h.bridge.whenIdle();

    expect(prompt.mock.calls[0]?.[0].link.username).toBe("first");
    expect(prompt.mock.calls[1]?.[0].link.username).toBe("second");
    expect(h.connect).toHaveBeenCalledTimes(2);
  });
});
