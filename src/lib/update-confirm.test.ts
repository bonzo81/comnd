import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The click gate is tested in isolation: these mocks stand in for the updater
// state and the Tauri URL call so every test can prove neither fires before
// the user confirms.
const updater = vi.hoisted(() => ({
  getUpdateStatus: vi.fn(),
  currentUpdateAction: vi.fn(),
  applyAvailableUpdate: vi.fn(),
}));

vi.mock("./updater", () => updater);

const tauriApi = vi.hoisted(() => ({ openUrl: vi.fn() }));

vi.mock("./tauri-api", () => tauriApi);

import { confirmUpdate, describeUpdatePrompt, isUpdateConfirmOpen } from "./update-confirm";
import type { UpdateStatus } from "./updater";

function availableStatus(version = "0.9.0"): UpdateStatus {
  return {
    state: "update-available",
    platform: "windows",
    version,
    notes: null,
    error: null,
  };
}

function indicator(): HTMLButtonElement {
  return document.getElementById("title-update-indicator") as HTMLButtonElement;
}

function overlay(): HTMLDivElement | null {
  return document.querySelector<HTMLDivElement>("body > .modal-backdrop");
}

function pressEscape(): void {
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
}

beforeEach(() => {
  vi.clearAllMocks();
  document.body.innerHTML = '<button id="title-update-indicator" type="button">update</button>';
  updater.getUpdateStatus.mockReturnValue(availableStatus());
  updater.currentUpdateAction.mockReturnValue("install");
  updater.applyAvailableUpdate.mockResolvedValue("installed");
  indicator().focus();
});

afterEach(() => {
  if (isUpdateConfirmOpen()) pressEscape();
  document.querySelectorAll("body > .modal-backdrop").forEach((el) => el.remove());
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("describeUpdatePrompt", () => {
  it("names the version and the restart consequence for an install", () => {
    const prompt = describeUpdatePrompt("0.9.0", "install");
    expect(prompt.title).toContain("0.9.0");
    expect(prompt.message).toContain("Comnd 0.9.0");
    expect(prompt.message).toContain("downloaded and installed");
    expect(prompt.message).toContain("restart");
    expect(prompt.message).toContain("Live SSH sessions will end");
    expect(prompt.confirmLabel).toBe("Install and restart");
    expect(prompt.destructive).toBe(true);
  });

  it("names the version and the browser consequence for the release page", () => {
    const prompt = describeUpdatePrompt("0.9.0", "open-release-page");
    expect(prompt.title).toContain("0.9.0");
    expect(prompt.message).toContain("Comnd 0.9.0");
    expect(prompt.message).toContain("browser will open the GitHub release page");
    expect(prompt.message).not.toContain("SSH");
    expect(prompt.message).not.toContain("restart");
    expect(prompt.confirmLabel).toBe("Open release page");
    expect(prompt.destructive).toBe(false);
  });

  it("falls back to the latest update when no version is set", () => {
    expect(describeUpdatePrompt(null, "install").title).toBe("Install the latest update?");
    expect(describeUpdatePrompt(null, "open-release-page").title).toBe(
      "Open the latest release page?",
    );
  });

  it("escapes a version before it reaches the dialog HTML", () => {
    const prompt = describeUpdatePrompt("<b>0.9.0</b>", "install");
    expect(prompt.message).toContain("&lt;b&gt;0.9.0&lt;/b&gt;");
    expect(prompt.message).not.toContain("<b>0.9.0</b>");
  });
});

describe("confirmUpdate", () => {
  it("opens a cancel-first dialog without applying anything", () => {
    const onApplied = vi.fn();
    expect(confirmUpdate({ onApplied })).toBe(true);

    const panel = overlay()!.querySelector(".delete-confirm")!;
    expect(panel.textContent).toContain("0.9.0");
    expect(panel.textContent).toContain("restart");
    expect(panel.textContent).toContain("Live SSH sessions will end");
    expect(document.activeElement).toBe(panel.querySelector(".confirm-cancel"));
    expect(updater.applyAvailableUpdate).not.toHaveBeenCalled();
    expect(tauriApi.openUrl).not.toHaveBeenCalled();
    expect(onApplied).not.toHaveBeenCalled();
  });

  it("Cancel leaves the update pending, applies nothing, and restores focus", () => {
    const status = availableStatus();
    updater.getUpdateStatus.mockReturnValue(status);

    confirmUpdate({});
    overlay()!.querySelector<HTMLButtonElement>(".confirm-cancel")!.click();

    expect(overlay()).toBeNull();
    expect(updater.applyAvailableUpdate).not.toHaveBeenCalled();
    expect(tauriApi.openUrl).not.toHaveBeenCalled();
    expect(status.state).toBe("update-available");
    expect(document.activeElement).toBe(indicator());
  });

  it("Escape cancels, applies nothing, and restores focus", () => {
    const status = availableStatus();
    updater.getUpdateStatus.mockReturnValue(status);

    confirmUpdate({});
    pressEscape();

    expect(overlay()).toBeNull();
    expect(updater.applyAvailableUpdate).not.toHaveBeenCalled();
    expect(tauriApi.openUrl).not.toHaveBeenCalled();
    expect(status.state).toBe("update-available");
    expect(document.activeElement).toBe(indicator());
  });

  it("Confirm applies once and reports the result", async () => {
    const onApplied = vi.fn();
    confirmUpdate({ onApplied });
    overlay()!.querySelector<HTMLButtonElement>(".confirm-ok")!.click();

    expect(updater.applyAvailableUpdate).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(onApplied).toHaveBeenCalledWith("installed"));
    expect(tauriApi.openUrl).not.toHaveBeenCalled();
  });

  it("Confirm on the release-page path delegates and reports the result", async () => {
    updater.currentUpdateAction.mockReturnValue("open-release-page");
    updater.applyAvailableUpdate.mockResolvedValue("opened-release-page");
    const onApplied = vi.fn();

    confirmUpdate({ onApplied });
    expect(overlay()!.textContent).toContain("0.9.0");
    expect(overlay()!.textContent).toContain("browser will open the GitHub release page");
    overlay()!.querySelector<HTMLButtonElement>(".confirm-ok")!.click();

    expect(updater.applyAvailableUpdate).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(onApplied).toHaveBeenCalledWith("opened-release-page"));
  });

  it("reports an apply failure", async () => {
    const failure = new Error("checksum mismatch");
    updater.applyAvailableUpdate.mockRejectedValue(failure);
    const onFailed = vi.fn();

    confirmUpdate({ onFailed });
    overlay()!.querySelector<HTMLButtonElement>(".confirm-ok")!.click();

    await vi.waitFor(() => expect(onFailed).toHaveBeenCalledWith(failure));
  });

  it("ignores a second click while the dialog is up", () => {
    expect(confirmUpdate({})).toBe(true);
    expect(confirmUpdate({})).toBe(false);
    expect(document.querySelectorAll("body > .modal-backdrop")).toHaveLength(1);
    expect(updater.applyAvailableUpdate).not.toHaveBeenCalled();
  });

  it("does not open a dialog when nothing is available", () => {
    updater.getUpdateStatus.mockReturnValue({ ...availableStatus(), state: "no-update", version: null });
    expect(confirmUpdate({})).toBe(false);
    expect(overlay()).toBeNull();
    expect(updater.applyAvailableUpdate).not.toHaveBeenCalled();
  });
});
