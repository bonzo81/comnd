import { afterEach, describe, expect, it } from "vitest";
import { buildControlsMenu, syncControlsMenu, type MenuControlState } from "./terminal-controls-menu";

const ALL_OFF: MenuControlState = {
  timestamps: false,
  suggestions: false,
  autoCopy: false,
  highlight: false,
  highlightAvailable: true,
  theme: "dark",
};

function item(menu: HTMLElement, control: string): HTMLElement {
  const el = menu.querySelector<HTMLElement>(`.ctx-item[data-control="${control}"]`);
  if (!el) throw new Error(`no item for ${control}`);
  return el;
}

function controls(menu: HTMLElement): string[] {
  return [...menu.querySelectorAll<HTMLElement>(".ctx-item")].map((el) => el.dataset.control ?? "");
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("buildControlsMenu", () => {
  it("puts search first, then the theme, then the toggles", () => {
    const menu = buildControlsMenu();

    expect(menu.id).toBe("tv-control-menu");
    expect(menu.className).toBe("context-menu");
    expect(controls(menu)).toEqual([
      "search",
      "theme",
      "timestamps",
      "suggestions",
      "auto-copy",
      "highlight",
    ]);
    // The divider separates the two action rows from the settings rows.
    const rows = [...menu.children];
    expect(rows[2].className).toBe("ctx-divider");
  });

  it("keeps the row name off screen, in a tooltip and an aria-label", () => {
    const menu = buildControlsMenu();

    const expected: Record<string, string> = {
      search: "Search scrollback",
      timestamps: "Line timestamps",
      suggestions: "Command suggestions",
      "auto-copy": "Auto-copy on selection",
      highlight: "Output highlighting",
    };
    for (const [control, label] of Object.entries(expected)) {
      const row = item(menu, control);
      expect(row.getAttribute("aria-label")).toBe(label);
      const tip = row.querySelector<HTMLElement>(".ctx-tip");
      expect(tip).not.toBeNull();
      expect(tip!.getAttribute("aria-hidden")).toBe("true");
      expect(tip!.textContent).toBe(label);
      // The label is not painted inline on the row itself.
      expect(row.querySelector(":scope > .ctx-label")).toBeNull();
    }
  });

  it("builds the four toggle rows with an icon and the Settings switch", () => {
    const menu = buildControlsMenu();

    for (const control of ["timestamps", "suggestions", "auto-copy", "highlight"]) {
      const row = item(menu, control);
      expect(row.getAttribute("role")).toBe("menuitemcheckbox");
      const icon = row.querySelector<HTMLElement>(":scope > .ctx-icon");
      expect(icon).not.toBeNull();
      expect(icon!.getAttribute("aria-hidden")).toBe("true");
      expect(icon!.querySelector("svg")).not.toBeNull();

      // Decorative switch: out of the tab order, hidden from assistive tech and
      // never the click target. The row keeps aria-checked.
      const wrap = row.querySelector<HTMLElement>(":scope > .ctx-switch");
      expect(wrap).not.toBeNull();
      expect(wrap!.getAttribute("aria-hidden")).toBe("true");
      const box = wrap!.querySelector<HTMLInputElement>("input");
      expect(box!.type).toBe("checkbox");
      expect(box!.classList.contains("settings-switch")).toBe(true);
      expect(box!.tabIndex).toBe(-1);
    }
  });

  it("gives the action rows their glyph and role", () => {
    const menu = buildControlsMenu();

    for (const control of ["search", "theme"]) {
      const row = item(menu, control);
      expect(row.getAttribute("role")).toBe("menuitem");
      expect(row.querySelector(".ctx-icon svg")).not.toBeNull();
      expect(row.querySelector(".ctx-switch")).toBeNull();
    }
  });
});

describe("syncControlsMenu", () => {
  it("paints each toggle row from the state snapshot", () => {
    const menu = buildControlsMenu();
    syncControlsMenu(menu, { ...ALL_OFF, timestamps: true, autoCopy: true });

    expect(item(menu, "timestamps").getAttribute("aria-checked")).toBe("true");
    expect(item(menu, "suggestions").getAttribute("aria-checked")).toBe("false");
    expect(item(menu, "auto-copy").getAttribute("aria-checked")).toBe("true");
    expect(item(menu, "highlight").getAttribute("aria-checked")).toBe("false");

    const switchOf = (control: string) =>
      item(menu, control).querySelector<HTMLInputElement>(".ctx-switch input")!;
    expect(switchOf("timestamps").checked).toBe(true);
    expect(switchOf("suggestions").checked).toBe(false);
    expect(switchOf("auto-copy").checked).toBe(true);
    expect(switchOf("highlight").checked).toBe(false);
  });

  it("keeps the theme name and icon in step with the active theme", () => {
    const menu = buildControlsMenu();

    syncControlsMenu(menu, { ...ALL_OFF, theme: "dark" });
    const theme = item(menu, "theme");
    expect(theme.querySelector(".ctx-label")?.textContent).toBe("Dark");
    expect(theme.getAttribute("aria-label")).toContain("click for Warm charcoal");
    expect(theme.querySelector(".ctx-tip")?.textContent).toContain("click for Warm charcoal");

    syncControlsMenu(menu, { ...ALL_OFF, theme: "cream" });
    expect(theme.querySelector(".ctx-label")?.textContent).toBe("Cream");
    // The glyph follows the theme; it must survive the label repaint.
    expect(theme.querySelector(".ctx-icon svg")).not.toBeNull();
    expect(theme.getAttribute("aria-label")).toContain("click for Light");
  });

  it("leaves an available row enabled and its tooltip plain", () => {
    const menu = buildControlsMenu();
    syncControlsMenu(menu, { ...ALL_OFF, highlightAvailable: true });

    const row = item(menu, "highlight");
    expect(row.classList.contains("ctx-disabled")).toBe(false);
    expect(row.hasAttribute("aria-disabled")).toBe(false);
    expect(row.querySelector(".ctx-tip")?.textContent).toBe("Output highlighting");
  });

  it("marks the unavailable highlighting row disabled and clears it again live", () => {
    const menu = buildControlsMenu();
    syncControlsMenu(menu, { ...ALL_OFF, highlightAvailable: false });

    const row = item(menu, "highlight");
    expect(row.classList.contains("ctx-disabled")).toBe(true);
    expect(row.getAttribute("aria-disabled")).toBe("true");
    expect(row.getAttribute("aria-checked")).toBe("false");
    // The tooltip explains why, and the accessible name carries it too.
    expect(row.querySelector(".ctx-tip")?.textContent).toContain("no highlighter profile");
    expect(row.getAttribute("aria-label")).toContain("no highlighter profile");
    // Disabled is a state of its own: other rows stay live.
    expect(item(menu, "timestamps").classList.contains("ctx-disabled")).toBe(false);

    // A re-sync after the host gains a highlighter must undo every disabled cue.
    syncControlsMenu(menu, { ...ALL_OFF, highlight: true, highlightAvailable: true });
    expect(row.classList.contains("ctx-disabled")).toBe(false);
    expect(row.hasAttribute("aria-disabled")).toBe(false);
    expect(row.getAttribute("aria-checked")).toBe("true");
    expect(row.querySelector(".ctx-tip")?.textContent).toBe("Output highlighting");
  });
});
