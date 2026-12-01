/**
 * KbViewerDialog — mount() behavior.
 * Covers the v0.2.0 production bug where an empty platform list (bundled KB
 * path mismatch) left the "Loading knowledge base…" spinner spinning forever,
 * because both load branches in mount() were skipped without rendering anything.
 */
import { beforeEach, describe, it, expect, vi } from "vitest";
import type { Command } from "../lib/tauri-api";
import { createHarness, type Harness } from "../../tests/harness";
import { KbViewerDialog } from "./kb-viewer-dialog";
import { openUrl } from "../lib/tauri-api";

vi.mock("../lib/tauri-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/tauri-api")>();
  return { ...actual, openUrl: vi.fn() };
});

function platformIndexFixture(referenceUrl = "") {
  return {
    id: "linux-bash",
    name: "Linux (bash)",
    description: "General-purpose Linux shell",
    reference_url: referenceUrl,
    versions: [],
    prompt_patterns: {},
    default_mode: "bash",
  };
}

async function mountViewer(
  h: Harness,
  commands: Command[] | (() => Command[] | Promise<Command[]>),
  referenceUrl = "",
): Promise<HTMLElement> {
  h.ipc.mock("list_kb_platforms", ["linux-bash"]);
  h.ipc.mock("load_platform_index", platformIndexFixture(referenceUrl));
  if (typeof commands === "function") {
    h.ipc.mockImpl("get_all_kb_commands", commands);
  } else {
    h.ipc.mock("get_all_kb_commands", commands);
  }
  // refreshValidation is fire-and-forget from loadPlatform; mock it so the
  // strict harness stays quiet.
  h.ipc.mock("validate_kb", []);
  const el = h.mount();
  await new KbViewerDialog().mount(el);
  return el;
}

function rowFor(el: HTMLElement, name: string): HTMLElement {
  const row = [...el.querySelectorAll<HTMLElement>(".kb-command-item")].find((r) =>
    r.textContent?.includes(name),
  );
  expect(row, `row for "${name}"`).toBeTruthy();
  return row!;
}

describe("KbViewerDialog.mount", () => {
  it("renders an error instead of spinning forever when no platforms exist", async () => {
    const h = createHarness();
    h.ipc.mock("list_kb_platforms", []);
    const el = h.mount();
    await new KbViewerDialog().mount(el);

    expect(el.querySelector(".import-spinner")).toBeNull();
    expect(el.querySelector(".import-error")).not.toBeNull();
    expect(el.textContent).toContain("No knowledge base platforms found");
  });

  it("loads the first platform when a non-empty list is returned", async () => {
    const h = createHarness();
    const el = await mountViewer(h, [h.fixtures.command("ip addr")]);

    expect(el.querySelector(".import-spinner")).toBeNull();
    expect(el.querySelector(".kb-viewer-toolbar")).not.toBeNull();
    expect(el.textContent).toContain("ip addr");
  });
});

