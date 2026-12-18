import { describe, it, expect, vi } from "vitest";
import { createHarness } from "../../tests/harness";
import type { AppConfig, NetBoxConfig } from "../lib/tauri-api";
import type { ConfigSaveDescriptor } from "../lib/config-save";
import { SettingsScreen, sshLinkHandlerHelp } from "./settings-screen";
import { enable as rcEnable, disable as rcDisable } from "../lib/reading-comfort";
import { clearStorage, readStorage } from "../lib/storage";
import {
  getTerminalScrollback,
  TERMINAL_SCROLLBACK_DEFAULT,
  TERMINAL_SCROLLBACK_MAX,
  TERMINAL_SCROLLBACK_MIN,
} from "../lib/terminal-prefs";
import { getDropdownPosition } from "../lib/dropdown-prefs";

async function renderNetbox(showEmptyFolders = false) {
  const h = createHarness();
  let config: NetBoxConfig = {
    enabled: true,
    show_empty_folders: showEmptyFolders,
    base_url: "https://netbox.example.com",
    filters: { status: null, sites: [], roles: [], tags: [] },
    platform_policy: "skip",
    platform_fallback: null,
    platform_overrides: {},
    default_username: null,
    default_port: 22,
    default_credential: null,
    allow_invalid_certs: false,
    use_master_primary_ip: false,
    show_devices_without_primary_ip: false,
  };
  h.ipc.mock("get_app_config", h.fixtures.appConfig());
  h.ipc.mock("get_session_log_dir", "");
  h.ipc.mockImpl("netbox_get_config", () => ({ config: { ...config }, has_token: false }));
  h.ipc.mock("netbox_get_status", { has_token: false, has_default_pw: false, last_synced: null });
  h.ipc.mock("netbox_get_devices", []);
  h.ipc.mock("list_providers", []);
  h.ipc.mockImpl("netbox_save_config", (args) => {
    config = args.config as NetBoxConfig;
    return { ...config };
  });
  const container = h.mount();
  const screen = new SettingsScreen();
  await screen.mount(container);
  screen.setItem("netbox");
  await vi.waitFor(() => expect(container.querySelector("#netbox-show-empty-folders")).not.toBeNull());
  const toggle = container.querySelector<HTMLInputElement>("#netbox-show-empty-folders")!;
  return { h, container, screen, toggle };
}

describe("SettingsScreen — NetBox folder visibility", () => {
  it("leaves Show empty folders unchecked by default", async () => {
    const { toggle, container } = await renderNetbox();
    expect(toggle.checked).toBe(false);
    expect(container.textContent).toContain("Show empty folders");
  });

  it.each([false, true])("autosaves a change from %s and refreshes the tree", async (initial) => {
    const { h, container, screen, toggle } = await renderNetbox(initial);
    const onTreeChanged = vi.fn();
    screen.onTreeChanged = onTreeChanged;
    container.querySelector<HTMLInputElement>("#netbox-url")!.value = "https://unsaved.example.com";
    toggle.click();

    await vi.waitFor(() => expect(onTreeChanged).toHaveBeenCalledOnce());
    expect(h.ipc.calls("netbox_save_config")).toEqual([{
      args: {
        config: expect.objectContaining({
          enabled: true,
          show_empty_folders: !initial,
          base_url: "https://netbox.example.com",
          filters: { status: null, sites: [], roles: [], tags: [] },
        }),
        defaultPassword: null,
      },
    }]);

    screen.setItem("general");
    screen.setItem("netbox");
    await vi.waitFor(() => {
      expect(container.querySelector<HTMLInputElement>("#netbox-show-empty-folders")?.checked).toBe(!initial);
    });
  });

  it("does not refresh the tree if saving the toggle fails", async () => {
    const { h, screen, toggle, container } = await renderNetbox();
    h.ipc.mockImpl("netbox_save_config", () => { throw new Error("save failed"); });
    const onTreeChanged = vi.fn();
    screen.onTreeChanged = onTreeChanged;
    toggle.click();

    await vi.waitFor(() => expect(document.body.textContent).toContain("Failed to save NetBox settings"));
    expect(onTreeChanged).not.toHaveBeenCalled();
    expect(container.querySelector<HTMLInputElement>("#netbox-enabled")!.checked).toBe(true);
  });
});

