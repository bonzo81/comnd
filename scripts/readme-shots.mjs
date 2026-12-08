#!/usr/bin/env node
// README screenshot capture for the hero montage.
//
// One app boot, four captures, four themes:
//   01 terminal + expanded nav, dark
//   02 knowledge-base panel with the `s` suggestions, light
//   03 event explorer with the submitted command selected, Nord
//   04 NetBox device details for a NetBox-sourced host, Solarized Light
//
// The shots are written to tmp/readme-shots and composed into the 2×2 hero
// montage (docs/images/readme-montage.png by default) in the same run. The
// visual baseline remains the nine-shot dark set in
// test/smoke/visual-baseline/; this script exists for the README pictures only.
//
//   npm run readme:shots                       build, capture and compose
//   npm run readme:shots -- --no-build         reuse the current debug build
//   npm run readme:shots -- --out=tmp/shots    choose the shot directory
//   npm run readme:shots -- --no-montage       skip the montage
//   npm run readme:shots -- --montage=x.png    write the montage elsewhere

import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  acceptHostKeyIfNeeded,
  actOn,
  buildApp,
  expandNavGroup,
  invoke,
  pause,
  root,
  runSuite,
  runUnderXvfb,
  sendKeys,
  waitForSelector,
  waitForTerminal,
  WAIT_MS,
} from "../test/smoke/lib/harness.mjs";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const ago = (ms) => new Date(Date.now() - ms).toISOString();

const PREFS = {
  "comnd-theme": "dark",
  "comnd-terminal-theme": "dark",
  "comnd-terminal-font-size": "14",
  "comnd-suggestions": "0",
  "comnd-ghost-text": "0",
  "comnd-timestamps": "0",
  "comnd-timestamps-format": "24h",
  "comnd-auto-copy": "0",
  "comnd-output-highlight": "0",
  "comnd-search-include-tags": "1",
};
const CLEARED_PREFS = [
  "comnd-reading-comfort",
  "comnd.nav.expandedGroups",
  "comnd.nav.collapsed",
];

const THEMES = {
  "01-terminal.png": { app: "dark", terminal: "dark", caption: "Terminal and suggestions" },
  "02-suggestions.png": { app: "light", terminal: "light", caption: "Knowledge base" },
  "03-events.png": { app: "nord", terminal: "dark", caption: "Event explorer" },
  "04-netbox.png": { app: "solarized-light", terminal: "cream", caption: "NetBox device details" },
};

// Anything that must never reach a committed screenshot. Mirrors the visual
// baseline guard; the captures show synthetic hosts only.
const FORBIDDEN_TEXT = [
  "smoke-secret",
  "smoke-legacy-token",
  "BEGIN OPENSSH",
  "PRIVATE KEY",
  "Bearer ",
  process.env.USERNAME || "\u0000",
  process.env.USER || "\u0000",
  "C:\\Users",
  "/home/",
];

