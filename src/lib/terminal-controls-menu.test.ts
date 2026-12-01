import { afterEach, describe, expect, it } from "vitest";
import { buildControlsMenu, syncControlsMenu, type MenuControlState } from "./terminal-controls-menu";

const ALL_OFF: MenuControlState = {
  timestamps: false,
  suggestions: false,
  ghostText: false,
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
  it("puts the search field first, then the theme, then the toggles", () => {
    const menu = buildControlsMenu();

    expect(menu.id).toBe("tv-control-menu");
    expect(menu.className).toBe("context-menu");
    expect(menu.firstElementChild?.className).toBe("ctx-search-row");
    expect(controls(menu)).toEqual([
      "theme",
      "timestamps",
      "suggestions",
      "ghost-text",
      "auto-copy",
      "highlight",
    ]);
    // The divider separates the theme row from the settings rows.
    expect([...menu.children][2].className).toBe("ctx-divider");
  });

  it("builds an empty search field that searches as it is typed", () => {
    const menu = buildControlsMenu();
    const field = menu.querySelector<HTMLInputElement>(".ctx-search");

    expect(field).not.toBeNull();
    expect(field!.type).toBe("search");
    expect(field!.value).toBe("");
    expect(field!.getAttribute("aria-label")).toBe("Search terminal");
    expect(field!.placeholder).toBe("Search terminal");
    // The shared input class carries the styling; the menu only positions it.
    expect(field!.classList.contains("form-input")).toBe(true);
    expect(field!.classList.contains("form-input-sm")).toBe(true);
    // The glyph and the count ride inside the field's insets, so the box spans
    // the menu's width and the text never runs under either.
    const wrap = field!.closest(".ctx-search-wrap");
    expect(wrap).not.toBeNull();
    const glyph = wrap!.querySelector<HTMLElement>(".ctx-search-icon");
    expect(glyph).not.toBeNull();
    expect(glyph!.getAttribute("aria-hidden")).toBe("true");
    // A live region so the count is announced as it changes.
    const count = wrap!.querySelector<HTMLElement>(".ctx-search-count");
    expect(count).not.toBeNull();
    expect(count!.getAttribute("aria-live")).toBe("polite");
    // Step arrows, hidden until more than one match is found.
    const nav = wrap!.querySelector<HTMLElement>(".ctx-search-nav");
    expect(nav).not.toBeNull();
    expect(nav!.hidden).toBe(true);
    const steps = [...nav!.querySelectorAll<HTMLButtonElement>(".ctx-search-step")];
    expect(steps.map((b) => b.dataset.step)).toEqual(["prev", "next"]);
    expect(steps.map((b) => b.getAttribute("aria-label"))).toEqual(["Previous match", "Next match"]);
  });

  it("gives every row a name, an info tip and the control glyph at the right edge", () => {
    const menu = buildControlsMenu();

    const expected: Array<[control: string, label: string]> = [
      ["theme", "Terminal theme"],
      ["timestamps", "Line timestamps"],
      ["suggestions", "Command suggestions"],
      ["ghost-text", "Inline ghost text"],
      ["auto-copy", "Auto-copy on selection"],
      ["highlight", "Output highlighting"],
    ];
    for (const [control, label] of expected) {
      const row = item(menu, control);
      expect(row.querySelector(":scope > .ctx-label")?.textContent).toBe(label);

      const info = row.querySelector<HTMLElement>(":scope > .ctx-info");
      expect(info).not.toBeNull();
      expect(info!.getAttribute("aria-hidden")).toBe("true");
      expect(info!.querySelector("svg")).not.toBeNull();
      const tip = info!.querySelector<HTMLElement>(".settings-info-tip");
      expect(tip).not.toBeNull();
      expect(tip!.textContent!.length).toBeGreaterThan(label.length);

      const controlEl = row.querySelector<HTMLElement>(":scope > .ctx-control");
      expect(controlEl).not.toBeNull();
      expect(controlEl!.getAttribute("aria-hidden")).toBe("true");
      expect(controlEl!.querySelector("svg")).not.toBeNull();
      // The icon in the control slot is the toggle; no switch sits beside it.
      expect(row.querySelector(".settings-switch")).toBeNull();
    }
  });

  it("leaves the tip closed until the info glyph is used", () => {
    const menu = buildControlsMenu();
    const tips = [...menu.querySelectorAll(".settings-info-tip")];
    expect(tips.length).toBe(6);
    for (const tip of tips) expect(tip.closest(".ctx-info")?.hasAttribute("data-tip-open")).toBe(false);
  });

  it("marks the toggle rows as checkbox menu items", () => {
    const menu = buildControlsMenu();
    for (const control of ["timestamps", "suggestions", "ghost-text", "auto-copy", "highlight"]) {
      expect(item(menu, control).getAttribute("role")).toBe("menuitemcheckbox");
    }
    expect(item(menu, "theme").getAttribute("role")).toBe("menuitem");
  });
});