describe("KbViewerDialog disabled commands", () => {
  it("keeps a disabled command in its category and renders no Ignored section", async () => {
    const h = createHarness();
    const el = await mountViewer(h, [
      h.fixtures.command("show version", { category: "system" }),
      h.fixtures.command("show ip route", { category: "routing", disabled: true }),
    ]);

    const headers = [...el.querySelectorAll(".kb-category-header")].map((n) => n.textContent ?? "");
    expect(headers.some((t) => t.includes("Ignored"))).toBe(false);
    expect(headers.some((t) => t.startsWith("routing"))).toBe(true);

    const row = rowFor(el, "show ip route");
    expect(row.classList.contains("kb-command-ignored")).toBe(true);
    expect(row.getAttribute("aria-disabled")).toBeNull();
    expect(row.textContent).toContain("disabled from suggestions");
  });

  it("selecting a disabled command shows its details with the disabled banner", async () => {
    const h = createHarness();
    const el = await mountViewer(h, [
      h.fixtures.command("show ip route", { category: "routing", disabled: true }),
    ]);

    rowFor(el, "show ip route").click();

    const detail = el.querySelector("#kb-command-detail")!;
    expect(detail.textContent).toContain("show ip route");
    const banner = detail.querySelector("[role='status']");
    expect(banner).not.toBeNull();
    expect(banner!.textContent).toContain("Disabled from suggestions");
  });

  it("search still finds a disabled command in its category", async () => {
    const h = createHarness();
    const el = await mountViewer(h, [
      h.fixtures.command("show version", { category: "system" }),
      h.fixtures.command("show ip route", { category: "routing", disabled: true }),
    ]);

    const input = el.querySelector<HTMLInputElement>("#kb-search")!;
    input.value = "route";
    input.dispatchEvent(new Event("input"));

    const row = rowFor(el, "show ip route");
    expect(row.classList.contains("kb-command-ignored")).toBe(true);
    expect(el.querySelector(".kb-category-header")?.textContent).toContain("routing");
  });

  it("toggles disable/enable, updates aria-pressed, and keeps selection and scroll", async () => {
    const h = createHarness();
    let commands: Command[] = [h.fixtures.command("show version", { category: "system" })];
    h.ipc.mockImpl("get_all_kb_commands", () => commands);
    h.ipc.mockImpl("disable_kb_command", () => {
      commands = commands.map((c) => ({ ...c, disabled: true }));
    });
    h.ipc.mockImpl("enable_kb_command", () => {
      commands = commands.map((c) => ({ ...c, disabled: false }));
    });
    h.ipc.mock("list_kb_platforms", ["linux-bash"]);
    h.ipc.mock("load_platform_index", platformIndexFixture());
    h.ipc.mock("validate_kb", []);

    const el = h.mount();
    await new KbViewerDialog().mount(el);

    rowFor(el, "show version").click();
    el.querySelector<HTMLElement>(".kb-command-list")!.scrollTop = 42;

    el.querySelector<HTMLButtonElement>("#kb-cmd-ignore-btn")!.click();
    await vi.waitFor(() =>
      expect(h.ipc.calls("disable_kb_command")).toHaveLength(1),
    );
    expect(h.ipc.calls("disable_kb_command")[0].args).toMatchObject({
      platform: "linux-bash",
      commandName: "show version",
    });

    await vi.waitFor(() =>
      expect(el.querySelector("#kb-cmd-ignore-btn")?.getAttribute("aria-pressed")).toBe("true"),
    );
    const toggle = el.querySelector<HTMLButtonElement>("#kb-cmd-ignore-btn")!;
    expect(toggle.getAttribute("aria-label")).toBe("Enable command");
    expect(el.querySelector(".kb-command-selected")?.textContent).toContain("show version");
    expect(el.querySelector<HTMLElement>(".kb-command-list")!.scrollTop).toBe(42);
    expect(el.querySelector("#kb-command-detail [role='status']")).not.toBeNull();

    toggle.click();
    await vi.waitFor(() =>
      expect(h.ipc.calls("enable_kb_command")).toHaveLength(1),
    );
    expect(h.ipc.calls("enable_kb_command")[0].args).toMatchObject({
      platform: "linux-bash",
      commandName: "show version",
    });
    await vi.waitFor(() =>
      expect(el.querySelector("#kb-cmd-ignore-btn")?.getAttribute("aria-pressed")).toBe("false"),
    );
    expect(el.querySelector("#kb-cmd-ignore-btn")?.getAttribute("aria-label")).toBe("Ignore command");
    expect(el.querySelector("#kb-command-detail [role='status']")).toBeNull();
  });

  it("does not steal the selection when another command is picked during the reload", async () => {
    const h = createHarness();
    const alpha = h.fixtures.command("alpha", { category: "routing" });
    const beta = h.fixtures.command("beta", { category: "routing" });
    let commands: Command[] = [alpha, beta];
    let resolveReload: ((value: Command[]) => void) | null = null;
    let fetches = 0;

    const el = await mountViewer(h, () => {
      fetches += 1;
      if (fetches === 1) return commands;
      return new Promise<Command[]>((resolve) => {
        resolveReload = resolve;
      });
    });
    h.ipc.mockImpl("disable_kb_command", () => {
      commands = commands.map((c) => (c.name === "alpha" ? { ...c, disabled: true } : c));
    });

    rowFor(el, "alpha").click();
    el.querySelector<HTMLButtonElement>("#kb-cmd-ignore-btn")!.click();
    await vi.waitFor(() => expect(h.ipc.calls("disable_kb_command")).toHaveLength(1));
    await vi.waitFor(() => expect(resolveReload).not.toBeNull());

    rowFor(el, "beta").click();
    resolveReload!(commands);

    await vi.waitFor(() =>
      expect(rowFor(el, "alpha").classList.contains("kb-command-ignored")).toBe(true),
    );
    expect(el.querySelector(".kb-command-selected")?.textContent).toContain("beta");
  });

  it("keeps an open edit draft when the reload returns", async () => {
    const h = createHarness();
    const alpha = h.fixtures.command("alpha", { category: "routing" });
    const beta = h.fixtures.command("beta", { category: "routing" });
    let commands: Command[] = [alpha, beta];
    let resolveReload: ((value: Command[]) => void) | null = null;
    let fetches = 0;

    const el = await mountViewer(h, () => {
      fetches += 1;
      if (fetches === 1) return commands;
      return new Promise<Command[]>((resolve) => {
        resolveReload = resolve;
      });
    });
    h.ipc.mockImpl("disable_kb_command", () => {
      commands = commands.map((c) => (c.name === "alpha" ? { ...c, disabled: true } : c));
    });

    rowFor(el, "alpha").click();
    el.querySelector<HTMLButtonElement>("#kb-cmd-ignore-btn")!.click();
    await vi.waitFor(() => expect(resolveReload).not.toBeNull());

    rowFor(el, "beta").click();
    expect(el.querySelector(".kb-command-selected")?.textContent).toContain("beta");
    el.querySelector<HTMLButtonElement>("#kb-cmd-edit-btn")!.click();
    expect(el.querySelector(".kb-edit-form")).not.toBeNull();

    resolveReload!(commands);
    await new Promise((r) => setTimeout(r, 0));

    expect(el.querySelector(".kb-edit-form")).not.toBeNull();
    expect(el.querySelector<HTMLInputElement>("#kb-edit-name")?.value).toBe("beta");
  });
});

