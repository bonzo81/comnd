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
  it("builds the four toggle rows as menu items with an icon and the Settings switch", () => {
    const menu = buildControlsMenu();

    expect(menu.id).toBe("tv-control-menu");
    expect(menu.className).toBe("context-menu");

    for (const control of ["timestamps", "suggestions", "auto-copy", "highlight"]) {
      const row = item(menu, control);
      expect(row.getAttribute("role")).toBe("menuitemcheckbox");
      const icon = row.querySelector<HTMLElement>(":scope > .ctx-icon");
      expect(icon).not.toBeNull();
      expect(icon!.getAttribute("aria-hidden")).toBe("true");
      expect(icon!.querySelector("svg")).not.toBeNull();
      expect(row.querySelector(":scope > .ctx-label")?.textContent).toBeTruthy();

      // The state shows as the Settings pill switch, which is decorative: out
      // of the tab order, hidden from assistive tech, and never the click
      // target. The row keeps aria-checked.
      const wrap = row.querySelector<HTMLElement>(":scope > .ctx-switch");
      expect(wrap).not.toBeNull();
      expect(wrap!.getAttribute("aria-hidden")).toBe("true");
      const box = wrap!.querySelector<HTMLInputElement>("input");
      expect(box).not.toBeNull();
      expect(box!.type).toBe("checkbox");
      expect(box!.classList.contains("settings-switch")).toBe(true);
      expect(box!.tabIndex).toBe(-1);
    }
  });

  it("gives each control the icon the collapsed toolbar used", () => {
    const menu = buildControlsMenu();

    for (const control of ["timestamps", "suggestions", "auto-copy", "highlight"]) {
      expect(
        item(menu, control).querySelectorAll(".ctx-icon svg").length,
      ).toBe(1);
    }
  });

  it("keeps theme and search as plain menu items after a divider", () => {
    const menu = buildControlsMenu();

    for (const control of ["theme", "search"]) {
      const row = item(menu, control);
      expect(row.getAttribute("role")).toBe("menuitem");
      expect(row.querySelector(".ctx-icon svg")).not.toBeNull();
      expect(row.querySelector(".ctx-switch")).toBeNull();
    }
    expect(menu.querySelector(".ctx-divider")).not.toBeNull();
  });
});

describe("syncControlsMenu", () => {
  it("paints each toggle row from the state snapshot", () => {
    const menu = buildControlsMenu();
    syncControlsMenu(menu, { ...ALL_OFF, timestamps: true, autoCopy: true }, "theme: dark");

    expect(item(menu, "timestamps").getAttribute("aria-checked")).toBe("true");
    expect(item(menu, "suggestions").getAttribute("aria-checked")).toBe("false");
    expect(item(menu, "auto-copy").getAttribute("aria-checked")).toBe("true");
    expect(item(menu, "highlight").getAttribute("aria-checked")).toBe("false");

    // The decorative switch mirrors the row it sits on.
    const switchOf = (control: string) =>
      item(menu, control).querySelector<HTMLInputElement>(".ctx-switch input")!;
    expect(switchOf("timestamps").checked).toBe(true);
    expect(switchOf("suggestions").checked).toBe(false);
    expect(switchOf("auto-copy").checked).toBe(true);
    expect(switchOf("highlight").checked).toBe(false);
    // The theme line repaints the label only; its icon must survive.
    const theme = item(menu, "theme");
    expect(theme.querySelector(".ctx-label")?.textContent).toBe("theme: dark");
    expect(theme.querySelector(".ctx-icon svg")).not.toBeNull();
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