function parseArgs(argv) {
  const opts = {
    out: path.join(root, "tmp", "readme-shots"),
    montage: path.join(root, "docs", "images", "readme-montage.png"),
    build: true,
  };
  for (const arg of argv) {
    if (arg === "--no-build") opts.build = false;
    else if (arg === "--no-montage") opts.montage = null;
    else if (arg.startsWith("--out=")) opts.out = arg.slice("--out=".length);
    else if (arg.startsWith("--montage=")) opts.montage = arg.slice("--montage=".length);
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

async function applyPreferences(browser) {
  await browser.execute(
    (prefs, cleared) => {
      for (const key of cleared) localStorage.removeItem(key);
      for (const [key, value] of Object.entries(prefs)) localStorage.setItem(key, value);
    },
    PREFS,
    CLEARED_PREFS,
  );
}

async function enableTerminalEvents(browser) {
  const config = await invoke(browser, "get_app_config");
  await invoke(browser, "set_terminal_events", {
    events: { ...config.terminal_events, enabled: true },
  });
}

/** Two folders, three decorative hosts and the Cisco mock host. */
async function seedHosts(browser, sshPort) {
  const core = await invoke(browser, "save_host_group", {
    id: null,
    name: "Core network",
    parentId: null,
    color: null,
    icon: null,
  });
  const edge = await invoke(browser, "save_host_group", {
    id: null,
    name: "Edge",
    parentId: null,
    color: null,
    icon: null,
  });

  const hosts = [
    { name: "bb-rtr-02", address: "10.20.0.2", platform: "cisco-nxos", group: edge.id, last: ago(3 * DAY + 12 * HOUR) },
    { name: "dc-sw-01", address: "10.20.0.3", platform: "cisco-iosxe", group: core.id, last: ago(2 * HOUR + 30 * 60 * 1000) },
    { name: "edge-fw-01", address: "10.30.0.1", platform: "f5-tmos", group: edge.id, last: ago(12 * DAY + 12 * HOUR) },
  ];
  for (const host of hosts) {
    await invoke(browser, "save_host", {
      host: {
        id: "",
        display_name: host.name,
        hostname: host.address,
        port: 22,
        username: "netops",
        credential: { type: "password" },
        platform: host.platform,
        highlight_profile: "none",
        last_connected: host.last,
        tags: [],
        group_id: host.group,
      },
    });
  }

  // The mock's Cisco persona renders a Router> prompt and IOS-style output.
  const cisco = await invoke(browser, "save_host", {
    host: {
      id: "",
      display_name: "core-rtr-01",
      hostname: "127.0.0.1",
      port: sshPort,
      username: "cisco",
      credential: { type: "secret_ref", provider: "mock", reference: "smoke", label: "Mock host" },
      platform: "cisco-iosxe",
      highlight_profile: "none",
      last_connected: ago(5 * 60 * 1000),
      tags: [],
      group_id: core.id,
    },
  });

  return { coreGroupId: core.id, ciscoHostId: cisco.id };
}

/**
 * Start the SSH mock and the `device-tab` NetBox fixture, then sync the one
 * loopback device the side panel can show. Mirrors the SSH suite's
 * installNetboxTabHost so both suites exercise the same path.
 */
async function installNetboxHost(browser) {
  const sshPort = await invoke(browser, "test_smoke_server", {
    rejectAuth: false,
    muteOutput: false,
  });
  const baseUrl = await invoke(browser, "test_netbox_server");
  await invoke(browser, "test_netbox_set_scenario", { scenario: "device-tab" });
  await invoke(browser, "netbox_save_config", {
    config: {
      enabled: true,
      show_empty_folders: false,
      base_url: baseUrl,
      filters: { status: null, sites: [], roles: [], tags: [] },
      platform_policy: "skip",
      platform_fallback: null,
      platform_overrides: {},
      default_username: "smoke",
      default_port: sshPort,
      default_credential: {
        type: "secret_ref",
        provider: "mock",
        reference: "smoke",
        label: "Smoke test secret",
      },
      allow_invalid_certs: false,
    },
    defaultPassword: null,
  });
  const report = await invoke(browser, "netbox_sync");
  assert.equal(report.fetched, 1, `NetBox fixture: expected one device, got ${JSON.stringify(report)}`);
  await invoke(browser, "touch_host", { id: "netbox:201" });
  return { sshPort };
}

const VIEWPORT = { width: 1280, height: 800 };

async function setViewport(browser) {
  if (typeof browser.setWindowRect === "function") {
    await browser.setWindowRect(0, 0, VIEWPORT.width, VIEWPORT.height);
  } else {
    await browser.setWindowSize(VIEWPORT.width, VIEWPORT.height);
  }
  await pause(250);
  const size = await browser.execute(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
    dpr: window.devicePixelRatio,
  }));
  assert.equal(size.width, VIEWPORT.width, `viewport width is ${size.width}, expected ${VIEWPORT.width}`);
  assert.equal(size.height, VIEWPORT.height, `viewport height is ${size.height}, expected ${VIEWPORT.height}`);
  return size.dpr;
}