describe("KbViewerDialog browse pane", () => {
  const numberedCommands = (h: Harness, count: number): Command[] =>
    Array.from({ length: count }, (_, i) =>
      h.fixtures.command(`cmd-${String(i).padStart(2, "0")}`, { category: "net" }));

  beforeEach(() => {
    vi.mocked(openUrl).mockReset().mockResolvedValue(undefined);
  });

  it("keeps the list scroll offset and row focus across a selection", async () => {
    const h = createHarness();
    const el = await mountViewer(h, numberedCommands(h, 40));

    const list = el.querySelector<HTMLElement>(".kb-command-list")!;
    list.scrollTop = 240;
    const row = rowFor(el, "cmd-20");
    row.focus();
    row.click();

    // The render is a full replacement; the offset and focus must survive it.
    const next = el.querySelector<HTMLElement>(".kb-command-list")!;
    expect(next).not.toBe(list);
    expect(next.scrollTop).toBe(240);

    const selected = el.querySelector(".kb-command-selected")!;
    expect(selected.textContent).toContain("cmd-20");
    expect(document.activeElement).toBe(selected);
  });

  it("starts a new search query at the top of the list", async () => {
    const h = createHarness();
    const el = await mountViewer(h, numberedCommands(h, 40));

    el.querySelector<HTMLElement>(".kb-command-list")!.scrollTop = 240;
    const search = el.querySelector<HTMLInputElement>("#kb-search")!;
    search.value = "cmd-1";
    search.dispatchEvent(new Event("input", { bubbles: true }));

    expect(el.querySelector<HTMLElement>(".kb-command-list")!.scrollTop).toBe(0);
  });

  it("reveals a deep-linked selection without resetting the list", async () => {
    const h = createHarness();
    const dialog = new KbViewerDialog();
    const el = h.mount();
    h.ipc.mock("list_kb_platforms", ["linux-bash"]);
    h.ipc.mock("load_platform_index", platformIndexFixture());
    h.ipc.mock("get_all_kb_commands", numberedCommands(h, 40));
    h.ipc.mock("validate_kb", []);
    await dialog.mount(el);

    el.querySelector<HTMLElement>(".kb-command-list")!.scrollTop = 240;

    // jsdom has no layout, so the browser's own reveal is stubbed to observe it.
    const scrollIntoView = vi.fn();
    const proto = Element.prototype as { scrollIntoView?: unknown };
    proto.scrollIntoView = scrollIntoView;
    try {
      expect(dialog.selectCommandByName("cmd-00")).toBe(true);
    } finally {
      Reflect.deleteProperty(proto, "scrollIntoView");
    }

    expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
    expect(el.querySelector<HTMLElement>(".kb-command-list")!.scrollTop).toBe(240);
    expect(el.querySelector(".kb-command-selected")?.textContent).toContain("cmd-00");
  });

  it("opens the platform reference URL from the detail pane", async () => {
    const h = createHarness();
    const el = await mountViewer(h, numberedCommands(h, 3), "https://example.test/linux");

    rowFor(el, "cmd-00").click();
    el.querySelector<HTMLElement>(".cmd-ref-link")!.click();

    expect(openUrl).toHaveBeenCalledWith("https://example.test/linux");
  });

  it("renders no reference link when the platform URL is empty", async () => {
    const h = createHarness();
    const el = await mountViewer(h, numberedCommands(h, 3));

    rowFor(el, "cmd-00").click();

    expect(el.querySelector(".cmd-ref-link")).toBeNull();
  });
});