describe("SettingsScreen — NetBox virtual-chassis host names", () => {
  it("defaults 'use only the master's IP' off and persists it", async () => {
    const { h, container, screen } = await renderNetbox();
    const toggle = container.querySelector<HTMLInputElement>("#netbox-master-ip")!;
    expect(toggle.checked).toBe(false);
    const onTreeChanged = vi.fn();
    screen.onTreeChanged = onTreeChanged;

    toggle.click();

    await vi.waitFor(() => expect(onTreeChanged).toHaveBeenCalledOnce());
    const calls = h.ipc.calls("netbox_save_config");
    expect((calls[0].args.config as NetBoxConfig).use_master_primary_ip).toBe(true);
  });

  /** A mounted NetBox pane whose saves are held open, so a second change can
   *  land while the first save is in flight. */
  async function renderHeldSaves() {
    const h = createHarness();
    let stored: NetBoxConfig = {
      enabled: true,
      show_empty_folders: false,
      base_url: "https://netbox.example.com",
      filters: { status: null, sites: [], roles: [], tags: [] },
      platform_policy: "skip",
      platform_fallback: null,
      platform_overrides: {},
      default_username: null,
      default_port: 22,
      default_credential: null,
      allow_invalid_certs: false,
      use_master_primary_ip: false,
      show_devices_without_primary_ip: false,
    };
    h.ipc.mock("get_app_config", h.fixtures.appConfig());
    h.ipc.mock("get_session_log_dir", "");
    h.ipc.mockImpl("netbox_get_config", () => ({ config: structuredClone(stored), has_token: false }));
    h.ipc.mock("netbox_get_status", { has_token: false, has_default_pw: false, last_synced: null });
    h.ipc.mock("netbox_get_devices", []);
    h.ipc.mock("list_providers", []);
    const holds: Array<() => void> = [];
    let saves = 0;
    h.ipc.mockImpl("netbox_save_config", async (args) => {
      saves += 1;
      await new Promise<void>((resolve) => holds.push(resolve));
      stored = structuredClone(args.config as NetBoxConfig);
      return structuredClone(stored);
    });
    const container = h.mount();
    const screen = new SettingsScreen();
    await screen.mount(container);
    screen.setItem("netbox");
    const toggle = await vi.waitFor(() => {
      const el = container.querySelector<HTMLInputElement>("#netbox-master-ip");
      expect(el).not.toBeNull();
      return el!;
    });
    return { h, container, screen, toggle, holds, savedCount: () => saves, stored: () => stored };
  }

  it("refreshes the tree again when a later overlapping save commits another value", async () => {
    const { screen, toggle, holds, savedCount, stored } = await renderHeldSaves();
    const onTreeChanged = vi.fn();
    screen.onTreeChanged = onTreeChanged;

    toggle.click(); // on — first save starts and is held
    await vi.waitFor(() => expect(savedCount()).toBe(1));
    toggle.click(); // off — queued behind the first save
    holds[0](); // first commit: on reaches the tree
    await vi.waitFor(() => expect(onTreeChanged).toHaveBeenCalledTimes(1));

    await vi.waitFor(() => expect(savedCount()).toBe(2));
    holds[1](); // second commit: off must reach the tree too
    await vi.waitFor(() => expect(onTreeChanged).toHaveBeenCalledTimes(2));
    expect(stored().use_master_primary_ip).toBe(false);
    expect(toggle.checked).toBe(false);
  });

  it("reverts the switch and refreshes from the persisted value when a save fails before writing", async () => {
    const { h, screen, toggle } = await renderHeldSaves();
    h.ipc.mockImpl("netbox_save_config", () => {
      throw new Error("validation failed");
    });
    const onTreeChanged = vi.fn();
    screen.onTreeChanged = onTreeChanged;

    toggle.click();

    await vi.waitFor(() => expect(document.body.textContent).toContain("Failed to save NetBox settings"));
    await vi.waitFor(() => expect(toggle.checked).toBe(false));
    expect(onTreeChanged).not.toHaveBeenCalled();
  });

  it("saves a queued edit after the pane is switched away", async () => {
    const { container, screen, toggle, holds, savedCount, stored } = await renderHeldSaves();
    const username = container.querySelector<HTMLInputElement>("#netbox-default-username")!;

    // First save is held; the second edit queues behind it with its own
    // captured form, then the pane is torn down.
    username.value = "netadmin";
    username.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(savedCount()).toBe(1));
    toggle.click();
    screen.setItem("general");

    holds[0]();
    await vi.waitFor(() => expect(savedCount()).toBe(2));
    holds[1]();

    await vi.waitFor(() => {
      expect(stored().default_username).toBe("netadmin");
      expect(stored().use_master_primary_ip).toBe(true);
    });
  });

  it("keeps a newer queued switch when the save before it fails", async () => {
    const h = createHarness();
    let stored: NetBoxConfig = {
      enabled: true,
      show_empty_folders: false,
      base_url: "https://netbox.example.com",
      filters: { status: null, sites: [], roles: [], tags: [] },
      platform_policy: "skip",
      platform_fallback: null,
      platform_overrides: {},
      default_username: null,
      default_port: 22,
      default_credential: null,
      allow_invalid_certs: false,
      use_master_primary_ip: false,
      show_devices_without_primary_ip: false,
    };
    h.ipc.mock("get_app_config", h.fixtures.appConfig());
    h.ipc.mock("get_session_log_dir", "");
    h.ipc.mockImpl("netbox_get_config", () => ({ config: structuredClone(stored), has_token: false }));
    h.ipc.mock("netbox_get_status", {
      has_token: false,
      has_default_pw: false,
      last_synced: null,
      includes_without_primary_ip: false,
    });
    h.ipc.mock("netbox_get_devices", []);
    h.ipc.mock("list_providers", []);
    const holds: Array<() => void> = [];
    let saves = 0;
    h.ipc.mockImpl("netbox_save_config", async (args) => {
      saves += 1;
      const fail = saves === 1;
      await new Promise<void>((resolve) => holds.push(resolve));
      // The first save is rejected before it writes anything, so the
      // persisted switch stays off while the second save carries it on.
      if (fail) throw new Error("validation failed");
      stored = structuredClone(args.config as NetBoxConfig);
      return structuredClone(stored);
    });
    const container = h.mount();
    const screen = new SettingsScreen();
    await screen.mount(container);
    screen.setItem("netbox");
    const toggle = await vi.waitFor(() => {
      const el = container.querySelector<HTMLInputElement>("#netbox-master-ip");
      expect(el).not.toBeNull();
      return el!;
    });
    const username = container.querySelector<HTMLInputElement>("#netbox-default-username")!;

    // A: switch on (held, then rejected). B: another edit queued behind it,
    // whose snapshot also carries the switch.
    toggle.click();
    await vi.waitFor(() => expect(saves).toBe(1));
    username.value = "netadmin";
    username.dispatchEvent(new Event("change"));

    holds[0](); // A fails: its recovery must not reset B's switch
    await vi.waitFor(() => expect(saves).toBe(2));
    expect(toggle.checked).toBe(true);

    holds[1](); // B commits the queued value
    await vi.waitFor(() => expect(stored.use_master_primary_ip).toBe(true));
    expect(toggle.checked).toBe(true);

    // A later unrelated edit keeps the committed switch.
    username.value = "other-admin";
    username.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(saves).toBe(3));
    holds[2]();
    await vi.waitFor(() => expect(stored.default_username).toBe("other-admin"));
    expect(stored.use_master_primary_ip).toBe(true);
  });

  it("refreshes the tree when a save fails after committing", async () => {
    const { h, screen, toggle } = await renderHeldSaves();
    // Models netbox_save_config_impl: the config write lands, then keyring
    // cleanup fails — so the read-back returns the new value.
    let committed: NetBoxConfig | null = null;
    h.ipc.mockImpl("netbox_save_config", (args) => {
      committed = structuredClone(args.config as NetBoxConfig);
      throw new Error("keyring cleanup failed");
    });
    h.ipc.mockImpl("netbox_get_config", () => ({ config: structuredClone(committed!), has_token: false }));
    const onTreeChanged = vi.fn();
    screen.onTreeChanged = onTreeChanged;

    toggle.click();

    await vi.waitFor(() => expect(onTreeChanged).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(toggle.checked).toBe(true));
    expect(committed!.use_master_primary_ip).toBe(true);
    // The recovery re-reads the cache, so a prune that landed with the
    // committed config is reflected instead of assumed away.
    await vi.waitFor(() => expect(h.ipc.calls("netbox_get_devices").length).toBeGreaterThan(0));
    expect(document.body.textContent).toContain("Failed to save NetBox settings");
  });
});

