/**
 * Narrow HostScreen tests: the host-form save path. Everything else in the
 * screen is untouched — these assert what happens when validation fails and
 * when the save IPC rejects, because both decide whether the user's input is
 * silently lost.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness } from "../../tests/harness";
import { HostScreen } from "./host-screen";

const mounted: HostScreen[] = [];

afterEach(() => {
  for (const screen of mounted.splice(0)) screen.unmount();
});

async function openHostForm() {
  const h = createHarness();
  h.ipc.mock("get_hosts", []);
  h.ipc.mock("get_host_groups", []);
  h.ipc.mock("list_kb_platforms", []);
  h.ipc.mock("agent_list_identities", []);
  h.ipc.mock("list_providers", []);

  const container = h.mount();
  const screen = new HostScreen(
    () => {},
    () => new Set<string>(),
  );
  await screen.mount(container);
  mounted.push(screen);
  screen.openNewConnection();

  await vi.waitFor(() => expect(document.querySelector("#hs-host-form")).not.toBeNull());
  const form = document.querySelector<HTMLFormElement>("#hs-host-form")!;
  const errors = document.querySelector<HTMLElement>("#hs-form-errors")!;
  const save = document.querySelector<HTMLButtonElement>("#hs-form-save")!;
  const cancel = document.querySelector<HTMLButtonElement>("#hs-form-cancel")!;

  const fill = (name: string, value: string) => {
    const el = form.querySelector<HTMLInputElement>(`[name="${name}"]`);
    if (!el) throw new Error(`missing form field ${name}`);
    el.value = value;
  };

  return { h, screen, form, errors, save, cancel, fill };
}

describe("HostScreen — host form save", () => {
  it("blocks the save IPC and names the blank required fields", async () => {
    const { h, save, errors, form, fill, cancel } = await openHostForm();
    fill("hostname", "10.0.0.5");
    fill("display_name", "");
    fill("username", "   ");

    save.click();

    await vi.waitFor(() =>
      expect(errors.textContent).toBe("Display name is required. Username is required."),
    );
    expect(h.ipc.calls("save_host")).toEqual([]);
    // The form stays open so the user can correct the fields.
    expect(document.querySelector("#hs-host-form")).toBe(form);
    cancel.click();
  });

  it("shows the failure and keeps the form open when the save IPC rejects", async () => {
    const { h, save, errors, form, fill, cancel } = await openHostForm();
    fill("display_name", "Core Router");
    fill("hostname", "10.0.0.5");
    fill("username", "admin");
    h.ipc.mockImpl("save_host", () => Promise.reject(new Error("hosts: disk full")));

    save.click();

    await vi.waitFor(() => expect(errors.textContent).toContain("Save failed:"));
    expect(errors.textContent).toContain("hosts: disk full");
    expect(document.querySelector("#hs-host-form")).toBe(form);
    // No reload and no credential write after a failed save.
    expect(h.ipc.calls("get_hosts")).toHaveLength(1);
    expect(h.ipc.calls("save_credential")).toEqual([]);
    cancel.click();
  });
});

describe("HostScreen — legacy SSH opt-in", () => {
  const master = () => document.querySelector<HTMLInputElement>("#hs-legacy-enabled")!;
  const sub = (key: string) => document.querySelector<HTMLInputElement>(`#hs-legacy-${key}`)!;
  const subs = () => ["kex", "group1", "mac", "cipher"].map(sub);

  const fillRequired = (fill: (name: string, value: string) => void) => {
    fill("display_name", "Core Router");
    fill("hostname", "10.0.0.5");
    fill("username", "admin");
  };

  const savedLegacySsh = (h: Awaited<ReturnType<typeof openHostForm>>["h"]) => {
    const payload = h.ipc.calls("save_host")[0]?.args.host as
      | { legacy_ssh: Record<string, boolean> }
      | undefined;
    return payload?.legacy_ssh;
  };

  it("renders off by default with the sub-toggles disabled", async () => {
    const { cancel } = await openHostForm();

    expect(master().checked).toBe(false);
    for (const toggle of subs()) {
      expect(toggle.checked).toBe(false);
      expect(toggle.disabled).toBe(true);
    }
    expect(document.querySelector(".legacy-ssh-hint")?.textContent).toContain(
      "weakens the connection",
    );
    cancel.click();
  });

  it("checks and enables all four sub-toggles when the master is turned on", async () => {
    const { h, save, fill, cancel } = await openHostForm();
    fillRequired(fill);
    h.ipc.mock("save_host", h.fixtures.host());

    master().click();

    expect(master().checked).toBe(true);
    for (const toggle of subs()) {
      expect(toggle.checked).toBe(true);
      expect(toggle.disabled).toBe(false);
    }

    save.click();
    await vi.waitFor(() => expect(h.ipc.calls("save_host")).toHaveLength(1));
    expect(savedLegacySsh(h)).toEqual({ kex: true, group1: true, mac: true, cipher: true });
    cancel.click();
  });

  it("saves a narrowed set after individual sub-toggles are unchecked", async () => {
    const { h, save, fill, cancel } = await openHostForm();
    fillRequired(fill);
    h.ipc.mock("save_host", h.fixtures.host());

    master().click();
    sub("group1").click();
    sub("cipher").click();

    expect(master().checked).toBe(true);
    expect(sub("kex").checked).toBe(true);
    expect(sub("mac").checked).toBe(true);

    save.click();
    await vi.waitFor(() => expect(h.ipc.calls("save_host")).toHaveLength(1));
    expect(savedLegacySsh(h)).toEqual({ kex: true, group1: false, mac: true, cipher: false });
    cancel.click();
  });

  it("unchecks the master and disables the sub-toggles when the last one is turned off", async () => {
    const { cancel } = await openHostForm();

    master().click();
    for (const toggle of subs()) toggle.click();

    expect(master().checked).toBe(false);
    for (const toggle of subs()) {
      expect(toggle.checked).toBe(false);
      expect(toggle.disabled).toBe(true);
    }
    cancel.click();
  });

  it("loads stored flags into the edit form and saves them unchanged", async () => {
    const h = createHarness();
    const stored = h.fixtures.host({
      id: "h-1",
      legacy_ssh: { kex: true, group1: false, mac: true, cipher: false },
    });
    h.ipc.mock("get_hosts", [stored]);
    h.ipc.mock("get_host_groups", []);
    h.ipc.mock("list_kb_platforms", []);
    h.ipc.mock("has_credential", false);
    h.ipc.mock("list_credentials", []);
    h.ipc.mock("agent_list_identities", []);
    h.ipc.mock("list_providers", []);
    h.ipc.mock("save_host", stored);

    const container = h.mount();
    const screen = new HostScreen(
      () => {},
      () => new Set<string>(),
    );
    await screen.mount(container);
    mounted.push(screen);
    screen.openEditHost("h-1");

    await vi.waitFor(() => expect(document.querySelector("#hs-host-form")).not.toBeNull());
    expect(master().checked).toBe(true);
    expect(sub("kex").checked).toBe(true);
    expect(sub("group1").checked).toBe(false);
    expect(sub("mac").checked).toBe(true);
    expect(sub("cipher").checked).toBe(false);
    for (const toggle of subs()) expect(toggle.disabled).toBe(false);

    document.querySelector<HTMLButtonElement>("#hs-form-save")!.click();
    await vi.waitFor(() => expect(h.ipc.calls("save_host")).toHaveLength(1));
    expect(savedLegacySsh(h)).toEqual({ kex: true, group1: false, mac: true, cipher: false });
  });

  it("keeps the setting when a host is duplicated", async () => {
    const h = createHarness();
    const original = h.fixtures.host({
      id: "h-1",
      display_name: "Core Router",
      last_connected: "2026-01-01T00:00:00.000Z",
      legacy_ssh: { kex: false, group1: true, mac: true, cipher: false },
    });
    h.ipc.mock("get_hosts", [original]);
    h.ipc.mock("get_host_groups", []);
    h.ipc.mock("list_kb_platforms", []);
    h.ipc.mock("save_host", original);

    const container = h.mount();
    const screen = new HostScreen(
      () => {},
      () => new Set<string>(),
    );
    await screen.mount(container);
    mounted.push(screen);

    document
      .querySelector<HTMLElement>(".hs-host-item")!
      .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 10, clientY: 10 }));
    await vi.waitFor(() =>
      expect(document.querySelector('.ctx-item[data-action="duplicate"]')).not.toBeNull(),
    );
    document.querySelector<HTMLElement>('.ctx-item[data-action="duplicate"]')!.click();

    await vi.waitFor(() => expect(h.ipc.calls("save_host")).toHaveLength(1));
    expect(savedLegacySsh(h)).toEqual({ kex: false, group1: true, mac: true, cipher: false });
  });
});