describe("KbViewerDialog keyboard navigation", () => {
  // jsdom has no layout: offsetParent is always null, which the dialog's
  // "hidden container" guard reads as invisible. Give the container a
  // non-null offsetParent so key handling runs the way it does in the app.
  function makeVisible(el: HTMLElement): void {
    // A detached container must look hidden, so listeners leaked by a failing
    // test stay inert instead of mutating their old list during a later test.
    Object.defineProperty(el, "offsetParent", {
      configurable: true,
      get: () => (el.isConnected ? document.body : null),
    });
  }

  // Net count of document keydown listeners added minus removed, as seen by
  // the dialog. A single listener must survive any number of renders.
  function trackKeydownListeners(): { live(): number; restore(): void } {
    const add = vi.spyOn(document, "addEventListener");
    const remove = vi.spyOn(document, "removeEventListener");
    return {
      live(): number {
        const handlers = new Set<unknown>();
        for (const call of add.mock.calls) if (call[0] === "keydown") handlers.add(call[1]);
        for (const call of remove.mock.calls) if (call[0] === "keydown") handlers.delete(call[1]);
        return handlers.size;
      },
      restore(): void {
        add.mockRestore();
        remove.mockRestore();
      },
    };
  }

  // IPC returns commands sorted by name: apple, mike, yak, zeta.
  // The list renders by category name: alpha (mike, zeta), bravo (apple, yak).
  const crossCategoryCommands = (h: Harness): Command[] => [
    h.fixtures.command("apple", { category: "bravo" }),
    h.fixtures.command("mike", { category: "alpha" }),
    h.fixtures.command("yak", { category: "bravo" }),
    h.fixtures.command("zeta", { category: "alpha" }),
  ];

  function press(key: "ArrowDown" | "ArrowUp"): void {
    document.dispatchEvent(new KeyboardEvent("keydown", { key }));
  }

  function selectedName(el: HTMLElement): string | undefined {
    return el.querySelector(".kb-command-selected .kb-command-name")?.textContent ?? undefined;
  }

  it("steps one row in rendered order across a category boundary", async () => {
    const h = createHarness();
    const el = await mountViewer(h, crossCategoryCommands(h));
    makeVisible(el);

    rowFor(el, "mike").click();
    press("ArrowDown");
    expect(selectedName(el)).toBe("zeta");

    press("ArrowDown");
    expect(selectedName(el)).toBe("apple");

    rowFor(el, "apple").click();
    press("ArrowUp");
    expect(selectedName(el)).toBe("zeta");
  });

  it("keeps one keydown listener and moves exactly 20 steps over 20 ArrowDown presses", async () => {
    const h = createHarness();
    const spies = trackKeydownListeners();
    try {
      const el = await mountViewer(
        h,
        Array.from({ length: 40 }, (_, i) =>
          h.fixtures.command(`cmd-${String(i).padStart(2, "0")}`, { category: "net" })),
      );
      makeVisible(el);
      rowFor(el, "cmd-00").click();

      for (let i = 1; i <= 20; i++) {
        press("ArrowDown");
        expect(spies.live(), `document keydown listeners after press ${i}`).toBe(1);
        expect(selectedName(el), `selection after press ${i}`)
          .toBe(`cmd-${String(i).padStart(2, "0")}`);
      }
    } finally {
      spies.restore();
    }
  });

  it("keeps one step per press after a mouse click selects a row", async () => {
    const h = createHarness();
    const el = await mountViewer(
      h,
      Array.from({ length: 10 }, (_, i) =>
        h.fixtures.command(`cmd-${String(i).padStart(2, "0")}`, { category: "net" })),
    );
    makeVisible(el);

    const row = rowFor(el, "cmd-05");
    row.focus();
    row.click();
    expect(selectedName(el)).toBe("cmd-05");

    press("ArrowDown");
    expect(selectedName(el)).toBe("cmd-06");
  });
});