describe("SettingsScreen — NetBox devices with no primary IP", () => {
  /** Mount the NetBox pane with a chosen device list and cache policy. */
  async function renderWithDevices(
    stored: NetBoxConfig,
    devices: Array<Record<string, unknown>>,
    includesWithoutIp: boolean,
  ) {
    const h = createHarness();
    let config = structuredClone(stored);
    h.ipc.mock("get_app_config", h.fixtures.appConfig());
    h.ipc.mock("get_session_log_dir", "");
    h.ipc.mockImpl("netbox_get_config", () => ({ config: structuredClone(config), has_token: false }));
    h.ipc.mock("netbox_get_status", {
      has_token: false,
      has_default_pw: false,
      last_synced: null,
      includes_without_primary_ip: includesWithoutIp,
    });
    h.ipc.mock("netbox_get_devices", devices);
    h.ipc.mock("list_providers", []);
    h.ipc.mockImpl("netbox_save_config", (args) => {
      config = structuredClone(args.config as NetBoxConfig);
      return structuredClone(config);
    });
    const container = h.mount();
    const screen = new SettingsScreen();
    await screen.mount(container);
    screen.setItem("netbox");
    await vi.waitFor(() => expect(container.querySelector("#netbox-show-no-ip")).not.toBeNull());
    return { h, container, screen };
  }

  const baseConfig = (over: Partial<NetBoxConfig> = {}): NetBoxConfig => ({
    enabled: true,
    show_empty_folders: false,
    base_url: "https://netbox.example.com",
    filters: { status: null, sites: [], roles: [], tags: [] },
    platform_policy: "skip",
    platform_fallback: null,
    platform_overrides: {},
    default_username: null,
    default_port: 22,
    default_credential: null,
    allow_invalid_certs: false,
    use_master_primary_ip: false,
    show_devices_without_primary_ip: false,
    ...over,
  });

  const device = (id: number, name: string, address: string | null) => ({
    netbox_id: id,
    name,
    address,
    platform: "cisco-iosxe",
    site: "dc1",
    location: "rack-1",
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
      legacy_ssh: { kex: false, group1: false, mac: false, cipher: false },
    },
  });

  it("reconciles the device list and status line after a save that commits then fails", async () => {
    const h = createHarness();
    let config = baseConfig({ show_devices_without_primary_ip: true });
    let devices = [device(1, "core-sw-1", "10.0.0.1"), device(2, "core-sw-2", null)];
    h.ipc.mock("get_app_config", h.fixtures.appConfig());
    h.ipc.mock("get_session_log_dir", "");
    h.ipc.mockImpl("netbox_get_config", () => ({ config: structuredClone(config), has_token: false }));
    h.ipc.mockImpl("netbox_get_status", () => ({
      has_token: false,
      has_default_pw: false,
      last_synced: null,
      includes_without_primary_ip: devices.some((d) => d.address === null),
    }));
    h.ipc.mockImpl("netbox_get_devices", () => structuredClone(devices));
    h.ipc.mock("list_providers", []);
    let saves = 0;
    h.ipc.mockImpl("netbox_save_config", (args) => {
      saves += 1;
      config = structuredClone(args.config as NetBoxConfig);
      // The committed setting off pruned the addressless row before the
      // keyring cleanup failed.
      devices = devices.filter((d) => d.address !== null);
      throw new Error("keyring cleanup failed");
    });
    const container = h.mount();
    const screen = new SettingsScreen();
    await screen.mount(container);
    screen.setItem("netbox");
    await vi.waitFor(() => expect(container.querySelector("#netbox-show-no-ip")).not.toBeNull());
    expect(container.querySelectorAll(".netbox-device-row")).toHaveLength(2);
    const loadsBefore = h.ipc.calls("netbox_get_devices").length;

    container.querySelector<HTMLInputElement>("#netbox-show-no-ip")!.click();

    await vi.waitFor(() => expect(saves).toBe(1));
    // The recovery re-read the cache rather than trusting the rejection.
    await vi.waitFor(() =>
      expect(h.ipc.calls("netbox_get_devices").length).toBeGreaterThan(loadsBefore),
    );
    await vi.waitFor(() => expect(container.querySelectorAll(".netbox-device-row")).toHaveLength(1));
    await vi.waitFor(() =>
      expect(container.querySelector("#netbox-status-line")?.textContent).toContain("1 device cached"),
    );
  });

  it("defaults off and asks for a refresh when enabled", async () => {
    const { container, screen } = await renderWithDevices(
      baseConfig(),
      [device(1, "core-sw-1", "10.0.0.1")],
      false,
    );
    const toggle = container.querySelector<HTMLInputElement>("#netbox-show-no-ip")!;
    const hint = container.querySelector<HTMLElement>("#netbox-no-ip-hint")!;
    expect(toggle.checked).toBe(false);
    expect(hint.hidden).toBe(true);
    const onTreeChanged = vi.fn();
    screen.onTreeChanged = onTreeChanged;

    toggle.click();

    await vi.waitFor(() => expect(onTreeChanged).toHaveBeenCalledOnce());
    expect(toggle.checked).toBe(true);
    await vi.waitFor(() => expect(hint.hidden).toBe(false));
    expect(hint.textContent).toContain("Click Refresh now");
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain("Refresh now to include devices with no primary IP"),
    );
  });

  it("shows no refresh hint when the cache already includes them", async () => {
    const { container } = await renderWithDevices(
      baseConfig({ show_devices_without_primary_ip: true }),
      [device(1, "core-sw-1", "10.0.0.1"), device(2, "core-sw-2", null)],
      true,
    );
    const hint = container.querySelector<HTMLElement>("#netbox-no-ip-hint")!;
    expect(hint.hidden).toBe(true);
    expect(container.textContent).toContain("No primary IP");
  });

  it("removes the address-less devices from the list when turned off", async () => {
    const { h, container, screen } = await renderWithDevices(
      baseConfig({ show_devices_without_primary_ip: true }),
      [device(1, "core-sw-1", "10.0.0.1"), device(2, "core-sw-2", null)],
      true,
    );
    expect(container.querySelectorAll(".netbox-device-row")).toHaveLength(2);
    const onTreeChanged = vi.fn();
    screen.onTreeChanged = onTreeChanged;

    container.querySelector<HTMLInputElement>("#netbox-show-no-ip")!.click();

    await vi.waitFor(() => {
      expect(container.querySelectorAll(".netbox-device-row")).toHaveLength(1);
    });
    const saveCalls = h.ipc.calls("netbox_save_config");
    expect(saveCalls[saveCalls.length - 1].args.config).toMatchObject({
      show_devices_without_primary_ip: false,
    });
    expect(onTreeChanged).toHaveBeenCalledOnce();
  });
});

