import { afterEach, describe, expect, it, vi } from "vitest";
import { TerminalView } from "./terminal-view";
import type { SuggestionController } from "../lib/suggestion-controller";
import type { AutoReconnector } from "../lib/auto-reconnect";
import type { SessionEvent } from "../lib/session-channel";
import type { Host } from "../lib/tauri-api";
import { createHarness } from "../../tests/harness";
import { __resetSidePanel, closeSidePanel, getSidePanelState, openSidePanel, setSidePanelMode } from "../lib/side-panel";
import { renderSidePanel } from "../lib/side-panel-render";
import {
  __resetTerminalEventsLoader,
  applyTerminalEvents,
  defaultTerminalEvents,
  getTerminalEvents,
} from "../lib/terminal-event-rules";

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

describe("TerminalView files navigation", () => {
  afterEach(() => __resetSidePanel());

  it("loads expanded folders on demand and reuses their cached contents", async () => {
    __resetSidePanel();
    const h = createHarness();
    h.ipc.mockImpl("sftp_list", ({ path }) => {
      if (path === "/home") {
        return { path, entries: [{ name: "subdir", kind: "directory", size: null }] };
      }
      if (path === "/home/subdir") {
        return { path, entries: [{ name: "config.txt", kind: "file", size: 12 }] };
      }
      throw new Error(`Unexpected SFTP path: ${String(path)}`);
    });
    const view = new TerminalView(() => {}, () => {}, () => {}, () => {}, () => {}, () => {});
    const priv = view as unknown as { channel: { state: string; sessionId: number }; panelActive: boolean };
    priv.channel = { state: "connected", sessionId: 1 };
    priv.panelActive = true;
    openSidePanel();
    setSidePanelMode("files");
    await view.navigateFiles(1, "/home");

    await view.toggleFilesDirectory(1, "/home/subdir");
    let snapshot = getSidePanelState().snapshot;
    expect(snapshot.kind).toBe("files");
    if (snapshot.kind !== "files") throw new Error("Expected the Files panel");
    expect(snapshot.tree?.branches["/home/subdir"]).toMatchObject({
      expanded: true,
      entries: [{ name: "config.txt", kind: "file" }],
    });

    await view.toggleFilesDirectory(1, "/home/subdir");
    await view.toggleFilesDirectory(1, "/home/subdir");
    snapshot = getSidePanelState().snapshot;
    expect(snapshot.kind).toBe("files");
    if (snapshot.kind !== "files") throw new Error("Expected the Files panel");
    expect(snapshot.tree?.branches["/home/subdir"]?.expanded).toBe(true);
    expect(h.ipc.calls("sftp_list")).toHaveLength(2);
  });

  it("expands folder names without changing the destination and enters on double-click", async () => {
    const h = createHarness();
    h.ipc.mockImpl("sftp_list", ({ path }) => {
      if (path === "/home" || path === "/home/subdir/..") {
        return { path: "/home", entries: [{ name: "subdir", kind: "directory", size: null }] };
      }
      if (path === "/home/subdir") {
        return { path, entries: [{ name: "config.txt", kind: "file", size: 12 }] };
      }
      throw new Error(`Unexpected SFTP path: ${String(path)}`);
    });
    const view = new TerminalView(() => {}, () => {}, () => {}, () => {}, () => {}, () => {});
    const priv = view as unknown as { channel: { state: string; sessionId: number }; panelActive: boolean };
    priv.channel = { state: "connected", sessionId: 1 };
    priv.panelActive = true;
    openSidePanel();
    setSidePanelMode("files");
    await view.navigateFiles(1, "/home");

    const root = h.mount();
    const actions = {
      filesNavigate: (sessionId: number, path: string) => { void view.navigateFiles(sessionId, path); },
      filesToggleDirectory: (sessionId: number, path: string) => { void view.toggleFilesDirectory(sessionId, path); },
      filesUpload: vi.fn(),
      play: vi.fn(), add: vi.fn(), runExample: vi.fn(), retryNetbox: vi.fn(),
      refreshNetbox: vi.fn(), connect: vi.fn(), switchSession: vi.fn(), openLink: vi.fn(),
    };
    const clickFolder = () => {
      renderSidePanel(root, getSidePanelState().snapshot, actions);
      root.querySelector<HTMLButtonElement>('.files-entry[data-path="/home/subdir"]')!.click();
    };
    clickFolder();
    await vi.waitFor(() => expect(getSidePanelState().snapshot).toMatchObject({
      kind: "files", directory: { path: "/home" },
      tree: { branches: { "/home/subdir": { expanded: true } } },
    }));

    clickFolder();
    await vi.waitFor(() => expect(getSidePanelState().snapshot).toMatchObject({
      kind: "files", directory: { path: "/home" },
      tree: { branches: { "/home/subdir": { expanded: false } } },
    }));

    clickFolder();
    await vi.waitFor(() => expect(getSidePanelState().snapshot).toMatchObject({
      kind: "files", directory: { path: "/home" },
      tree: { branches: { "/home/subdir": { expanded: true } } },
    }));
    expect(h.ipc.calls("sftp_list")).toHaveLength(2);
    renderSidePanel(root, getSidePanelState().snapshot, actions);
    root.querySelector<HTMLButtonElement>(".files-upload")!.click();
    expect(actions.filesUpload).toHaveBeenLastCalledWith(1, "/home");

    root.querySelector<HTMLButtonElement>(".files-entry")!.focus();
    root.querySelector<HTMLButtonElement>(".files-entry")!
      .dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 }));
    await vi.waitFor(() => expect(getSidePanelState().snapshot).toMatchObject({
      kind: "files", directory: { path: "/home/subdir" },
      tree: { rootPath: "/home/subdir" },
    }));
    renderSidePanel(root, getSidePanelState().snapshot, actions);
    expect(root.querySelector(".sftp-tree")?.textContent).toContain("config.txt");
    expect(root.querySelector(".files-entry")).toBeNull();
    expect(document.activeElement).toBe(root.querySelector(".files-parent"));
    root.querySelector<HTMLButtonElement>(".files-upload")!.click();
    expect(actions.filesUpload).toHaveBeenLastCalledWith(1, "/home/subdir");

    root.querySelector<HTMLButtonElement>(".files-parent")!.click();
    await vi.waitFor(() => expect(getSidePanelState().snapshot).toMatchObject({
      kind: "files", directory: { path: "/home" }, tree: { rootPath: "/home" },
    }));
  });

  it("keeps the previous folder and navigation controls when access is denied", async () => {
    __resetSidePanel();
    const h = createHarness();
    const directory = {
      path: "/home/user",
      entries: [{ name: "private", kind: "directory", size: null }],
    };
    h.ipc.mockImpl("sftp_list", ({ path }) => {
      if (path === "/home/user") return directory;
      if (path === "/home/user/..") return { path: "/home", entries: [] };
      return Promise.reject("Permission denied");
    });
    const view = new TerminalView(() => {}, () => {}, () => {}, () => {}, () => {}, () => {});
    const priv = view as unknown as { channel: { state: string; sessionId: number }; panelActive: boolean };
    priv.channel = { state: "connected", sessionId: 1 };
    priv.panelActive = true;
    openSidePanel();
    setSidePanelMode("files");
    await view.navigateFiles(1, "/home/user");
    await view.navigateFiles(1, "/home/user/private");

    const snapshot = getSidePanelState().snapshot;
    expect(snapshot.kind).toBe("files");
    const root = h.mount();
    renderSidePanel(root, snapshot, {
      filesNavigate: (sessionId, path) => { void view.navigateFiles(sessionId, path); },
      play: vi.fn(), add: vi.fn(), runExample: vi.fn(), retryNetbox: vi.fn(),
      refreshNetbox: vi.fn(), connect: vi.fn(), switchSession: vi.fn(), openLink: vi.fn(),
    });
    expect(root.textContent).toContain("/home/user");
    expect(root.querySelector('[role="alert"]')?.textContent).toContain("Permission denied");
    expect(root.querySelector(".sftp-navigation-status")).toBeNull();
    expect(root.querySelector(".sftp-entry.is-loading")).toBeNull();
    expect(root.querySelector<HTMLButtonElement>(".files-parent")?.disabled).toBe(false);
    expect(root.querySelector<HTMLButtonElement>(".files-entry")?.disabled).toBe(false);
    root.querySelector<HTMLButtonElement>(".files-parent")!.click();
    await flush();
    expect(getSidePanelState().snapshot).toMatchObject({
      kind: "files", sessionId: 1, directory: { path: "/home", entries: [] },
    });
  });

  it.each(["success", "denied"])("handles an expansion overlapping navigation: %s", async (outcome) => {
    const h = createHarness();
    const directory = { path: "/home/subdir", entries: [{ name: "config.txt", kind: "file", size: 12 }] };
    let finishExpansion!: (value: typeof directory) => void;
    let finishNavigation!: (value: typeof directory) => void;
    let failNavigation!: (reason: string) => void;
    let requests = 0;
    h.ipc.mockImpl("sftp_list", ({ path }) => {
      if (path === "/home") {
        return { path, entries: [{ name: "subdir", kind: "directory", size: null }] };
      }
      if (requests++ === 0) return new Promise((resolve) => { finishExpansion = resolve; });
      return new Promise((resolve, reject) => {
        finishNavigation = resolve;
        failNavigation = reject;
      });
    });
    const view = new TerminalView(() => {}, () => {}, () => {}, () => {}, () => {}, () => {});
    const priv = view as unknown as { channel: { state: string; sessionId: number }; panelActive: boolean };
    priv.channel = { state: "connected", sessionId: 1 };
    priv.panelActive = true;
    openSidePanel();
    setSidePanelMode("files");
    await view.navigateFiles(1, "/home");
    const expansion = view.toggleFilesDirectory(1, "/home/subdir");
    const navigation = view.navigateFiles(1, "/home/subdir");

    if (outcome === "success") {
      finishNavigation(directory);
      await navigation;
      const entered = getSidePanelState().snapshot;
      finishExpansion({ ...directory, entries: [] });
      await expansion;
      expect(getSidePanelState().snapshot).toBe(entered);
      expect(entered).toMatchObject({
        kind: "files", directory,
        tree: { rootPath: "/home/subdir", branches: { "/home/subdir": { entries: directory.entries } } },
      });
    } else {
      finishExpansion(directory);
      await expansion;
      failNavigation("Permission denied");
      await navigation;
      expect(getSidePanelState().snapshot).toMatchObject({
        kind: "files", directory: { path: "/home" },
        error: "Could not browse files: Permission denied",
        tree: { rootPath: "/home", branches: {
          "/home/subdir": { loading: false, expanded: true, entries: directory.entries },
        } },
      });
    }
  });

  it("shows which folder is loading while a slow listing keeps the current folder visible", async () => {
    const h = createHarness();
    let finish!: (directory: { path: string; entries: [] }) => void;
    h.ipc.mockImpl("sftp_list", ({ path }) => path === "/home"
      ? { path, entries: [{ name: "subdir", kind: "directory", size: null }] }
      : new Promise((resolve) => { finish = resolve; }));
    const view = new TerminalView(() => {}, () => {}, () => {}, () => {}, () => {}, () => {});
    const priv = view as unknown as { channel: { state: string; sessionId: number }; panelActive: boolean };
    priv.channel = { state: "connected", sessionId: 1 };
    priv.panelActive = true;
    openSidePanel();
    setSidePanelMode("files");
    await view.navigateFiles(1, "/home");

    const pending = view.navigateFiles(1, "/home/subdir");
    const root = h.mount();
    const actions = {
      play: vi.fn(), add: vi.fn(), runExample: vi.fn(), retryNetbox: vi.fn(),
      refreshNetbox: vi.fn(), connect: vi.fn(), switchSession: vi.fn(), openLink: vi.fn(),
    };
    renderSidePanel(root, getSidePanelState().snapshot, actions);
    expect(root.querySelector(".sftp-location-path")?.textContent).toBe("/home");
    expect(root.querySelector('.files-entry[data-path="/home/subdir"]')?.getAttribute("aria-busy")).toBe("true");
    expect(root.querySelector(".sftp-entry.is-loading .tii-spinner")).not.toBeNull();
    expect(root.querySelector(".sftp-navigation-status")).toBeNull();

    finish({ path: "/home/subdir", entries: [] });
    await pending;
    renderSidePanel(root, getSidePanelState().snapshot, actions);
    expect(root.querySelector(".sftp-location-path")?.textContent).toBe("/home/subdir");
    expect(root.querySelector(".sftp-entry.is-loading")).toBeNull();
    expect(root.querySelector(".sftp-navigation-status")).toBeNull();
  });

  it("does not show an old host's failed navigation over the new host", async () => {
    __resetSidePanel();
    const h = createHarness();
    let rejectOld!: (reason: string) => void;
    h.ipc.mockImpl("sftp_list", ({ sessionId }) => sessionId === 1
      ? new Promise((_, reject) => { rejectOld = reject; })
      : { path: "/new-host", entries: [] });
    const view = new TerminalView(() => {}, () => {}, () => {}, () => {}, () => {}, () => {});
    const priv = view as unknown as { channel: { state: string; sessionId: number }; panelActive: boolean };
    priv.channel = { state: "connected", sessionId: 1 };
    priv.panelActive = true;
    openSidePanel();
    setSidePanelMode("files");
    const oldRequest = view.navigateFiles(1, "/private");
    priv.channel.sessionId = 2;
    await view.navigateFiles(2, null);
    rejectOld("Permission denied");
    await oldRequest;

    expect(getSidePanelState().snapshot).toMatchObject({
      kind: "files", sessionId: 2, directory: { path: "/new-host", entries: [] },
    });
  });

  it("ignores an old session's navigation without replacing the current panel", async () => {
      const h = createHarness();
      h.ipc.mock("sftp_list", { path: "/current", entries: [] });
      const view = new TerminalView(() => {}, () => {}, () => {}, () => {}, () => {}, () => {});
      const priv = view as unknown as { channel: { state: string; sessionId: number }; panelActive: boolean };
      priv.channel = { state: "connected", sessionId: 2 };
      priv.panelActive = true;
      openSidePanel();
      setSidePanelMode("files");
      await view.navigateFiles(2, "/current");
      const snapshot = getSidePanelState().snapshot;
      await view.navigateFiles(1, "/old");
      expect(getSidePanelState().snapshot).toBe(snapshot);
      expect(h.ipc.calls("sftp_list")).toHaveLength(1);
  });

  it("settles expanded-folder cache while closed even if reopening fails", async () => {
      const h = createHarness();
      let finish!: (value: { path: string; entries: [] }) => void;
      let rootLoads = 0;
      h.ipc.mockImpl("sftp_list", ({ path }) => {
        if (path === "/home/subdir") return new Promise((resolve) => { finish = resolve; });
        if (rootLoads++ === 0) return { path: "/home", entries: [{ name: "subdir", kind: "directory", size: null }] };
        throw new Error("Offline");
      });
      const view = new TerminalView(() => {}, () => {}, () => {}, () => {}, () => {}, () => {});
      const priv = view as unknown as { channel: { state: string; sessionId: number }; panelActive: boolean };
      priv.channel = { state: "connected", sessionId: 1 };
      priv.panelActive = true;
      openSidePanel();
      setSidePanelMode("files");
      await view.navigateFiles(1, "/home");
      const expansion = view.toggleFilesDirectory(1, "/home/subdir");
      closeSidePanel();
      finish({ path: "/home/subdir", entries: [] });
      await expansion;
      openSidePanel();
      await view.refreshFilesPanel();
      expect(getSidePanelState().snapshot).toMatchObject({
        kind: "files", tree: { branches: { "/home/subdir": { loading: false, entries: [] } } },
      });
  });

  it.each(["before", "after"])("reloads Files after registration when the connected event arrives %s IPC completion", async (eventOrder) => {
      const h = createHarness();
      let finishConnect!: () => void;
      h.ipc.mock("get_app_config", h.fixtures.appConfig());
      h.ipc.mock("touch_host", undefined);
      h.ipc.mock("query_kb", []);
      h.ipc.mock("validate_kb", []);
      h.ipc.mock("load_platform_index", {
        name: "Linux", prompt_patterns: [], default_mode: "shell",
      });
      h.ipc.mockImpl("ssh_connect", ({ sessionId }) => {
        if (eventOrder === "before") h.emit("ssh-connected", { session_id: sessionId, reason: "ok" });
        return new Promise<void>((resolve) => { finishConnect = resolve; });
      });
      h.ipc.mock("sftp_list", { path: "/home", entries: [] });
      const view = new TerminalView(() => {}, () => {}, () => {}, () => {}, () => {}, () => {});
      const priv = view as unknown as { panelActive: boolean };
      priv.panelActive = true;
      openSidePanel();
      setSidePanelMode("files");
      const connection = view.connect(h.fixtures.host(), 1);
      await vi.waitFor(() => expect(h.ipc.calls("ssh_connect")).toHaveLength(1));
      expect(h.ipc.calls("sftp_list")).toHaveLength(0);
      finishConnect();
      await connection;
      if (eventOrder === "after") {
        expect(h.ipc.calls("sftp_list")).toHaveLength(0);
        h.emit("ssh-connected", { session_id: 1, reason: "ok" });
      }
      await vi.waitFor(() => expect(getSidePanelState().snapshot).toMatchObject({
        kind: "files", sessionId: 1, directory: { path: "/home" },
      }));
  });
});

