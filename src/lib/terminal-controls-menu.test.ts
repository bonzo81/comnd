import { afterEach, describe, expect, it } from "vitest";
import { buildControlsMenu, syncControlsMenu, type MenuControlFlags } from "./terminal-controls-menu";

const ALL_OFF: MenuControlFlags = {
  timestamps: false,
  suggestions: false,
  autoCopy: false,
  highlight: false,
  highlightAvailable: true,
};

function item(menu: HTMLElement, control: string): HTMLElement {
  const el = menu.querySelector<HTMLElement>(`.ctx-item[data-control="${control}"]`);
  if (!el) throw new Error(`no item for ${control}`);
  return el;
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("buildControlsMenu", () => {
  it("builds the four checkbox rows with a decorative tick marker plus a label", () => {
    const menu = buildControlsMenu();

    expect(menu.id).toBe("tv-control-menu");
    expect(menu.className).toBe("context-menu");

    for (const control of ["timestamps", "suggestions", "auto-copy", "highlight"]) {
      const row = item(menu, control);
      expect(row.getAttribute("role")).toBe("menuitemcheckbox");
      const check = row.querySelector<HTMLElement>(":scope > .ctx-check");
      expect(check).not.toBeNull();
      expect(check!.getAttribute("aria-hidden")).toBe("true");
      expect(check!.querySelector("svg")).not.toBeNull();
      expect(row.querySelector(":scope > .ctx-label")?.textContent).toBeTruthy();
    }
  });

  it("keeps theme and search as plain menu items after a divider", () => {
    const menu = buildControlsMenu();

    for (const control of ["theme", "search"]) {
      const row = item(menu, control);
      expect(row.getAttribute("role")).toBe("menuitem");
      expect(row.querySelector(".ctx-check")).toBeNull();
    }
    expect(menu.querySelector(".ctx-divider")).not.toBeNull();
  });
});

describe("syncControlsMenu", () => {
  it("paints each checkbox row from the state snapshot", () => {
    const menu = buildControlsMenu();
    syncControlsMenu(menu, { ...ALL_OFF, timestamps: true, autoCopy: true }, "theme: dark");

    expect(item(menu, "timestamps").getAttribute("aria-checked")).toBe("true");
    expect(item(menu, "suggestions").getAttribute("aria-checked")).toBe("false");
    expect(item(menu, "auto-copy").getAttribute("aria-checked")).toBe("true");
    expect(item(menu, "highlight").getAttribute("aria-checked")).toBe("false");
    expect(item(menu, "theme").textContent).toBe("theme: dark");
  });

  it("leaves an available row enabled", () => {
    const menu = buildControlsMenu();
    syncControlsMenu(menu, { ...ALL_OFF, highlightAvailable: true }, "");

    const row = item(menu, "highlight");
    expect(row.classList.contains("ctx-disabled")).toBe(false);
    expect(row.hasAttribute("aria-disabled")).toBe(false);
    expect(row.title).toBe("");
  });

  it("marks the unavailable highlighting row disabled and clears it again live", () => {
    const menu = buildControlsMenu();
    syncControlsMenu(menu, { ...ALL_OFF, highlightAvailable: false }, "");

    const row = item(menu, "highlight");
    expect(row.classList.contains("ctx-disabled")).toBe(true);
    expect(row.getAttribute("aria-disabled")).toBe("true");
    expect(row.getAttribute("aria-checked")).toBe("false");
    expect(row.title).not.toBe("");
    // Disabled is a state of its own: other rows stay live.
    expect(item(menu, "timestamps").classList.contains("ctx-disabled")).toBe(false);

    // A re-sync after the host gains a highlighter must undo every disabled cue.
    syncControlsMenu(menu, { ...ALL_OFF, highlight: true, highlightAvailable: true }, "");
    expect(row.classList.contains("ctx-disabled")).toBe(false);
    expect(row.hasAttribute("aria-disabled")).toBe(false);
    expect(row.title).toBe("");
    expect(row.getAttribute("aria-checked")).toBe("true");
  });
});