describe("SettingsScreen — NetBox enabled flag persistence (#11)", () => {
  async function setup(initial: Partial<NetBoxConfig> = {}, failInitialRead = false) {
    const h = createHarness();
    let stored: NetBoxConfig = {
      enabled: false,
      show_empty_folders: false,
      base_url: "",
      filters: { status: null, sites: [], roles: [], tags: [] },
      platform_policy: "skip",
      platform_fallback: null,
      platform_overrides: {},
      default_username: null,
      default_port: 22,
      default_credential: null,
      allow_invalid_certs: false,
      use_master_primary_ip: false,
      show_devices_without_primary_ip: false,
      ...initial,
    };
    let hasToken = false;
    h.ipc.mock("get_app_config", h.fixtures.appConfig());
    h.ipc.mock("get_session_log_dir", "");
    h.ipc.mockImpl("netbox_get_config", () => {
      if (failInitialRead && h.ipc.calls("netbox_get_config").length === 1) {
        throw new Error("keyring unavailable");
      }
      return { config: structuredClone(stored), has_token: hasToken };
    });
    h.ipc.mockImpl("netbox_get_status", () => ({ has_token: hasToken, has_default_pw: false, last_synced: null }));
    h.ipc.mock("netbox_get_devices", []);
    h.ipc.mock("netbox_get_sites", []);
    h.ipc.mock("netbox_get_roles", []);
    h.ipc.mock("netbox_get_tags", []);
    h.ipc.mock("list_providers", []);
    h.ipc.mockImpl("netbox_save_config", (args) => {
      stored = structuredClone(args.config as NetBoxConfig);
      return structuredClone(stored);
    });
    h.ipc.mockImpl("netbox_save_token", () => { hasToken = true; return null; });
    h.ipc.mock("netbox_test_connection", { version: "4.0", device_count: 1 });
    // Mirrors netbox_sync in netbox.rs: it reads the persisted config only.
    h.ipc.mockImpl("netbox_sync", () => {
      if (!stored.enabled) throw new Error("NetBox integration is disabled — enable it in Settings → NetBox");
      return { fetched: 1, no_primary_ip: 0, skipped_platform: 0, unmatched_platforms: [] };
    });
    const container = h.mount();
    const screen = new SettingsScreen();
    await screen.mount(container);
    screen.setItem("netbox");
    await vi.waitFor(() => expect(container.querySelector("#netbox-enabled")).not.toBeNull());
    const q = <T extends HTMLElement>(sel: string) => container.querySelector<T>(sel)!;
    return { h, container, screen, q, persisted: () => stored };
  }

  it("keeps Refresh working after a settings change following initial setup", async () => {
    const { h, screen, q, persisted } = await setup();

    q<HTMLInputElement>("#netbox-enabled").click();
    await vi.waitFor(() => expect(persisted().enabled).toBe(true));
    q<HTMLInputElement>("#netbox-url").value = "https://netbox.example.com";
    q<HTMLInputElement>("#netbox-token").value = "token";
    q<HTMLButtonElement>("#netbox-test-btn").click();
    await vi.waitFor(() => expect(q<HTMLButtonElement>("#netbox-token-save").disabled).toBe(false));
    q<HTMLButtonElement>("#netbox-token-save").click();
    await vi.waitFor(() => expect(persisted().base_url).toBe("https://netbox.example.com"));

    q<HTMLButtonElement>("#netbox-sync-btn").click();
    await vi.waitFor(() => expect(h.ipc.calls("netbox_sync")).toHaveLength(1));
    await vi.waitFor(() => expect(q<HTMLButtonElement>("#netbox-sync-btn").disabled).toBe(false));

    // Any auto-saved edit must keep the persisted flag in step with the toggle.
    const username = q<HTMLInputElement>("#netbox-default-username");
    username.value = "netadmin";
    username.dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(persisted().default_username).toBe("netadmin"));
    expect(persisted().enabled).toBe(true);
    q<HTMLInputElement>("#netbox-show-empty-folders").click();
    await vi.waitFor(() => expect(persisted().show_empty_folders).toBe(true));
    expect(persisted().enabled).toBe(true);

    q<HTMLButtonElement>("#netbox-sync-btn").click();
    await vi.waitFor(() => expect(h.ipc.calls("netbox_sync")).toHaveLength(2));
    await vi.waitFor(() => expect(q<HTMLButtonElement>("#netbox-sync-btn").disabled).toBe(false));
    expect(document.body.textContent).not.toContain("integration is disabled");
    expect(h.ipc.calls("netbox_save_config").every((c) => (c.args.config as NetBoxConfig).enabled)).toBe(true);

    screen.setItem("general");
    screen.setItem("netbox");
    await vi.waitFor(() => expect(q<HTMLInputElement>("#netbox-enabled")?.checked).toBe(true));
  });

  it("reverts the enable toggle when saving it fails", async () => {
    const { h, q, persisted } = await setup();
    h.ipc.mockImpl("netbox_save_config", () => { throw new Error("save failed"); });
    q<HTMLInputElement>("#netbox-enabled").click();

    await vi.waitFor(() => expect(q<HTMLInputElement>("#netbox-enabled").checked).toBe(false));
    expect(h.ipc.calls("netbox_save_config")).toHaveLength(1);
    expect(q<HTMLElement>(".netbox-body").classList.contains("netbox-body-disabled")).toBe(true);
    expect(persisted().enabled).toBe(false);
  });

  it("reloads the saved config before toggling after an initial read failure", async () => {
    const initial: Partial<NetBoxConfig> = {
      base_url: "https://netbox.example.com",
      filters: { status: "active", sites: ["lab"], roles: ["switch"], tags: ["core"] },
      default_username: "netadmin",
      default_port: 2222,
      default_credential: { type: "agent", identity: null },
    };
    const { h, q, persisted } = await setup(initial, true);
    q<HTMLInputElement>("#netbox-enabled").click();

    await vi.waitFor(() => expect(persisted().enabled).toBe(true));
    expect(h.ipc.calls("netbox_get_config")).toHaveLength(2);
    expect(h.ipc.calls("netbox_save_config")).toEqual([{
      args: { config: expect.objectContaining({ ...initial, enabled: true }), defaultPassword: null },
    }]);
  });

  it("does not write defaults if retrying the saved config read fails", async () => {
    const { h, q, persisted } = await setup({ base_url: "https://netbox.example.com" }, true);
    const initial = structuredClone(persisted());
    h.ipc.mockImpl("netbox_get_config", () => { throw new Error("keyring unavailable"); });
    q<HTMLInputElement>("#netbox-enabled").click();

    await vi.waitFor(() => expect(q<HTMLInputElement>("#netbox-enabled").checked).toBe(false));
    expect(h.ipc.calls("netbox_save_config")).toHaveLength(0);
    expect(persisted()).toEqual(initial);
    expect(q<HTMLElement>(".netbox-body").classList.contains("netbox-body-disabled")).toBe(true);
  });

  it("ignores an older failure while the newest toggle save is pending", async () => {
    const { h, screen, q, persisted } = await setup();
    const pending = Array.from({ length: 3 }, () => {
      let resolve!: () => void;
      let reject!: (error: Error) => void;
      const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
      return { promise, resolve, reject };
    });
    let index = 0;
    const settled = vi.fn();
    h.ipc.mockImpl("netbox_save_config", async (args) => {
      try {
        await pending[index++].promise;
      } finally {
        settled();
      }
      Object.assign(persisted(), structuredClone(args.config as NetBoxConfig));
      return structuredClone(persisted());
    });
    const onTreeChanged = vi.fn();
    screen.onTreeChanged = onTreeChanged;
    const toggle = q<HTMLInputElement>("#netbox-enabled");
    toggle.click();
    toggle.click();
    toggle.click();
    expect(h.ipc.calls("netbox_save_config")).toHaveLength(3);

    pending[1].resolve();
    await vi.waitFor(() => expect(settled).toHaveBeenCalledTimes(1));
    pending[0].reject(new Error("older save failed"));
    await vi.waitFor(() => expect(settled).toHaveBeenCalledTimes(2));
    expect(toggle.checked).toBe(true);
    expect(q<HTMLElement>(".netbox-body").classList.contains("netbox-body-disabled")).toBe(false);
    pending[2].resolve();

    await vi.waitFor(() => expect(onTreeChanged).toHaveBeenCalledOnce());
    expect(persisted().enabled).toBe(true);
    expect(toggle.checked).toBe(true);
    expect(q<HTMLElement>(".netbox-body").classList.contains("netbox-body-disabled")).toBe(false);
    expect(h.ipc.calls("netbox_get_config")).toHaveLength(1);
  });

  it.each([false, true])("reconciles a committed toggle save that rejects (initially %s)", async (enabled) => {
    const { h, screen, q, persisted } = await setup({ enabled });
    h.ipc.mockImpl("netbox_save_config", (args) => {
      Object.assign(persisted(), structuredClone(args.config as NetBoxConfig));
      throw new Error("keyring cleanup failed");
    });
    const onTreeChanged = vi.fn();
    screen.onTreeChanged = onTreeChanged;
    q<HTMLInputElement>("#netbox-enabled").click();

    await vi.waitFor(() => expect(onTreeChanged).toHaveBeenCalledOnce());
    expect(h.ipc.calls("netbox_get_config")).toHaveLength(2);
    expect(persisted().enabled).toBe(!enabled);
    expect(q<HTMLInputElement>("#netbox-enabled").checked).toBe(!enabled);
    expect(q<HTMLElement>(".netbox-body").classList.contains("netbox-body-disabled")).toBe(enabled);
  });
});

