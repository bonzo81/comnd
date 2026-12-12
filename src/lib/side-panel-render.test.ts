/**
 * The detail branch is the single renderer both panel homes use, so its
 * reference-link wiring is proven here once rather than per window.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { command } from "../../tests/harness";
import { openUrl } from "./tauri-api";
import type { NetBoxResolvedSummary, SidePanelSnapshot } from "./side-panel";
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

describe("renderSidePanel files", () => {
  afterEach(() => vi.useRealTimers());

  it.each([false, true])("runs only navigation for a mouse double-click (expanded: %s)", (expanded) => {
    vi.useFakeTimers();
    const root = document.createElement("div");
    document.body.append(root);
    const filesNavigate = vi.fn();
    const filesToggleDirectory = vi.fn();
    renderSidePanel(root, {
      kind: "files", sessionId: 42,
      directory: { path: "/home", entries: [{ name: "folder", kind: "directory", size: null }] },
      tree: { rootPath: "/home", branches: {
        "/home/folder": { expanded, entries: [{ name: "config.txt", kind: "file", size: 12 }] },
      } },
    }, handlers({ filesNavigate, filesToggleDirectory }));

    try {
      const folder = root.querySelector<HTMLButtonElement>(".files-entry")!;
      folder.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
      vi.advanceTimersByTime(350);
      folder.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 }));
      folder.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 }));
      vi.runAllTimers();

      expect(filesNavigate).toHaveBeenCalledExactlyOnceWith(42, "/home/folder");
      expect(filesToggleDirectory).not.toHaveBeenCalled();
    } finally {
      root.remove();
    }
  });

  it("waits for a second mouse click before expanding with the latest handler", () => {
    vi.useFakeTimers();
    const root = document.createElement("div");
    document.body.append(root);
    const oldToggle = vi.fn();
    const filesToggleDirectory = vi.fn();
    const snapshot: Extract<SidePanelSnapshot, { kind: "files" }> = {
      kind: "files", sessionId: 42,
      directory: { path: "/home", entries: [{ name: "folder", kind: "directory", size: null }] },
    };
    try {
      renderSidePanel(root, snapshot, handlers({ filesToggleDirectory: oldToggle }));
      root.querySelector<HTMLButtonElement>(".files-entry")!
        .dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
      vi.advanceTimersByTime(250);
      expect(oldToggle).not.toHaveBeenCalled();

      renderSidePanel(root, snapshot, handlers({ filesToggleDirectory }));
      vi.advanceTimersByTime(250);
      expect(oldToggle).not.toHaveBeenCalled();
      expect(filesToggleDirectory).toHaveBeenCalledExactlyOnceWith(42, "/home/folder");
    } finally {
      root.remove();
    }
  });

  it.each(["session", "directory", "panel", "removed"])("discards a pending mouse click after %s changes", (change) => {
    vi.useFakeTimers();
    const root = document.createElement("div");
    document.body.append(root);
    const filesToggleDirectory = vi.fn();
    const snapshot: Extract<SidePanelSnapshot, { kind: "files" }> = {
      kind: "files", sessionId: 42,
      directory: { path: "/home", entries: [{ name: "folder", kind: "directory", size: null }] },
    };
    const actions = handlers({ filesToggleDirectory });
    try {
      renderSidePanel(root, snapshot, actions);
      root.querySelector<HTMLButtonElement>(".files-entry")!
        .dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
      if (change === "removed") root.remove();
      else renderSidePanel(root, change === "session" ? { ...snapshot, sessionId: 43 }
        : change === "directory" ? { ...snapshot, directory: { path: "/other", entries: [] } }
        : { kind: "placeholder", text: "Other panel" }, actions);
      vi.runAllTimers();
      expect(filesToggleDirectory).not.toHaveBeenCalled();
    } finally {
      root.remove();
    }
  });

  it("navigates directories for the displayed SSH session and escapes remote names", () => {
    const root = document.createElement("div");
    const filesNavigate = vi.fn();
    const filesToggleDirectory = vi.fn();
    const filesRefresh = vi.fn();
    renderSidePanel(root, {
      kind: "files",
      sessionId: 42,
      directory: {
        path: "/home/user",
        entries: [
          { name: "<configs>", kind: "directory", size: null },
          { name: "test.txt", kind: "file", size: 12 },
        ],
      },
    }, handlers({ filesNavigate, filesToggleDirectory, filesRefresh }));

    const entries = root.querySelectorAll<HTMLButtonElement>(".files-entry");
    expect(root.querySelector("configs")).toBeNull();
    expect(entries).toHaveLength(1);
    expect(entries[0].textContent).toContain("<configs>");
    expect(root.querySelector(".sftp-entry--file")?.textContent).toContain("test.txt");
    const location = root.querySelector(".sftp-location")!;
    const parent = root.querySelector<HTMLButtonElement>(".files-parent")!;
    const tree = root.querySelector(".sftp-tree-nav")!;
    expect(location.textContent).toBe("/home/user");
    expect(location.nextElementSibling).toBe(parent);
    expect(parent.nextElementSibling).toBe(tree);
    expect(parent.textContent?.trim()).toBe("");
    expect(parent.getAttribute("aria-label")).toBe("Go to parent folder");
    expect(parent.querySelector("svg")).not.toBeNull();
    entries[0].click();
    expect(filesToggleDirectory).toHaveBeenCalledWith(42, "/home/user/<configs>");
    expect(filesNavigate).not.toHaveBeenCalled();
    entries[0].dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 }));
    expect(filesToggleDirectory).toHaveBeenCalledTimes(1);
    entries[0].dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 }));
    expect(filesNavigate).toHaveBeenCalledWith(42, "/home/user/<configs>");
    parent.click();
    expect(filesNavigate).toHaveBeenCalledWith(42, "/home/user/..");
    root.querySelector<HTMLButtonElement>(".files-refresh")!.click();
    expect(filesRefresh).toHaveBeenCalledWith(42);
  });

  it("opens folder names with Enter while Space keeps native toggle activation", () => {
    const root = document.createElement("div");
    const filesNavigate = vi.fn();
    const filesToggleDirectory = vi.fn();
    const snapshot: Extract<SidePanelSnapshot, { kind: "files" }> = {
      kind: "files", sessionId: 42,
      directory: { path: "/home", entries: [{ name: "folder", kind: "directory", size: null }] },
    };
    const actions = handlers({ filesNavigate, filesToggleDirectory });
    renderSidePanel(root, snapshot, actions);
    renderSidePanel(root, snapshot, actions);
    const folder = root.querySelector<HTMLButtonElement>(".files-entry")!;
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    folder.dispatchEvent(enter);
    folder.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, repeat: true }));
    expect(enter.defaultPrevented).toBe(true);
    expect(filesNavigate).toHaveBeenCalledExactlyOnceWith(42, "/home/folder");
    expect(filesToggleDirectory).not.toHaveBeenCalled();

    const space = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true });
    folder.dispatchEvent(space);
    expect(space.defaultPrevented).toBe(false);
    folder.click();
    expect(filesToggleDirectory).toHaveBeenCalledExactlyOnceWith(42, "/home/folder");
  });

  it("offers folder transfers without treating symlinks as folders", () => {
    const root = document.createElement("div");
    const filesUpload = vi.fn();
    const filesDownload = vi.fn();
    renderSidePanel(root, {
      kind: "files", sessionId: 42,
      directory: { path: "/home", entries: [
        { name: "folder", kind: "directory", size: null },
        { name: "link", kind: "symlink", size: null },
      ] },
    }, handlers({ filesUpload, filesDownload }));
    root.querySelector<HTMLButtonElement>(".files-upload-folder")!.click();
    root.querySelector<HTMLButtonElement>('.files-download[data-name="folder"]')!.click();
    expect(filesUpload).toHaveBeenCalledWith(42, "/home", true);
    expect(filesDownload).toHaveBeenCalledWith(42, "/home/folder", "folder", true);
    expect(root.querySelector('.files-download[data-name="link"]')).toBeNull();
  });

  it("renders nested folders and routes expansion and download actions", () => {
    const root = document.createElement("div");
    const filesToggleDirectory = vi.fn();
    const filesDownload = vi.fn();
    const snapshot = {
      kind: "files" as const,
      sessionId: 42,
      directory: {
        path: "/home",
        entries: [{ name: "folder", kind: "directory" as const, size: null }],
      },
      tree: {
        rootPath: "/home",
        branches: {
          "/home": { expanded: true, entries: [{ name: "folder", kind: "directory" as const, size: null }] },
          "/home/folder": {
            expanded: true,
            entries: [{ name: "config.txt", kind: "file" as const, size: 12 }],
          },
        },
      },
    };
    renderSidePanel(root, snapshot, handlers({ filesToggleDirectory, filesDownload }));

    expect(root.querySelector(".sftp-tree-children")?.textContent).toContain("config.txt");
    expect(root.querySelector<HTMLButtonElement>('.files-download[data-name="config.txt"]')?.getAttribute("aria-label"))
      .toBe("Download config.txt");
    expect(root.querySelector('.files-download[data-name="config.txt"]')?.textContent?.trim()).toBe("");
    expect(root.querySelector('.files-download[data-name="config.txt"] svg')).not.toBeNull();
    // The disclosure is the shared chevron, not a ▸/▾ character: the mark is an
    // SVG and its direction comes from aria-expanded, which CSS rotates.
    const disclosure = root.querySelector<HTMLButtonElement>(".sftp-disclosure")!;
    expect(disclosure.querySelector("svg")).not.toBeNull();
    expect(disclosure.textContent?.trim()).toBe("");
    expect(disclosure.getAttribute("aria-expanded")).toBe("true");
    root.querySelector<HTMLButtonElement>(".sftp-disclosure")!.click();
    root.querySelector<HTMLButtonElement>('.files-download[data-name="config.txt"]')!.click();

    expect(filesToggleDirectory).toHaveBeenCalledWith(42, "/home/folder");
    expect(filesDownload).toHaveBeenCalledWith(42, "/home/folder/config.txt", "config.txt", false);
  });

  it("keeps the active Cancel button mounted as progress updates", () => {
    const root = document.createElement("div");
    const oldFilesCancel = vi.fn();
    const filesCancel = vi.fn();
    const snapshot = {
      kind: "files" as const,
      sessionId: 42,
      directory: { path: "/home", entries: [] },
      transfer: {
        id: "transfer-id",
        direction: "upload" as const,
        name: "folder",
        current: "first.bin",
        transferred: 10,
        total: 100,
        cancellable: true,
        cancelling: false,
      },
    };
    renderSidePanel(root, snapshot, handlers({ filesCancel: oldFilesCancel }));
    const cancelButton = root.querySelector<HTMLButtonElement>(".files-cancel")!;

    renderSidePanel(root, {
      ...snapshot,
      transfer: { ...snapshot.transfer, transferred: 20 },
    }, handlers({ filesCancel }));

    expect(root.querySelector(".files-cancel")).toBe(cancelButton);
    expect(cancelButton.disabled).toBe(false);
    cancelButton.click();
    expect(oldFilesCancel).not.toHaveBeenCalled();
    expect(filesCancel).toHaveBeenCalledTimes(1);
    expect(filesCancel).toHaveBeenCalledWith(42, "transfer-id");
  });

  it("updates download availability without rebuilding the tree", () => {
    const root = document.createElement("div");
    const snapshot: Extract<SidePanelSnapshot, { kind: "files" }> = {
      kind: "files", sessionId: 42,
      directory: { path: "/home", entries: [{ name: "config.txt", kind: "file", size: 12 }] },
    };
    renderSidePanel(root, snapshot, handlers());
    const download = root.querySelector<HTMLButtonElement>(".files-download")!;
    renderSidePanel(root, { ...snapshot, transfer: {
      id: "transfer", direction: "download", name: "file", transferred: 0, total: 12,
      cancellable: true, cancelling: false,
    } }, handlers());
    expect(root.querySelector(".files-download")).toBe(download);
    expect(download.disabled).toBe(true);
    renderSidePanel(root, snapshot, handlers());
    expect(download.disabled).toBe(false);
  });

  it("preserves keyboard focus and reveals only newly opened folder contents", () => {
    const root = document.createElement("div");
    document.body.append(root);
    const snapshot: Extract<SidePanelSnapshot, { kind: "files" }> = {
      kind: "files",
      sessionId: 42,
      directory: {
        path: "/home",
        entries: [{ name: "folder", kind: "directory", size: null }],
      },
      tree: {
        rootPath: "/home",
        branches: { "/home/folder": { expanded: false } },
      },
    };
    const actions = handlers({ filesToggleDirectory: vi.fn() });
    try {
      renderSidePanel(root, snapshot, actions);
      root.querySelector<HTMLButtonElement>(".sftp-disclosure")!.focus();
      const loading = {
        ...snapshot,
        tree: {
          rootPath: "/home",
          branches: { "/home/folder": { expanded: true, loading: true } },
        },
      };
      renderSidePanel(root, loading, actions);
      expect(document.activeElement).toBe(root.querySelector(".sftp-disclosure"));
      expect(root.querySelector(".is-opening")).toBeNull();
      expect(root.querySelector(".sftp-entry.is-loading .tii-spinner")).not.toBeNull();

      const loaded = {
        ...snapshot,
        tree: {
          rootPath: "/home",
          branches: {
            "/home/folder": {
              expanded: true,
              entries: [{ name: "config.txt", kind: "file" as const, size: 12 }],
            },
          },
        },
      };
      renderSidePanel(root, loaded, actions);
      expect(document.activeElement).toBe(root.querySelector(".sftp-disclosure"));
      expect(root.querySelector(".sftp-tree-children.is-opening")?.textContent).toContain("config.txt");
      expect(root.querySelector(".sftp-entry.is-loading")).toBeNull();

      renderSidePanel(root, { ...loaded, tree: { ...loaded.tree } }, actions);
      expect(root.querySelector(".is-opening")).toBeNull();
      expect(document.activeElement).toBe(root.querySelector(".sftp-disclosure"));
      (document.activeElement as HTMLButtonElement).click();
      expect(actions.filesToggleDirectory).toHaveBeenCalledWith(42, "/home/folder");

      renderSidePanel(root, snapshot, actions);
      expect(root.querySelector(".sftp-tree-children")).toBeNull();
      expect(document.activeElement).toBe(root.querySelector(".sftp-disclosure"));
    } finally {
      root.remove();
    }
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