async function setTheme(browser, file) {
  const theme = THEMES[file];
  await browser.execute(
    (app, terminal) => {
      localStorage.setItem("comnd-theme", app);
      localStorage.setItem("comnd-terminal-theme", terminal);
      document.documentElement.dataset.theme = app;
      window.dispatchEvent(new CustomEvent("comnd:theme", { detail: app }));
      window.dispatchEvent(new CustomEvent("comnd:terminal-theme", { detail: terminal }));
    },
    theme.app,
    theme.terminal,
  );
  await pause(400);
}

/** Kill CSS animation and park the pointer so a capture is stable. */
async function freeze(browser) {
  await browser.execute(() => {
    if (document.getElementById("comnd-visual-freeze")) return;
    const style = document.createElement("style");
    style.id = "comnd-visual-freeze";
    style.textContent = "*, *::before, *::after { transition: none !important; animation: none !important; }"
      + " input, textarea { caret-color: transparent !important; }";
    document.head.append(style);
  });
}

function createCapture(browser, outDir, shots) {
  return async function capture(file) {
    const text = await browser.execute(() => document.body.innerText);
    for (const needle of FORBIDDEN_TEXT) {
      assert(
        !text.includes(needle),
        `${file}: rendered text contains ${JSON.stringify(needle)}; refusing to write the shot`,
      );
    }
    await browser.execute(() => {
      if (window.__comndTerminal) window.__comndTerminal.options.cursorBlink = false;
    });
    await pause(120);
    await browser.performActions([{
      type: "pointer",
      id: "readme-pointer",
      parameters: { pointerType: "mouse" },
      actions: [{ type: "pointerMove", duration: 0, origin: "viewport", x: 0, y: 0 }],
    }]);
    await browser.releaseActions();
    await pause(60);
    const buffer = Buffer.from(await browser.takeScreenshot(), "base64");
    writeFileSync(path.join(outDir, file), buffer);
    shots.set(file, buffer);
    console.log(`  ${file}`);
  };
}

/**
 * Compose the 2×2 hero from the four captures in the page itself: an offscreen
 * canvas needs no image library and uses the same PNG encoder the app renders
 * with. The montage is written beside the shots unless a path was given.
 */
async function composeMontage(browser, shots, outPath) {
  const files = Object.keys(THEMES);
  for (const file of files) {
    assert(shots.has(file), `Cannot compose the montage: ${file} was not captured`);
  }
  const layout = {
    width: 2016,
    height: 1408,
    panelWidth: 960,
    panelHeight: 600,
    captionHeight: 56,
    margin: 32,
    gap: 32,
    radius: 8,
    background: "#0d1117",
    cardBackground: "#161b22",
    border: "#30363d",
    captionColor: "#e6edf3",
    captions: files.map((file) => THEMES[file].caption),
  };
  const dataUrl = await browser.execute(async (sources, spec) => {
    await document.fonts.ready;
    // createImageBitmap decodes the PNG bytes directly; an <img> would need a
    // data:/blob: URL, which the app's content security policy need not allow.
    const load = async (base64) => {
      const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
      return createImageBitmap(new Blob([bytes], { type: "image/png" }));
    };
    const images = await Promise.all(sources.map(load));
    const canvas = document.createElement("canvas");
    canvas.width = spec.width;
    canvas.height = spec.height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("2d canvas is unavailable");
    context.fillStyle = spec.background;
    context.fillRect(0, 0, spec.width, spec.height);
    const rounded = (x, y, width, height) => {
      context.beginPath();
      if (context.roundRect) context.roundRect(x, y, width, height, spec.radius);
      else context.rect(x, y, width, height);
    };
    const cellHeight = spec.panelHeight + spec.captionHeight;
    images.forEach((image, index) => {
      const x = spec.margin + (index % 2) * (spec.panelWidth + spec.gap);
      const y = spec.margin + Math.floor(index / 2) * (cellHeight + spec.gap);
      context.save();
      rounded(x, y, spec.panelWidth, cellHeight);
      context.fillStyle = spec.cardBackground;
      context.fill();
      context.clip();
      context.drawImage(image, x, y, spec.panelWidth, spec.panelHeight);
      context.restore();
      context.strokeStyle = spec.border;
      context.lineWidth = 1;
      context.beginPath();
      context.moveTo(x, y + spec.panelHeight + 0.5);
      context.lineTo(x + spec.panelWidth, y + spec.panelHeight + 0.5);
      context.stroke();
      rounded(x + 0.5, y + 0.5, spec.panelWidth - 1, cellHeight - 1);
      context.stroke();
      context.fillStyle = spec.captionColor;
      context.font = "600 22px Inter, system-ui, sans-serif";
      context.textBaseline = "middle";
      context.fillText(spec.captions[index], x + 24, y + spec.panelHeight + spec.captionHeight / 2);
    });
    return canvas.toDataURL("image/png");
  }, files.map((file) => shots.get(file).toString("base64")), layout);

  const prefix = "data:image/png;base64,";
  assert(dataUrl.startsWith(prefix), "the montage did not encode as a PNG");
  writeFileSync(outPath, Buffer.from(dataUrl.slice(prefix.length), "base64"));
  console.log(`  ${path.relative(root, outPath)}  ${layout.width}x${layout.height}`);
}