describe("SettingsScreen — stale async page loads", () => {
  it("keeps rail focus when an obsolete auth load resolves after switching pages", async () => {
    const h = createHarness();
    let resolveProviders!: (v: unknown[]) => void;
    h.ipc.mock("get_app_config", h.fixtures.appConfig());
    h.ipc.mock("get_session_log_dir", "");
    h.ipc.mockImpl("list_providers", () => new Promise<unknown[]>((res) => (resolveProviders = res)));
    h.ipc.mock("get_provider_state", { enabled: false, has_secret: false });
    const container = h.mount();
    const screen = new SettingsScreen();
    await screen.mount(container);

    screen.setItem("auth"); // starts the (pending) provider load
    screen.setItem("general"); // synchronous render — active page is General
    const railBtn = container.querySelector<HTMLButtonElement>(
      '.settings-nav-item[data-item-id="general"]',
    );
    railBtn?.focus();
    expect(document.activeElement).toBe(railBtn);

    // The auth load resolves after the switch — its render must be dropped,
    // or the DOM rebuild steals focus from the rail (PR #46 review).
    resolveProviders([]);
    await new Promise((r) => setTimeout(r, 0));

    expect(document.activeElement).toBe(railBtn);
    expect(container.querySelector(".settings-nav-item.active")?.getAttribute("data-item-id")).toBe("general");
  });
});

describe("SettingsScreen — initial page (#259)", () => {
  async function mountFresh() {
    const h = createHarness();
    h.ipc.mock("get_app_config", h.fixtures.appConfig());
    h.ipc.mock("get_session_log_dir", "");
    const container = h.mount();
    const screen = new SettingsScreen();
    await screen.mount(container);
    return { container, screen };
  }

  it("opens on General, not LLM API / KB Import", async () => {
    const { container } = await mountFresh();
    expect(container.querySelector(".settings-nav-item.active")?.getAttribute("data-item-id")).toBe("general");
    expect(container.querySelector("#ts-format")).not.toBeNull();
    expect(container.querySelector("#llm-url")).toBeNull();
  });

  it("renders and highlights the LLM pane when it is selected", async () => {
    const { container, screen } = await mountFresh();
    screen.setItem("llm");
    expect(container.querySelector(".settings-nav-item.active")?.getAttribute("data-item-id")).toBe("llm");
    expect(container.querySelector("#llm-url")).not.toBeNull();
  });
});