describe("TerminalView file transfers", () => {
  afterEach(() => {
    __resetSidePanel();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("reports progress, cancels the active transfer, and clears it when finished", async () => {
    __resetSidePanel();
    vi.stubGlobal("crypto", { randomUUID: () => "transfer-id" });
    const h = createHarness();
    h.ipc.mock("sftp_list", { path: "/home", entries: [] });
    h.ipc.mock("sftp_destination_exists", false);
    h.ipc.mock("sftp_cancel", undefined);
    let finish!: () => void;
    h.ipc.mockImpl("sftp_transfer", () => new Promise<void>((resolve) => { finish = resolve; }));
    const view = new TerminalView(() => {}, () => {}, () => {}, () => {}, () => {}, () => {});
    const priv = view as unknown as {
      channel: { state: string; sessionId: number };
      panelActive: boolean;
      startFileTransfer(session: number, direction: "upload", local: string, remote: string, name: string): Promise<void>;
    };
    priv.channel = { state: "connected", sessionId: 1 };
    priv.panelActive = true;
    openSidePanel();
    setSidePanelMode("files");
    await view.navigateFiles(1, "/home");
    const transfer = priv.startFileTransfer(1, "upload", "C:\\file", "/home/file", "file");
    await vi.waitFor(() => expect(h.ipc.calls("sftp_transfer")).toHaveLength(1));
    const request = h.ipc.calls("sftp_transfer")[0].args.request as { transferId: string };
    h.emit("sftp-progress", { transfer_id: request.transferId, session_id: 1, transferred: 50, total: 100 });
    const snapshot = getSidePanelState().snapshot;
    expect(snapshot.kind === "files" && snapshot.transfer).toMatchObject({ transferred: 50, total: 100, cancellable: true });
    await view.cancelFileTransfer(1, request.transferId);
    expect(h.ipc.calls("sftp_cancel")[0].args).toEqual({ transferId: request.transferId, waitForRegistration: false });
    finish();
    await transfer;
    const done = getSidePanelState().snapshot;
    expect(done.kind === "files" && done.transfer).toBeUndefined();
  });

  it("remembers a conflict choice for subsequent transfers", async () => {
    __resetSidePanel();
    vi.stubGlobal("crypto", { randomUUID: () => "transfer-id" });
    const h = createHarness();
    h.ipc.mock("sftp_list", { path: "/home", entries: [] });
    h.ipc.mock("sftp_destination_exists", true);
    h.ipc.mock("sftp_transfer", undefined);
    const view = new TerminalView(() => {}, () => {}, () => {}, () => {}, () => {}, () => {});
    const priv = view as unknown as {
      channel: { state: string; sessionId: number };
      panelActive: boolean;
      startFileTransfer(session: number, direction: "upload", local: string, remote: string, name: string): Promise<void>;
    };
    priv.channel = { state: "connected", sessionId: 1 };
    priv.panelActive = true;
    openSidePanel();
    setSidePanelMode("files");
    await view.navigateFiles(1, "/home");
    const first = priv.startFileTransfer(1, "upload", "C:\\file", "/home/file", "file");
    await vi.waitFor(() => expect(document.querySelector(".file-conflict-replace")).not.toBeNull());
    document.querySelector<HTMLInputElement>(".file-conflict-remember")!.checked = true;
    document.querySelector<HTMLButtonElement>(".file-conflict-replace")!.click();
    await first;
    await priv.startFileTransfer(1, "upload", "C:\\file", "/home/file", "file");
    expect(h.ipc.calls("sftp_transfer")).toHaveLength(2);
    expect(document.querySelector(".file-conflict-replace")).toBeNull();
    expect(h.ipc.calls("sftp_transfer")[1].args.request).toMatchObject({ overwrite: true });
  });

  it("does not start an upload if the active session changes while the picker is open", async () => {
    __resetSidePanel();
    const h = createHarness();
    h.ipc.mock("sftp_list", { path: "/home", entries: [] });
    let choose!: (path: string) => void;
    h.ipc.mockImpl("plugin:dialog|open", () => new Promise<string>((resolve) => { choose = resolve; }));
    const view = new TerminalView(() => {}, () => {}, () => {}, () => {}, () => {}, () => {});
    const priv = view as unknown as { channel: { state: string; sessionId: number }; panelActive: boolean };
    priv.channel = { state: "connected", sessionId: 1 };
    priv.panelActive = true;
    openSidePanel();
    setSidePanelMode("files");
    await view.navigateFiles(1, "/home");
    const upload = view.uploadFile(1, "/home");
    await vi.waitFor(() => expect(h.ipc.calls("plugin:dialog|open")).toHaveLength(1));
    priv.channel.sessionId = 2;
    choose("C:\\file");
    await upload;
    expect(h.ipc.calls("sftp_destination_exists")).toHaveLength(0);
    expect(h.ipc.calls("sftp_transfer")).toHaveLength(0);
  });

  it("rejects unsafe download names before opening a file picker", async () => {
    __resetSidePanel();
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Windows");
    const h = createHarness();
    h.ipc.mock("sftp_list", { path: "/home", entries: [{ name: "C:unsafe", kind: "file", size: 1 }] });
    h.ipc.mock("plugin:dialog|open", null);
    const view = new TerminalView(() => {}, () => {}, () => {}, () => {}, () => {}, () => {});
    const priv = view as unknown as { channel: { state: string; sessionId: number }; panelActive: boolean };
    priv.channel = { state: "connected", sessionId: 1 };
    priv.panelActive = true;
    openSidePanel();
    setSidePanelMode("files");
    await view.navigateFiles(1, "/home");
    await view.downloadFile(1, "/home/C:unsafe", "C:unsafe");
    expect(h.ipc.calls("plugin:dialog|open")).toHaveLength(0);
    expect(h.ipc.calls("sftp_transfer")).toHaveLength(0);
  });

  it("asks before merging each existing folder, skips links, and continues after switching tabs", async () => {
    __resetSidePanel();
    vi.stubGlobal("crypto", { randomUUID: () => "folder-id" });
    const h = createHarness();
    h.ipc.mock("sftp_list", { path: "/remote", entries: [] });
    h.ipc.mock("sftp_folder_destination", "directory");
    h.ipc.mock("sftp_destination_exists", false);
    h.ipc.mock("sftp_transfer", undefined);
    h.ipc.mockImpl("plugin:path|join", ({ paths }) => (paths as string[]).join("/"));
    h.ipc.mockImpl("sftp_local_list", ({ path }) => path === "/local/root" ? [
      { name: "file", kind: "file", size: 2 },
      { name: "child", kind: "directory", size: null },
      { name: "link", kind: "symlink", size: null },
    ] : []);
    const view = new TerminalView(() => {}, () => {}, () => {}, () => {}, () => {}, () => {});
    const priv = view as unknown as {
      channel: { state: string; sessionId: number };
      panelActive: boolean;
      startFolderTransfer(session: number, direction: "upload", local: string, remote: string, name: string): Promise<void>;
    };
    priv.channel = { state: "connected", sessionId: 1 };
    priv.panelActive = true;
    openSidePanel();
    setSidePanelMode("files");
    await view.navigateFiles(1, "/remote");
    const transfer = priv.startFolderTransfer(1, "upload", "/local/root", "/remote/root", "root");
    await vi.waitFor(() => expect(document.querySelector(".file-conflict-replace")?.textContent).toBe("Merge"));
    document.querySelector<HTMLButtonElement>(".file-conflict-replace")!.click();
    priv.panelActive = false;
    await vi.waitFor(() => expect(document.querySelector(".file-conflict-skip")).not.toBeNull());
    document.querySelector<HTMLButtonElement>(".file-conflict-skip")!.click();
    await transfer;
    expect(h.ipc.calls("sftp_transfer")).toHaveLength(1);
    expect(h.ipc.calls("sftp_transfer")[0].args.request).toMatchObject({ localPath: "/local/root/file", remotePath: "/remote/root/file" });
    expect(document.getElementById("toast-container")?.textContent).toContain("/local/root/link");
    expect(h.ipc.calls("sftp_local_list")).toHaveLength(1);
  });

  it("cancels the current folder file and does not start the next one", async () => {
    __resetSidePanel();
    vi.stubGlobal("crypto", { randomUUID: () => "folder-id" });
    const h = createHarness();
    h.ipc.mock("sftp_list", { path: "/remote", entries: [] });
    h.ipc.mock("sftp_folder_destination", "missing");
    h.ipc.mock("sftp_destination_exists", false);
    h.ipc.mock("sftp_cancel", undefined);
    h.ipc.mock("sftp_local_list", [
      { name: "first", kind: "file", size: 1 },
      { name: "second", kind: "file", size: 1 },
    ]);
    h.ipc.mockImpl("plugin:path|join", ({ paths }) => (paths as string[]).join("/"));
    let finishCurrent!: () => void;
    let transferCount = 0;
    h.ipc.mockImpl("sftp_transfer", () => {
      transferCount++;
      if (transferCount > 1) return Promise.resolve();
      return new Promise<void>((resolve) => { finishCurrent = resolve; });
    });
    const view = new TerminalView(() => {}, () => {}, () => {}, () => {}, () => {}, () => {});
    const priv = view as unknown as {
      channel: { state: string; sessionId: number };
      panelActive: boolean;
      startFolderTransfer(session: number, direction: "upload", local: string, remote: string, name: string): Promise<void>;
    };
    priv.channel = { state: "connected", sessionId: 1 };
    priv.panelActive = true;
    openSidePanel();
    setSidePanelMode("files");
    await view.navigateFiles(1, "/remote");
    const transfer = priv.startFolderTransfer(1, "upload", "/local/root", "/remote/root", "root");
    await vi.waitFor(() => expect(h.ipc.calls("sftp_transfer")).toHaveLength(1));
    const root = h.mount();
    renderSidePanel(root, getSidePanelState().snapshot, {
      filesCancel: (sessionId, transferId) => { void view.cancelFileTransfer(sessionId, transferId); },
    } as Parameters<typeof renderSidePanel>[2]);
    root.querySelector<HTMLButtonElement>(".files-cancel")!.click();
    await vi.waitFor(() => expect(h.ipc.calls("sftp_cancel")).toHaveLength(1));
    expect(h.ipc.calls("sftp_cancel")[0].args).toMatchObject({ waitForRegistration: true });
    finishCurrent();
    await transfer;
    expect(h.ipc.calls("sftp_cancel")).toHaveLength(1);
    expect(h.ipc.calls("sftp_transfer")).toHaveLength(1);
  });

  it.each(["/", "/home/subdir"])("downloads listed rows in their parent branch %s", async (parent) => {
    vi.stubGlobal("crypto", { randomUUID: () => "transfer-id" });
    const h = createHarness();
    h.ipc.mockImpl("sftp_list", ({ path }) => parent === "/" || path === "/home/subdir"
      ? { path: parent, entries: [{ name: "config.txt", kind: "file", size: 12 }] }
      : { path: "/home", entries: [{ name: "subdir", kind: "directory", size: null }] });
    h.ipc.mock("plugin:dialog|open", "/local");
    h.ipc.mockImpl("plugin:path|join", ({ paths }) => (paths as string[]).join("/"));
    h.ipc.mock("plugin:path|basename", "config.txt");
    h.ipc.mock("sftp_destination_exists", false);
    h.ipc.mock("sftp_transfer", undefined);
    const view = new TerminalView(() => {}, () => {}, () => {}, () => {}, () => {}, () => {});
    const priv = view as unknown as { channel: { state: string; sessionId: number }; panelActive: boolean };
    priv.channel = { state: "connected", sessionId: 1 };
    priv.panelActive = true;
    openSidePanel();
    setSidePanelMode("files");
    await view.navigateFiles(1, parent === "/" ? "/" : "/home");
    if (parent !== "/") await view.toggleFilesDirectory(1, parent);
    const path = parent === "/" ? "/config.txt" : `${parent}/config.txt`;
    await view.downloadFile(1, path, "config.txt");
    expect(h.ipc.calls("sftp_transfer")[0]?.args.request).toMatchObject({ remotePath: path });
    await view.downloadFile(1, `${parent}/unlisted.txt`, "unlisted.txt");
    expect(h.ipc.calls("plugin:dialog|open")).toHaveLength(1);
  });

  it("uploads directly into the remote root without a double slash", async () => {
    vi.stubGlobal("crypto", { randomUUID: () => "transfer-id" });
    const h = createHarness();
    h.ipc.mock("sftp_list", { path: "/", entries: [] });
    h.ipc.mock("plugin:dialog|open", "/local/config.txt");
    h.ipc.mock("plugin:path|basename", "config.txt");
    h.ipc.mock("sftp_destination_exists", false);
    h.ipc.mock("sftp_transfer", undefined);
    const view = new TerminalView(() => {}, () => {}, () => {}, () => {}, () => {}, () => {});
    const priv = view as unknown as { channel: { state: string; sessionId: number }; panelActive: boolean };
    priv.channel = { state: "connected", sessionId: 1 };
    priv.panelActive = true;
    openSidePanel();
    setSidePanelMode("files");
    await view.navigateFiles(1, "/");
    await view.uploadFile(1, "/");
    expect(h.ipc.calls("sftp_transfer")[0]?.args.request).toMatchObject({ remotePath: "/config.txt" });
  });

  it("does not create a folder when its remote source cannot be listed", async () => {
    vi.stubGlobal("crypto", { randomUUID: () => "folder-id" });
    const h = createHarness();
    h.ipc.mock("sftp_list", { path: "/remote", entries: [] });
    h.ipc.mock("sftp_folder_destination", "missing");
    h.ipc.mockImpl("sftp_list_folder", () => { throw new Error("Permission denied"); });
    const view = new TerminalView(() => {}, () => {}, () => {}, () => {}, () => {}, () => {});
    const priv = view as unknown as {
      channel: { state: string; sessionId: number }; panelActive: boolean;
      startFolderTransfer(session: number, direction: "download", local: string, remote: string, name: string): Promise<void>;
    };
    priv.channel = { state: "connected", sessionId: 1 };
    priv.panelActive = true;
    openSidePanel();
    setSidePanelMode("files");
    await view.navigateFiles(1, "/remote");
    await expect(priv.startFolderTransfer(1, "download", "/local/root", "/remote/root", "root"))
      .rejects.toThrow("Permission denied");
    expect(h.ipc.calls("sftp_folder_destination").some((call) => call.args.create)).toBe(false);
  });

  it("cancels a folder operation waiting on its conflict prompt", async () => {
    vi.stubGlobal("crypto", { randomUUID: () => "folder-id" });
    const h = createHarness();
    h.ipc.mock("sftp_list", { path: "/remote", entries: [] });
    h.ipc.mock("sftp_folder_destination", "directory");
    const view = new TerminalView(() => {}, () => {}, () => {}, () => {}, () => {}, () => {});
    const priv = view as unknown as {
      channel: { state: string; sessionId: number }; panelActive: boolean;
      startFolderTransfer(session: number, direction: "upload", local: string, remote: string, name: string): Promise<void>;
    };
    priv.channel = { state: "connected", sessionId: 1 };
    priv.panelActive = true;
    openSidePanel();
    setSidePanelMode("files");
    await view.navigateFiles(1, "/remote");
    const transfer = priv.startFolderTransfer(1, "upload", "/local/root", "/remote/root", "root");
    await vi.waitFor(() => expect(document.querySelector(".file-conflict-cancel")).not.toBeNull());
    await view.cancelFileTransfer(1, "folder-id");
    await vi.waitFor(() => expect(document.querySelector(".file-conflict-cancel")).toBeNull());
    await transfer;
    expect(h.ipc.calls("sftp_transfer")).toHaveLength(0);
    expect(getSidePanelState().snapshot).toMatchObject({ kind: "files", transfer: undefined });
  });

  it("does not let an upload completion supersede explicit navigation", async () => {
    vi.stubGlobal("crypto", { randomUUID: () => "transfer-id" });
    const h = createHarness();
    let finishNavigation!: (value: { path: string; entries: [] }) => void;
    let finishUpload!: () => void;
    h.ipc.mockImpl("sftp_list", ({ path }) => path === "/home/subdir"
      ? new Promise((resolve) => { finishNavigation = resolve; })
      : { path: "/home", entries: [] });
    h.ipc.mock("sftp_destination_exists", false);
    h.ipc.mockImpl("sftp_transfer", () => new Promise<void>((resolve) => { finishUpload = resolve; }));
    const view = new TerminalView(() => {}, () => {}, () => {}, () => {}, () => {}, () => {});
    const priv = view as unknown as {
      channel: { state: string; sessionId: number }; panelActive: boolean;
      startFileTransfer(session: number, direction: "upload", local: string, remote: string, name: string): Promise<void>;
    };
    priv.channel = { state: "connected", sessionId: 1 };
    priv.panelActive = true;
    openSidePanel();
    setSidePanelMode("files");
    await view.navigateFiles(1, "/home");
    const upload = priv.startFileTransfer(1, "upload", "/local/file", "/home/file", "file");
    await vi.waitFor(() => expect(h.ipc.calls("sftp_transfer")).toHaveLength(1));
    const navigation = view.navigateFiles(1, "/home/subdir");
    finishUpload();
    await upload;
    expect(h.ipc.calls("sftp_list")).toHaveLength(2);
    finishNavigation({ path: "/home/subdir", entries: [] });
    await navigation;
    expect(getSidePanelState().snapshot).toMatchObject({ kind: "files", directory: { path: "/home/subdir" } });
  });

  it("retains every completed upload while navigation is pending", async () => {
    vi.stubGlobal("crypto", { randomUUID: () => "transfer-id" });
    const h = createHarness();
    let finishNavigation!: (value: { path: string; entries: [] }) => void;
    let finishFolder!: (value: []) => void;
    let childLoads = 0;
    h.ipc.mockImpl("sftp_list", ({ path }) => {
      if (path !== "/home/a/sub") return { path: "/home", entries: [] };
      if (childLoads++ === 0) return new Promise((resolve) => { finishNavigation = resolve; });
      return { path, entries: [{ name: "uploaded", kind: "file", size: 1 }] };
    });
    h.ipc.mockImpl("sftp_local_list", () => new Promise((resolve) => { finishFolder = resolve; }));
    h.ipc.mock("sftp_folder_destination", "missing");
    h.ipc.mock("sftp_destination_exists", false);
    h.ipc.mock("sftp_transfer", undefined);
    const view = new TerminalView(() => {}, () => {}, () => {}, () => {}, () => {}, () => {});
    const priv = view as unknown as {
      channel: { state: string; sessionId: number }; panelActive: boolean;
      startFolderTransfer(session: number, direction: "upload", local: string, remote: string, name: string): Promise<void>;
      startFileTransfer(session: number, direction: "upload", local: string, remote: string, name: string): Promise<void>;
    };
    priv.channel = { state: "connected", sessionId: 1 };
    priv.panelActive = true;
    openSidePanel();
    setSidePanelMode("files");
    await view.navigateFiles(1, "/home");
    const folder = priv.startFolderTransfer(1, "upload", "/local/a", "/home/a", "a");
    await vi.waitFor(() => expect(h.ipc.calls("sftp_local_list")).toHaveLength(1));
    const navigation = view.navigateFiles(1, "/home/a/sub");
    finishFolder([]);
    await folder;
    await priv.startFileTransfer(1, "upload", "/local/b", "/home/b", "b");
    expect(h.ipc.calls("sftp_list")).toHaveLength(2);
    finishNavigation({ path: "/home/a/sub", entries: [] });
    await navigation;
    await vi.waitFor(() => expect(getSidePanelState().snapshot).toMatchObject({
      kind: "files", directory: { path: "/home/a/sub", entries: [{ name: "uploaded" }] },
    }));
    expect(h.ipc.calls("sftp_list")).toHaveLength(3);
  });

  it("downloads nested folders and leaves symbolic links behind", async () => {
    __resetSidePanel();
    vi.stubGlobal("crypto", { randomUUID: () => "folder-id" });
    const h = createHarness();
    h.ipc.mock("sftp_list", { path: "/remote", entries: [] });
    h.ipc.mock("sftp_folder_destination", "missing");
    h.ipc.mock("sftp_destination_exists", false);
    h.ipc.mock("sftp_transfer", undefined);
    h.ipc.mockImpl("plugin:path|join", ({ paths }) => (paths as string[]).join("/"));
    h.ipc.mockImpl("sftp_list_folder", ({ path }) => ({
      path,
      entries: path === "/remote/root"
        ? [{ name: "child", kind: "directory", size: null }, { name: "link", kind: "symlink", size: null }]
        : [{ name: "file", kind: "file", size: 2 }],
    }));
    const view = new TerminalView(() => {}, () => {}, () => {}, () => {}, () => {}, () => {});
    const priv = view as unknown as {
      channel: { state: string; sessionId: number };
      panelActive: boolean;
      startFolderTransfer(session: number, direction: "download", local: string, remote: string, name: string): Promise<void>;
    };
    priv.channel = { state: "connected", sessionId: 1 };
    priv.panelActive = true;
    openSidePanel();
    setSidePanelMode("files");
    await view.navigateFiles(1, "/remote");
    await priv.startFolderTransfer(1, "download", "/local/root", "/remote/root", "root");
    expect(h.ipc.calls("sftp_folder_destination").filter((call) => call.args.create)).toHaveLength(2);
    expect(h.ipc.calls("sftp_transfer")[0].args.request).toMatchObject({
      direction: "download", localPath: "/local/root/child/file", remotePath: "/remote/root/child/file",
    });
    expect(document.getElementById("toast-container")?.textContent).toContain("/remote/root/link");
  });
});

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

/**
 * PR #359 review: a link that focused an existing session still connecting
 * must not persist "Don't ask me again" until that session connects. A failed
 * attempt leaves the choice unconfirmed; an already-connected session reports
 * success at once.
 */
describe("TerminalView connected-once callbacks", () => {
  function makeConnectingView() {
    const view = new TerminalView(() => {}, () => {}, () => {}, () => {}, () => {}, () => {});
    const priv = view as unknown as {
      channel: { state: string; sessionId: number };
      host: Host | null;
      status: string;
      handleSessionEvent(e: SessionEvent): void;
    };
    priv.channel = { state: "disconnected", sessionId: 1 };
    priv.host = testHost;
    return { view, priv };
  }

  it("waits for a connecting session to connect, then fires the callback once", () => {
    const { view, priv } = makeConnectingView();
    const onConnected = vi.fn();

    view.whenConnected(onConnected);
    expect(onConnected).not.toHaveBeenCalled();

    priv.handleSessionEvent({ type: "connected" });
    expect(onConnected).toHaveBeenCalledTimes(1);

    priv.handleSessionEvent({ type: "connected" });
    expect(onConnected).toHaveBeenCalledTimes(1);
  });

  it("does not fire a focused connecting session's callback when the attempt fails", () => {
    const { view, priv } = makeConnectingView();
    const onConnected = vi.fn();

    view.whenConnected(onConnected);
    priv.handleSessionEvent({ type: "error", reason: "authentication failed" });

    expect(priv.status).toBe("error");
    expect(onConnected).not.toHaveBeenCalled();
  });

  it("fires immediately when the focused session is already connected", () => {
    const { view, priv } = makeConnectingView();
    priv.handleSessionEvent({ type: "connected" });

    const onConnected = vi.fn();
    view.whenConnected(onConnected);

    expect(onConnected).toHaveBeenCalledTimes(1);
  });

  it("keeps an existing one-shot callback armed on the view", () => {
    const { view, priv } = makeConnectingView();
    const first = vi.fn();
    const second = vi.fn();

    view.whenConnected(first);
    view.whenConnected(second);
    priv.handleSessionEvent({ type: "connected" });

    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
  });

  it("ignores a callback once the view is no longer live", () => {
    const { view, priv } = makeConnectingView();
    priv.handleSessionEvent({ type: "error", reason: "authentication failed" });

    const onConnected = vi.fn();
    view.whenConnected(onConnected);
    expect(onConnected).not.toHaveBeenCalled();
  });
});

describe("TerminalView event visibility startup", () => {
  afterEach(() => {
    __resetSidePanel();
    applyTerminalEvents(defaultTerminalEvents());
    __resetTerminalEventsLoader();
  });

  it("waits for saved event settings before seeding filters and connecting", async () => {
    const h = createHarness();
    const saved = defaultTerminalEvents();
    saved.enabled = true;
    saved.rules.find((rule) => rule.id === "warnings")!.visible = false;
    const resolvers: ((value: ReturnType<typeof h.fixtures.appConfig>) => void)[] = [];
    h.ipc.mockImpl("get_app_config", () => new Promise((resolve) => { resolvers.push(resolve); }));
    h.ipc.mock("touch_host", undefined);
    h.ipc.mock("query_kb", []);
    h.ipc.mock("validate_kb", []);
    h.ipc.mock("load_platform_index", {
      name: "Linux", prompt_patterns: [], default_mode: "shell",
    });
    let finishConnect!: () => void;
    h.ipc.mockImpl("ssh_connect", () => new Promise<void>((resolve) => { finishConnect = resolve; }));
    __resetTerminalEventsLoader();
    const view = new TerminalView(() => {}, () => {}, () => {}, () => {}, () => {}, () => {});
    const configure = vi.fn();
    const priv = view as unknown as { events: { configure: typeof configure } };
    priv.events = { configure };
    const connection = view.connect(h.fixtures.host(), 1);
    await vi.waitFor(() => expect(resolvers).toHaveLength(2));
    expect(configure).not.toHaveBeenCalled();
    expect(h.ipc.calls("ssh_connect")).toHaveLength(0);
    for (const resolve of resolvers) resolve(h.fixtures.appConfig({ terminal_events: saved }));
    await vi.waitFor(() => expect(h.ipc.calls("ssh_connect")).toHaveLength(1));
    expect(configure).toHaveBeenCalledWith("linux-bash");
    expect(getTerminalEvents().rules.find((rule) => rule.id === "warnings")!.visible).toBe(false);
    finishConnect();
    await connection;
  });
});