/** Enable suggestions and ghost text one row at a time through the controls menu. */
async function enableSuggestions(browser) {
  for (const control of ["suggestions", "ghost-text"]) {
    await actOn(browser, ".tv-menu-btn");
    await waitForSelector(
      browser,
      `#tv-control-menu .ctx-item[data-control="${control}"]`,
      "the terminal controls menu did not open",
    );
    const checked = await browser.execute(
      (name) => document.querySelector(`#tv-control-menu .ctx-item[data-control="${name}"]`)
        ?.getAttribute("aria-checked") ?? null,
      control,
    );
    if (checked !== "true") {
      await actOn(browser, `#tv-control-menu .ctx-item[data-control="${control}"]`);
    }
    if (await browser.execute(() => !!document.querySelector("#tv-control-menu"))) {
      await browser.keys("\uE00C");
    }
  }
}

async function waitForConnected(browser, expectedCount = 1) {
  await acceptHostKeyIfNeeded(browser);
  await browser.waitUntil(async () => browser.execute(
    (count) => document.querySelectorAll('.session-tab[data-status="connected"]').length >= count,
    expectedCount,
  ), {
    timeout: 20_000,
    interval: 100,
    timeoutMsg: `SSH connection did not reach the connected state (${expectedCount} tab(s))`,
  });
}

async function expandIfPresent(browser, groupId) {
  const exists = await browser.execute(
    (id) => !!document.querySelector(`.nav-group-row[data-group-id="${id}"]`),
    groupId,
  );
  if (exists) await expandNavGroup(browser, groupId);
}