describe("SettingsScreen — config save wiring (#148)", () => {
  interface Wire {
    name: string;
    page: "general" | "logging";
    control: string;
    field: keyof AppConfig & string;
    failure: string;
    /** Value handed to ConfigSaver.save. */
    value: unknown;
    command: string;
    args: Record<string, unknown>;
    /** Stored config the rollback would read back. */
    stored: Partial<AppConfig>;
    /** What that stored config renders into the control. */
    rendered: string;
    read: (el: HTMLElement) => string;
    trigger: (container: HTMLElement) => void | Promise<void>;
    /** Dialog plugin answer for the browse buttons. */
    dialog?: { command: string; result: string };
  }

  const SET_COMMANDS = [
    "set_log_level",
    "set_log_max_size",
    "set_max_sessions",
    "set_duplicate_session_policy",
    "set_session_logging",
    "set_session_log_timestamps",
    "set_session_log_dir",
    "set_auto_reconnect",
    "set_ssh_link_handler",
    "set_confirm_ssh_link",
    "set_log_file_path",
  ];

  const selectValue = (el: HTMLElement) => (el as HTMLSelectElement).value;
  const inputValue = (el: HTMLElement) => (el as HTMLInputElement).value;
  const checked = (el: HTMLElement) => String((el as HTMLInputElement).checked);

  function setSelect(container: HTMLElement, selector: string, value: string) {
    const el = container.querySelector<HTMLSelectElement>(selector);
    if (!el) throw new Error(`missing ${selector}`);
    el.value = value;
    el.dispatchEvent(new Event("change"));
  }

  function setText(container: HTMLElement, selector: string, value: string) {
    const el = container.querySelector<HTMLInputElement>(selector);
    if (!el) throw new Error(`missing ${selector}`);
    el.value = value;
    el.dispatchEvent(new Event("change"));
  }

  function clickOn(container: HTMLElement, selector: string) {
    const el = container.querySelector<HTMLElement>(selector);
    if (!el) throw new Error(`missing ${selector}`);
    el.click();
  }

  const WIRES: Wire[] = [
    {
      name: "log level",
      page: "logging",
      control: "#log-level",
      field: "log_level",
      failure: "Failed to save log level",
      value: "debug",
      command: "set_log_level",
      args: { level: "debug" },
      stored: { log_level: "warn" },
      rendered: "warn",
      read: selectValue,
      trigger: (container) => setSelect(container, "#log-level", "debug"),
    },
    {
      name: "log file size",
      page: "logging",
      control: "#log-max-size",
      field: "log_max_size_mb",
      failure: "Failed to save log file size",
      value: 50,
      command: "set_log_max_size",
      args: { maxMb: 50 },
      stored: { log_max_size_mb: 100 },
      rendered: "100",
      read: selectValue,
      trigger: (container) => setSelect(container, "#log-max-size", "50"),
    },
    {
      name: "session limit",
      page: "general",
      control: "#max-sessions",
      field: "max_sessions",
      failure: "Failed to save session limit",
      value: 20,
      command: "set_max_sessions",
      args: { max: 20 },
      stored: { max_sessions: 50 },
      rendered: "50",
      read: selectValue,
      trigger: (container) => setSelect(container, "#max-sessions", "20"),
    },
    {
      name: "duplicate session policy",
      page: "general",
      control: "#duplicate-session-policy",
      field: "duplicate_session_policy",
      failure: "Failed to save duplicate session policy",
      value: "allow",
      command: "set_duplicate_session_policy",
      args: { policy: "allow" },
      stored: { duplicate_session_policy: "focus" },
      rendered: "focus",
      read: selectValue,
      trigger: (container) => setSelect(container, "#duplicate-session-policy", "allow"),
    },
    {
      name: "automatic reconnect",
      page: "general",
      control: "#auto-reconnect",
      field: "auto_reconnect",
      failure: "Failed to save automatic reconnect",
      value: false,
      command: "set_auto_reconnect",
      args: { enabled: false },
      stored: { auto_reconnect: true },
      rendered: "true",
      read: checked,
      trigger: (container) => clickOn(container, "#auto-reconnect"),
    },
    {
      name: "ssh link handler",
      page: "general",
      control: "#ssh-link-handler",
      field: "ssh_link_handler",
      failure: "Failed to save ssh:// link handling",
      value: true,
      command: "set_ssh_link_handler",
      args: { enabled: true },
      stored: { ssh_link_handler: false },
      rendered: "false",
      read: checked,
      trigger: (container) => clickOn(container, "#ssh-link-handler"),
    },
    {
      name: "ssh link confirmation",
      page: "general",
      control: "#confirm-ssh-link",
      field: "confirm_ssh_link",
      failure: "Failed to save ssh:// link confirmation",
      value: false,
      command: "set_confirm_ssh_link",
      args: { enabled: false },
      stored: { confirm_ssh_link: true },
      rendered: "true",
      read: checked,
      trigger: (container) => clickOn(container, "#confirm-ssh-link"),
    },
    {
      name: "session logging",
      page: "logging",
      control: "#session-logging",
      field: "session_logging",
      failure: "Failed to save session logging",
      value: false,
      command: "set_session_logging",
      args: { enabled: false },
      stored: { session_logging: true },
      rendered: "true",
      read: checked,
      trigger: (container) => clickOn(container, "#session-logging"),
    },
    {
      name: "session log timestamps",
      page: "logging",
      control: "#session-log-timestamps",
      field: "session_log_timestamps",
      failure: "Failed to save session log timestamps",
      value: true,
      command: "set_session_log_timestamps",
      args: { enabled: true },
      stored: { session_log_timestamps: false },
      rendered: "false",
      read: checked,
      trigger: (container) => clickOn(container, "#session-log-timestamps"),
    },
    {
      // Typed input is trimmed before it is persisted.
      name: "session log directory",
      page: "logging",
      control: "#session-log-dir",
      field: "session_log_dir",
      failure: "Failed to save session log directory",
      value: "/srv/logs",
      command: "set_session_log_dir",
      args: { dir: "/srv/logs" },
      stored: { session_log_dir: "/var/log/comnd" },
      rendered: "/var/log/comnd",
      read: inputValue,
      trigger: (container) => setText(container, "#session-log-dir", "  /srv/logs  "),
    },
    {
      name: "session log directory reset",
      page: "logging",
      control: "#session-log-dir",
      field: "session_log_dir",
      failure: "Failed to reset session log directory",
      value: null,
      command: "set_session_log_dir",
      args: { dir: null },
      stored: { session_log_dir: "/var/log/comnd" },
      rendered: "/var/log/comnd",
      read: inputValue,
      trigger: (container) => clickOn(container, "#session-log-dir-reset"),
    },
    {
      name: "session log directory browse",
      page: "logging",
      control: "#session-log-dir",
      field: "session_log_dir",
      failure: "Failed to save session log directory",
      value: "/picked/logs",
      command: "set_session_log_dir",
      args: { dir: "/picked/logs" },
      stored: { session_log_dir: "/var/log/comnd" },
      rendered: "/var/log/comnd",
      read: inputValue,
      trigger: (container) => clickOn(container, "#session-log-dir-browse"),
      dialog: { command: "plugin:dialog|open", result: "/picked/logs" },
    },
    {
      name: "log file path",
      page: "logging",
      control: "#log-file-path",
      field: "log_file_path",
      failure: "Failed to save log file path",
      value: "/tmp/comnd.log",
      command: "set_log_file_path",
      args: { path: "/tmp/comnd.log" },
      stored: { log_file_path: "/var/log/comnd.log" },
      rendered: "/var/log/comnd.log",
      read: inputValue,
      trigger: (container) => setText(container, "#log-file-path", "/tmp/comnd.log"),
    },
    {
      name: "log file path reset",
      page: "logging",
      control: "#log-file-path",
      field: "log_file_path",
      failure: "Failed to reset log file path",
      value: null,
      command: "set_log_file_path",
      args: { path: null },
      stored: { log_file_path: "/var/log/comnd.log" },
      rendered: "/var/log/comnd.log",
      read: inputValue,
      trigger: (container) => clickOn(container, "#log-file-reset"),
    },
    {
      name: "log file path browse",
      page: "logging",
      control: "#log-file-path",
      field: "log_file_path",
      failure: "Failed to save log file path",
      value: "/picked/comnd.log",
      command: "set_log_file_path",
      args: { path: "/picked/comnd.log" },
      stored: { log_file_path: "/var/log/comnd.log" },
      rendered: "/var/log/comnd.log",
      read: inputValue,
      trigger: (container) => clickOn(container, "#log-file-browse"),
      dialog: { command: "plugin:dialog|save", result: "/picked/comnd.log" },
    },
  ];

  async function render(wire: Wire) {
    const h = createHarness();
    h.ipc.mock("get_app_config", h.fixtures.appConfig());
    h.ipc.mock("get_session_log_dir", "");
    for (const command of SET_COMMANDS) h.ipc.mock(command, undefined);
    if (wire.dialog) h.ipc.mock(wire.dialog.command, wire.dialog.result);
    const container = h.mount();
    const screen = new SettingsScreen();
    await screen.mount(container);
    screen.setItem(wire.page);
    return { h, container, screen };
  }

  it.each(WIRES)("routes $name through exactly one descriptor", async (wire) => {
    const { h, container, screen } = await render(wire);
    const saved: { descriptor: ConfigSaveDescriptor<HTMLElement>; value: unknown }[] = [];
    vi.spyOn(screen.saver, "save").mockImplementation(async (descriptor, value) => {
      saved.push({ descriptor: descriptor as ConfigSaveDescriptor<HTMLElement>, value });
    });

    await wire.trigger(container);
    await vi.waitFor(() => expect(saved).toHaveLength(1));

    const [{ descriptor, value }] = saved;
    expect(descriptor.field).toEqual({ key: wire.field, failure: wire.failure });
    expect(descriptor.control).toBe(container.querySelector(wire.control));
    expect(value).toBe(wire.value);

    // The descriptor's write is the field's own setter, with the value baked in.
    await descriptor.write();
    expect(h.ipc.calls(wire.command)).toEqual([{ args: wire.args }]);

    // Its apply renders the stored config back into that same control.
    descriptor.apply(h.fixtures.appConfig(wire.stored), descriptor.control!);
    expect(wire.read(descriptor.control!)).toBe(wire.rendered);
  });

  it("renders ssh:// link handling off and confirmation on by default", async () => {
    const h = createHarness();
    h.ipc.mock("get_app_config", h.fixtures.appConfig());
    h.ipc.mock("get_session_log_dir", "");
    const container = h.mount();
    const screen = new SettingsScreen();
    await screen.mount(container);
    screen.setItem("general");

    expect(container.querySelector<HTMLInputElement>("#ssh-link-handler")!.checked).toBe(false);
    expect(container.querySelector<HTMLInputElement>("#confirm-ssh-link")!.checked).toBe(true);
  });

  it("describes ssh:// handler scope accurately per platform", () => {
    const mac = sshLinkHandlerHelp("darwin");
    expect(mac).toContain("app bundle");
    expect(mac).toContain("stops Comnd acting");
    expect(mac).not.toContain("unregisters");

    const windows = sshLinkHandlerHelp("windows");
    expect(windows).toContain("unregisters");
    expect(windows).toContain("Windows Settings");

    const linux = sshLinkHandlerHelp("linux");
    expect(linux).toContain("unregisters");
    expect(linux).not.toContain("Windows Settings");
  });

  it("does not save when the browse dialog is dismissed", async () => {
    const wire = WIRES.find((w) => w.name === "log file path browse")!;
    const h = createHarness();
    h.ipc.mock("get_app_config", h.fixtures.appConfig());
    h.ipc.mock("get_session_log_dir", "");
    h.ipc.mock("plugin:dialog|save", null);
    const container = h.mount();
    const screen = new SettingsScreen();
    await screen.mount(container);
    screen.setItem(wire.page);
    const save = vi.spyOn(screen.saver, "save");

    clickOn(container, "#log-file-browse");
    await new Promise((r) => setTimeout(r, 0));
    expect(save).not.toHaveBeenCalled();
  });
});

