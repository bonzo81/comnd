/**
 * NetBox Configure dialog — the per-device legacy SSH opt-in (issue #255,
 * ADR 026). The overlay is the only way a NetBox-sourced device can opt in;
 * the host form is unreachable for those hosts.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness } from "../../tests/harness";
import { NetBoxConfigureDialog } from "./netbox-configure-dialog";
import type { NetBoxDeviceEntry } from "../lib/tauri-api";

const dialogs: NetBoxConfigureDialog[] = [];

afterEach(() => {
  for (const dialog of dialogs.splice(0)) dialog.close();
});

function device(overlayFlags: NetBoxDeviceEntry["overlay"]["legacy_ssh"]): NetBoxDeviceEntry {
  return {
    netbox_id: 5,
    name: "core-rtr",
    address: "10.0.0.5",
    platform: "cisco-iosxe",
    site: null,
    location: null,
    tags: [],
    status: "active",
    chassis_id: null,
    chassis_name: null,
    chassis_member_count: null,
    chassis_master: false,
    vc_position: null,
    enabled: true,
    overlay: {
      username: null,
      port: null,
      credential: null,
      last_connected: null,
      notes: null,
      legacy_ssh: overlayFlags,
    },
  };
}

async function openDialog(entry: NetBoxDeviceEntry) {
  const h = createHarness();
  h.ipc.mock("netbox_get_devices", [entry]);
  // The dialog only uses the source default as a placeholder; rejecting keeps
  // this suite off the full NetBoxConfig fixture.
  h.ipc.mockImpl("netbox_get_config", () => Promise.reject(new Error("not needed")));
  h.ipc.mock("list_providers", []);

  const dialog = new NetBoxConfigureDialog("netbox:5", () => {});
  dialogs.push(dialog);
  await dialog.open();

  await vi.waitFor(() => expect(document.querySelector("#nb-cfg-form")).not.toBeNull());
  return { h, dialog };
}

const master = () => document.querySelector<HTMLInputElement>("#nb-cfg-legacy-enabled")!;
const sub = (key: string) => document.querySelector<HTMLInputElement>(`#nb-cfg-legacy-${key}`)!;
const subs = () => ["kex", "group1", "mac", "cipher"].map(sub);

describe("NetBoxConfigureDialog — legacy SSH opt-in", () => {
  it("renders the stored flags and enables the sub-toggles", async () => {
    await openDialog(device({ kex: true, group1: false, mac: true, cipher: false }));

    expect(master().checked).toBe(true);
    expect(sub("kex").checked).toBe(true);
    expect(sub("group1").checked).toBe(false);
    expect(sub("mac").checked).toBe(true);
    expect(sub("cipher").checked).toBe(false);
    for (const toggle of subs()) expect(toggle.disabled).toBe(false);
  });

  it("renders off with the sub-toggles disabled by default", async () => {
    await openDialog(device({ kex: false, group1: false, mac: false, cipher: false }));

    expect(master().checked).toBe(false);
    for (const toggle of subs()) {
      expect(toggle.checked).toBe(false);
      expect(toggle.disabled).toBe(true);
    }
  });

  it("saves the master and narrowed sub-toggles through the overlay", async () => {
    const { h } = await openDialog(device({ kex: false, group1: false, mac: false, cipher: false }));
    h.ipc.mock("netbox_set_device_overlay", undefined);

    master().click();
    sub("cipher").click();

    document.querySelector<HTMLButtonElement>('#nb-cfg-form button[type="submit"]')!.click();

    await vi.waitFor(() => expect(h.ipc.calls("netbox_set_device_overlay")).toHaveLength(1));
    const call = h.ipc.calls("netbox_set_device_overlay")[0];
    expect(call.args.netboxId).toBe(5);
    expect((call.args.overlay as { legacy_ssh: Record<string, boolean> }).legacy_ssh).toEqual({
      kex: true,
      group1: true,
      mac: true,
      cipher: false,
    });
  });
});