async function captureAll(browser, outDir, montagePath) {
  const shots = new Map();
  // Events must be on before a command is submitted: TerminalEvents.noteCommand
  // reads the saved config at submit time.
  await enableTerminalEvents(browser);
  await applyPreferences(browser);
  await browser.refresh();
  await waitForSelector(
    browser,
    '.nav-section-header[data-section="connections"]',
    "the app window did not render after reload",
  );

  const { sshPort } = await installNetboxHost(browser);
  const seeded = await seedHosts(browser, sshPort);

  // The nav tree reads the host store once at startup and has no live update
  // for IPC writes, so reload after seeding; the reload also re-applies the
  // saved terminal-event config through the Settings screen's mount.
  await browser.refresh();
  await waitForSelector(browser, ".hs-host-item[data-host-id]", "the seeded hosts did not render");

  await setViewport(browser);
  await freeze(browser);
  const capture = createCapture(browser, outDir, shots);

  await expandNavGroup(browser, seeded.coreGroupId);
  await actOn(browser, `.nav-host-row[data-host-id="${seeded.ciscoHostId}"]`, { action: "dblclick" });
  await waitForConnected(browser);
  await waitForTerminal(browser, "Router>", "the Cisco mock prompt did not appear");
  await sendKeys(browser, "show ip interface brief");
  await sendKeys(browser, "\uE007");
  await waitForTerminal(browser, "10.0.0.1", "the mock command output did not render");

  // The hero terminal shot keeps the nav open and the panel closed, with a
  // partial command so the suggestion dropdown is visible.
  assert.equal(
    await browser.execute(() => document.querySelector("#app")?.classList.contains("nav-collapsed")),
    false,
    "the nav must be expanded for the terminal shot",
  );
  assert.equal(
    await browser.execute(() => {
      const panel = document.querySelector("#tv-sidebar");
      return !!panel && !panel.classList.contains("hidden");
    }),
    false,
    "the side panel must stay closed for the terminal shot",
  );
  await enableSuggestions(browser);
  await sendKeys(browser, "show ip ");
  await browser.waitUntil(async () => browser.execute(() => {
    const dropdown = document.querySelector(".suggestion-dropdown");
    const rows = document.querySelectorAll(".suggestion-dropdown .suggestion-item").length;
    return !!dropdown && getComputedStyle(dropdown).display !== "none" && rows > 0;
  }), { timeout: WAIT_MS, interval: 100, timeoutMsg: "the `show ip ` suggestions did not render" });
  const ghost = await browser.execute(() => {
    const element = document.querySelector(".ghost-text");
    return element && getComputedStyle(element).display !== "none" ? element.textContent : null;
  });
  assert(ghost, "the terminal shot must show ghost text alongside the dropdown");

  await setTheme(browser, "01-terminal.png");
  await capture("01-terminal.png");

  // Leave a clean prompt for the knowledge-base shot.
  await sendKeys(browser, ["\uE009", "u", "\uE000"]);
  await browser.waitUntil(async () => browser.execute(() => {
    const dropdown = document.querySelector(".suggestion-dropdown");
    return !dropdown || getComputedStyle(dropdown).display === "none"
      || dropdown.getClientRects().length === 0;
  }), { timeout: WAIT_MS, interval: 100, timeoutMsg: "the suggestion dropdown did not close after clearing the line" });
  // Ctrl+U is a line edit on the suggestion path; give the prompt detector its
  // idle window before the next shot depends on the mode being known.
  await browser.waitUntil(async () => browser.execute(() => {
    const tab = document.querySelector('.session-tab[data-status="connected"]');
    return (tab?.getAttribute("title") ?? "").includes("User Exec");
  }), { timeout: WAIT_MS, interval: 100, timeoutMsg: "the Cisco prompt mode was not re-detected" });

  // Shots 2–4 give the terminal the full width, so collapse the nav.
  await actOn(browser, "#nav-collapse-btn");
  await browser.waitUntil(async () => browser.execute(() =>
    document.querySelector("#app")?.classList.contains("nav-collapsed")), {
    timeout: WAIT_MS,
    interval: 100,
    timeoutMsg: "the nav did not collapse",
  });

  await actOn(browser, ".tv-panel-btn");
  await browser.waitUntil(async () => browser.execute(() => {
    const panel = document.querySelector("#tv-sidebar");
    return !!panel && panel.getClientRects().length > 0 && !panel.classList.contains("hidden");
  }), { timeout: WAIT_MS, interval: 100, timeoutMsg: "the side panel did not open" });
  await actOn(browser, "#tv-sidebar .sb-toggle-kb");
  await sendKeys(browser, "s");
  await browser.waitUntil(async () => browser.execute(() => {
    const dropdown = document.querySelector(".suggestion-dropdown");
    const content = document.querySelector("#tv-sidebar .sb-content")?.textContent ?? "";
    return !!dropdown && getComputedStyle(dropdown).display !== "none"
      && !content.includes("Select a suggestion") && !content.includes("Start typing");
  }), { timeout: WAIT_MS, interval: 100, timeoutMsg: "the `s` suggestions did not render" });
  await setTheme(browser, "02-suggestions.png");
  await capture("02-suggestions.png");

  // An event item for a submitted command is the "user input" row. Clear the
  // `s` left on the prompt by the previous shot first, or the event text would
  // read `secho`.
  await actOn(browser, "#tv-sidebar .sb-toggle-events");
  await waitForSelector(browser, ".event-panel", "the event panel did not render");
  await sendKeys(browser, ["\uE009", "u", "\uE000"]);
  await sendKeys(browser, "echo event-smoke");
  await sendKeys(browser, "\uE007");
  await browser.waitUntil(async () => browser.execute(() =>
    [...document.querySelectorAll(".event-item-text")]
      .some((item) => item.textContent.includes("echo event-smoke"))), {
    timeout: WAIT_MS,
    interval: 100,
    timeoutMsg: "the submitted command did not become an event",
  });
  await browser.execute(() => {
    const item = [...document.querySelectorAll(".event-item")]
      .find((element) => element.textContent.includes("echo event-smoke"));
    item?.click();
  });
  await browser.waitUntil(async () => browser.execute(() => {
    const selected = document.querySelector(".event-item.selected");
    return !!selected && selected.textContent.includes("echo event-smoke");
  }), { timeout: WAIT_MS, interval: 100, timeoutMsg: "the user-input event did not become active" });
  await setTheme(browser, "03-events.png");
  await capture("03-events.png");

  // NetBox device tab: connect the loopback fixture through the nav tree.
  await actOn(browser, "#nav-reveal-btn");
  await browser.waitUntil(async () => browser.execute(() =>
    !document.querySelector("#app")?.classList.contains("nav-collapsed")), {
    timeout: WAIT_MS,
    interval: 100,
    timeoutMsg: "the nav did not expand",
  });
  await expandIfPresent(browser, "__netbox__");
  await expandIfPresent(browser, "__netbox__:region:emea");
  await expandIfPresent(browser, "__netbox__:site:dc1");
  await expandIfPresent(browser, "__netbox__:loc:rack-1");
  await actOn(browser, '.nav-host-row[data-host-id="netbox:201"]', { action: "dblclick" });
  await waitForConnected(browser, 2);
  await waitForTerminal(browser, "user@host:~$", "the NetBox fixture prompt did not appear");
  await actOn(browser, "#nav-collapse-btn");
  // Every session view stays mounted, so scope the panel controls to the tab
  // whose wrapper is on screen; the first view's sidebar is display:none.
  const visibleView = '.session-tab-wrapper:not([style*="display: none"])';
  await waitForSelector(
    browser,
    `${visibleView} #tv-sidebar .sb-toggle-netbox:not([hidden])`,
    "the NetBox tab did not appear",
    { visible: true },
  );
  await actOn(browser, `${visibleView} #tv-sidebar .sb-toggle-netbox`);
  await browser.waitUntil(async () => browser.execute(() => {
    const name = document.querySelector(".nbd-name")?.textContent ?? "";
    return name === "tab-device" && document.querySelectorAll(".nbd-iface").length === 2;
  }), { timeout: WAIT_MS, interval: 100, timeoutMsg: "the NetBox device summary did not render" });
  await setTheme(browser, "04-netbox.png");
  await capture("04-netbox.png");

  if (montagePath) await composeMontage(browser, shots, montagePath);
}

async function main() {
  if (runUnderXvfb(import.meta.url)) return;
  const opts = parseArgs(process.argv.slice(2));
  if (opts.build) buildApp();
  if (!existsSync(opts.out)) mkdirSync(opts.out, { recursive: true });
  console.log(`Capturing README shots into ${opts.out}`);
  await runSuite([{
    name: "readme-shots",
    run: (browser) => captureAll(browser, opts.out, opts.montage),
  }], {
    env: { COMND_TEST_MOCK_NETBOX_TOKEN: "nbt_smoke.token" },
  });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