describe("SettingsScreen — duplicate-session policy freshness", () => {
  it("re-reads the saved policy when another surface persists a remembered choice", async () => {
    const h = createHarness();
    let config = h.fixtures.appConfig({ duplicate_session_policy: "ask" });
    h.ipc.mockImpl("get_app_config", () => config);
    h.ipc.mock("get_session_log_dir", "");
    const container = h.mount();
    const screen = new SettingsScreen();
    await screen.mount(container);
    screen.setItem("general");
    const select = () => container.querySelector<HTMLSelectElement>("#duplicate-session-policy")!;
    expect(select().value).toBe("ask");

    // The connect dialog persists the remembered choice while Settings sits
    // mounted but hidden; the cached snapshot would otherwise show "ask".
    config = h.fixtures.appConfig({ duplicate_session_policy: "allow" });
    await screen.reloadConfig();
    expect(select().value).toBe("allow");
  });

  it("refreshes the cached config after saving the policy from the dropdown", async () => {
    const h = createHarness();
    let config = h.fixtures.appConfig({ duplicate_session_policy: "ask" });
    h.ipc.mockImpl("get_app_config", () => config);
    h.ipc.mock("get_session_log_dir", "");
    h.ipc.mockImpl("set_duplicate_session_policy", (args) => {
      config = h.fixtures.appConfig({
        duplicate_session_policy: (args as { policy: string }).policy,
      });
      return null;
    });
    const container = h.mount();
    const screen = new SettingsScreen();
    await screen.mount(container);
    screen.setItem("general");
    const select = () => container.querySelector<HTMLSelectElement>("#duplicate-session-policy")!;
    expect(select().value).toBe("ask");

    // Without the refresh, the cached snapshot keeps saying "ask" and the
    // dropdown snaps back when the user returns to General.
    select().value = "focus";
    select().dispatchEvent(new Event("change"));
    await new Promise((r) => setTimeout(r, 0));

    screen.setItem("appearance");
    screen.setItem("general");
    expect(select().value).toBe("focus");
  });
});

describe("SettingsScreen — config refresh freshness (#148)", () => {
  it("keeps the newest snapshot when an older refresh resolves last", async () => {
    const h = createHarness();
    let config = h.fixtures.appConfig({ log_level: "info" });
    let holdReads = false;
    const pendingReads: Array<(value: AppConfig) => void> = [];
    h.ipc.mockImpl("get_app_config", () => {
      if (!holdReads) return config;
      return new Promise<AppConfig>((resolve) => pendingReads.push(resolve));
    });
    h.ipc.mock("get_session_log_dir", "");
    h.ipc.mockImpl("set_log_level", (args) => {
      config = h.fixtures.appConfig({ log_level: (args as { level: string }).level });
      return null;
    });
    const container = h.mount();
    const screen = new SettingsScreen();
    await screen.mount(container);
    screen.setItem("logging");
    const select = () => container.querySelector<HTMLSelectElement>("#log-level")!;
    expect(select().value).toBe("info");

    // Hold both post-save refreshes so the older one can land last.
    holdReads = true;
    select().value = "debug";
    select().dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(pendingReads).toHaveLength(1));
    select().value = "warn";
    select().dispatchEvent(new Event("change"));
    await vi.waitFor(() => expect(pendingReads).toHaveLength(2));

    pendingReads[1](h.fixtures.appConfig({ log_level: "warn" }));
    await new Promise((r) => setTimeout(r, 0));
    pendingReads[0](h.fixtures.appConfig({ log_level: "debug" }));
    await new Promise((r) => setTimeout(r, 0));

    screen.setItem("general");
    screen.setItem("logging");
    expect(select().value).toBe("warn");
  });
});

describe("SettingsScreen — version footer (#102)", () => {
  async function mountWithVersion(version?: string | Promise<never>) {
    const h = createHarness();
    h.ipc.mock("get_app_config", h.fixtures.appConfig());
    h.ipc.mock("get_session_log_dir", "");
    if (version !== undefined) {
      if (typeof version === "string") h.ipc.mock("plugin:app|version", version);
      else h.ipc.mockImpl("plugin:app|version", () => version);
    }
    const container = h.mount();
    const screen = new SettingsScreen();
    await screen.mount(container);
    return { h, container, screen };
  }

  it("renders the runtime version as the last child of the rail", async () => {
    const { container } = await mountWithVersion("0.5.0");
    const nav = container.querySelector<HTMLElement>(".settings-nav")!;
    const line = nav.lastElementChild!;

    expect(line.classList.contains("settings-nav-version")).toBe(true);
    expect(line.textContent).toBe("Version v0.5.0");
    // The value comes from the runtime call, not a literal in the markup.
    expect(nav.querySelectorAll(".settings-nav-item")).toHaveLength(9);
  });

  it("keeps the footer non-interactive", async () => {
    const { container } = await mountWithVersion("0.5.0");
    const line = container.querySelector<HTMLElement>(".settings-nav-version")!;

    expect(line.hasAttribute("tabindex")).toBe(false);
    expect(line.getAttribute("role")).toBeNull();
    expect(line.tagName).toBe("SPAN");
  });

  it("omits the footer when the version call rejects", async () => {
    const { container } = await mountWithVersion(Promise.reject(new Error("no app plugin")));
    expect(container.querySelector(".settings-nav-version")).toBeNull();
    expect(container.querySelectorAll(".settings-nav-item")).toHaveLength(9);
  });

  it("omits the footer when the version is empty", async () => {
    const { container } = await mountWithVersion("");
    expect(container.querySelector(".settings-nav-version")).toBeNull();
    expect(container.querySelectorAll(".settings-nav-item")).toHaveLength(9);
  });

  it("leaves the roving tabindex cycling only the nav buttons", async () => {
    const { container } = await mountWithVersion("0.5.0");
    const nav = container.querySelector<HTMLElement>(".settings-nav")!;
    const buttons = nav.querySelectorAll<HTMLButtonElement>(".settings-nav-item");
    const footer = container.querySelector(".settings-nav-version")!;
    buttons[0].focus();

    nav.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    expect(document.activeElement).toBe(buttons[buttons.length - 1]);
    expect(document.activeElement).not.toBe(footer);

    nav.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    expect(document.activeElement).toBe(buttons[0]);
  });

  it("marks only the LLM and Auth pages as beta", async () => {
    const { container } = await mountWithVersion("0.5.0");
    const chipped = Array.from(container.querySelectorAll<HTMLElement>(".settings-nav-item"))
      .filter((btn) => btn.querySelector(".settings-nav-beta") !== null)
      .map((btn) => btn.dataset.itemId);

    expect(chipped).toEqual(["llm", "auth"]);
    // The chip is real text, so the row announces "LLM API / KB Import Beta" —
    // the state is not carried by colour alone (docs/specs/accessibility.md).
    const llm = container.querySelector<HTMLElement>('.settings-nav-item[data-item-id="llm"]')!;
    expect(llm.querySelector(".settings-nav-label")?.textContent).toBe("LLM API / KB Import");
    expect(llm.querySelector(".settings-nav-beta")?.textContent).toBe("Beta");
  });
});