describe("syncControlsMenu", () => {
  it("paints each toggle row from the state snapshot", () => {
    const menu = buildControlsMenu();
    syncControlsMenu(menu, { ...ALL_OFF, timestamps: true, ghostText: true, autoCopy: true });

    expect(item(menu, "timestamps").getAttribute("aria-checked")).toBe("true");
    expect(item(menu, "suggestions").getAttribute("aria-checked")).toBe("false");
    expect(item(menu, "ghost-text").getAttribute("aria-checked")).toBe("true");
    expect(item(menu, "auto-copy").getAttribute("aria-checked")).toBe("true");
    expect(item(menu, "highlight").getAttribute("aria-checked")).toBe("false");
  });

  it("gives inline ghost text a distinct icon from command suggestions", () => {
    const menu = buildControlsMenu();
    const suggestions = item(menu, "suggestions").querySelector(".ctx-control")?.innerHTML;
    const ghost = item(menu, "ghost-text").querySelector(".ctx-control")?.innerHTML;
    expect(ghost).toBeTruthy();
    expect(ghost).not.toBe(suggestions);
  });

  it("keeps the theme name and the control glyph in step with the active theme", () => {
    const menu = buildControlsMenu();

    syncControlsMenu(menu, { ...ALL_OFF, theme: "dark" });
    const theme = item(menu, "theme");
    expect(theme.querySelector(".ctx-label")?.textContent).toBe("Terminal theme: Dark");
    expect(theme.getAttribute("aria-label")).toContain("Next: Warm charcoal");
    expect(theme.querySelector(".settings-info-tip")?.textContent).toContain("Next: Warm charcoal");

    const darkGlyph = theme.querySelector(".ctx-control")?.innerHTML;
    syncControlsMenu(menu, { ...ALL_OFF, theme: "cream" });
    expect(theme.querySelector(".ctx-label")?.textContent).toBe("Terminal theme: Cream");
    expect(theme.querySelector(".settings-info-tip")?.textContent).toContain("Next: Light");
    expect(theme.querySelector(".ctx-control")?.innerHTML).not.toBe(darkGlyph);
  });

  it("leaves an available row enabled and its tip plain", () => {
    const menu = buildControlsMenu();
    syncControlsMenu(menu, { ...ALL_OFF, highlightAvailable: true });

    const row = item(menu, "highlight");
    expect(row.classList.contains("ctx-disabled")).toBe(false);
    expect(row.hasAttribute("aria-disabled")).toBe(false);
    expect(row.querySelector(".settings-info-tip")?.textContent).toBe(
      "Colour errors, warnings and key values as output arrives.",
    );
  });

  it("marks the unavailable highlighting row disabled and clears it again live", () => {
    const menu = buildControlsMenu();
    syncControlsMenu(menu, { ...ALL_OFF, highlightAvailable: false });

    const row = item(menu, "highlight");
    expect(row.classList.contains("ctx-disabled")).toBe(true);
    expect(row.getAttribute("aria-disabled")).toBe("true");
    expect(row.getAttribute("aria-checked")).toBe("false");
    expect(row.querySelector(".settings-info-tip")?.textContent).toContain("no highlighter profile");
    expect(row.getAttribute("aria-label")).toContain("no highlighter profile");
    expect(item(menu, "timestamps").classList.contains("ctx-disabled")).toBe(false);

    syncControlsMenu(menu, { ...ALL_OFF, highlight: true, highlightAvailable: true });
    expect(row.classList.contains("ctx-disabled")).toBe(false);
    expect(row.hasAttribute("aria-disabled")).toBe(false);
    expect(row.getAttribute("aria-checked")).toBe("true");
    expect(row.querySelector(".settings-info-tip")?.textContent).not.toContain("no highlighter profile");
  });
});