describe("SettingsScreen — setting prose in info tooltips", () => {
  async function mountLogging() {
    const h = createHarness();
    h.ipc.mock("get_app_config", h.fixtures.appConfig());
    h.ipc.mock("get_session_log_dir", "");
    const container = h.mount();
    const screen = new SettingsScreen();
    await screen.mount(container);
    screen.setItem("logging");
    await vi.waitFor(() => expect(container.querySelector("#log-level")).not.toBeNull());
    return { h, container, screen };
  }

  it("renders a setting's detail as a focusable info button, not as text", async () => {
    const { container } = await mountLogging();
    const row = container.querySelector("#log-level")!.closest(".settings-row")!;

    expect(row.querySelector(".settings-row-desc")).toBeNull();
    const info = row.querySelector<HTMLButtonElement>(".settings-info")!;
    expect(info.getAttribute("aria-label")).toContain("Applies immediately");
    expect(info.querySelector(".settings-info-tip")!.textContent).toContain("Applies immediately");
  });

  it("puts the session-log password warning on a warning tooltip", async () => {
    const { container } = await mountLogging();
    const row = container.querySelector("#session-logging")!.closest(".settings-row")!;
    const tips = row.querySelectorAll<HTMLButtonElement>(".settings-info");
    const warn = row.querySelector<HTMLButtonElement>(".settings-info-warn")!;

    expect(container.querySelector(".settings-caution")).toBeNull();
    expect(tips).toHaveLength(1);
    expect(warn.getAttribute("aria-label")).toContain("Keep the log folder private");
    expect(warn.querySelector(".settings-info-tip")!.textContent).toContain("password");
    expect(warn.querySelector("svg")).not.toBeNull();
  });

  it("closes an open tooltip on Escape without moving focus", async () => {
    const { container } = await mountLogging();
    const info = container.querySelector<HTMLButtonElement>(".settings-info")!;
    info.focus();
    expect(document.activeElement).toBe(info);
    expect(info.hasAttribute("data-tip-open")).toBe(true);

    info.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(info.hasAttribute("data-tip-open")).toBe(false);
    expect(document.activeElement).toBe(info);
  });

  it("leaves Escape alone when no tooltip is open", async () => {
    const { container } = await mountLogging();
    const select = container.querySelector<HTMLElement>("#log-level")!;
    select.focus();
    const onDocument = vi.fn();
    document.addEventListener("keydown", onDocument);

    const e = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    select.dispatchEvent(e);
    document.removeEventListener("keydown", onDocument);

    expect(onDocument).toHaveBeenCalledTimes(1);
    expect(e.defaultPrevented).toBe(false);
  });

  it("opens after a hover delay and keeps the bubble open across the pointer gap", async () => {
    const { container } = await mountLogging();
    vi.useFakeTimers();
    try {
      const info = container.querySelector<HTMLButtonElement>(".settings-info")!;
      const tip = info.querySelector(".settings-info-tip")!;
      const outside = container.querySelector(".settings-page")!;
      const open = () => info.hasAttribute("data-tip-open");

      info.dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
      vi.advanceTimersByTime(349);
      expect(open()).toBe(false);
      vi.advanceTimersByTime(1);
      expect(open()).toBe(true);

      // Leaves the icon in the direction of the bubble, landing on nothing.
      info.dispatchEvent(new MouseEvent("pointerout", { bubbles: true, relatedTarget: outside }));
      vi.advanceTimersByTime(100);
      // Pointer arrives on the bubble before the grace period expires.
      tip.dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
      expect(open()).toBe(true);
      vi.advanceTimersByTime(200);
      expect(open()).toBe(true);

      info.dispatchEvent(new MouseEvent("pointerout", { bubbles: true, relatedTarget: outside }));
      vi.advanceTimersByTime(249);
      expect(open()).toBe(true);
      vi.advanceTimersByTime(1);
      expect(open()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a slider readout in step with the applied value", async () => {
    rcEnable();
    const { container, screen } = await mountLogging();
    try {
      screen.setItem("reading-comfort");
      await vi.waitFor(() => expect(container.querySelector("#rc-ui-scale")).not.toBeNull());

      const rowFor = (id: string) => container.querySelector(`#${id}`)!.closest(".settings-row")!;
      const set = (id: string, value: string) => {
        const input = container.querySelector<HTMLInputElement>(`#${id}`)!;
        input.value = value;
        input.dispatchEvent(new Event("input", { bubbles: true }));
      };

      set("rc-ui-scale", "1.25");
      expect(rowFor("rc-ui-scale").querySelector(".settings-row-value")!.textContent).toBe("1.25×");

      set("rc-line-height", "1.6");
      expect(rowFor("rc-line-height").querySelector(".settings-row-value")!.textContent).toBe("1.60");

      set("rc-letter-spacing", "3");
      expect(rowFor("rc-letter-spacing").querySelector(".settings-row-value")!.textContent).toBe("3px");
    } finally {
      rcDisable();
    }
  });
});

describe("SettingsScreen — Terminal pane (#194)", () => {
  async function mountTerminal() {
    clearStorage();
    const h = createHarness();
    h.ipc.mock("get_app_config", h.fixtures.appConfig());
    h.ipc.mock("get_session_log_dir", "");
    const container = h.mount();
    const screen = new SettingsScreen();
    await screen.mount(container);
    screen.setItem("terminal");
    await vi.waitFor(() => expect(container.querySelector("#terminal-scrollback")).not.toBeNull());
    const input = container.querySelector<HTMLInputElement>("#terminal-scrollback")!;
    return { h, container, screen, input };
  }

  const rowFor = (container: HTMLElement) =>
    container.querySelector("#terminal-scrollback")!.closest(".settings-row")!;

  it("renders a labelled range with the persisted scrollback", async () => {
    const { container, input } = await mountTerminal();
    expect(input.type).toBe("range");
    expect(input.min).toBe(String(TERMINAL_SCROLLBACK_MIN));
    expect(input.max).toBe(String(TERMINAL_SCROLLBACK_MAX));
    expect(input.value).toBe(String(TERMINAL_SCROLLBACK_DEFAULT));
    expect(container.querySelector('label[for="terminal-scrollback"]')!.textContent).toBe("Scrollback");
    expect(rowFor(container).querySelector(".settings-row-value")!.textContent)
      .toBe(`${TERMINAL_SCROLLBACK_DEFAULT} lines`);
  });

  it("persists a change and keeps the readout in step", async () => {
    const { container, input } = await mountTerminal();
    input.value = "20000";
    input.dispatchEvent(new Event("input", { bubbles: true }));

    expect(readStorage("comnd-terminal-scrollback")).toBe("20000");
    expect(getTerminalScrollback()).toBe(20_000);
    expect(rowFor(container).querySelector(".settings-row-value")!.textContent).toBe("20000 lines");
  });

  it("is keyboard-operable: focusable, and the input event a range emits updates the preference", async () => {
    const { input } = await mountTerminal();
    input.focus();
    expect(document.activeElement).toBe(input);

    // jsdom does not emulate a range's Arrow-key default, so drive the event
    // the browser emits and assert the same preference path it reaches.
    input.value = "11000";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(getTerminalScrollback()).toBe(11_000);
  });

  it("keeps the Terminal entry in the settings rail", async () => {
    const { container } = await mountTerminal();
    const entry = container.querySelector('.settings-nav-item[data-item-id="terminal"]');
    expect(entry?.textContent).toContain("Terminal");
  });

  it("renders the suggestion box position with the persisted choice", async () => {
    const { container } = await mountTerminal();
    const select = container.querySelector<HTMLSelectElement>("#suggestion-position")!;

    expect(container.querySelector('label[for="suggestion-position"]')!.textContent)
      .toBe("Suggestion box position");
    expect(select.value).toBe("cursor");
    expect([...select.options].map((o) => [o.value, o.textContent]))
      .toEqual([["cursor", "Follow cursor"], ["fixed", "Fixed left"]]);
  });

  it("persists a changed suggestion box position", async () => {
    const { container } = await mountTerminal();
    const select = container.querySelector<HTMLSelectElement>("#suggestion-position")!;

    select.value = "fixed";
    select.dispatchEvent(new Event("change", { bubbles: true }));

    expect(readStorage("comnd-dropdown-position")).toBe("fixed");
    expect(getDropdownPosition()).toBe("fixed");
  });
});
