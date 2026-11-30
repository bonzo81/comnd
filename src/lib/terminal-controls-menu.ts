/**
 * The session tab bar's controls menu — its markup and the paint of its
 * checkbox rows. Kept out of main.ts so the sync, which a shortcut-driven
 * preference change and another tab both rely on, is unit-testable.
 */

import { icons } from "./icons";

/** The terminal-control flags the menu renders as checkbox rows. */
export interface MenuControlFlags {
  timestamps: boolean;
  suggestions: boolean;
  autoCopy: boolean;
  highlight: boolean;
  /** False when the active host has no highlighter profile: the row is disabled. */
  highlightAvailable: boolean;
}

/** Why the output-highlighting row is off limits, surfaced as its tooltip. */
const UNAVAILABLE_HINT = "No output highlighting for this host";

/**
 * Each row leads with the glyph the old terminal toolbar used for the same
 * control, and an on/off control carries the same pill switch the Settings
 * page uses. A tick column was tried first and read as a to-do list, and a
 * whole-row pressed button did not match the rest of the app's settings.
 */
const ROW_ICONS: Record<string, string> = {
  timestamps: icons.clock,
  suggestions: icons.lightbulb,
  "auto-copy": icons.copy,
  highlight: icons.paintbrush,
  theme: icons.sun,
  search: icons.search,
};

/**
 * Build the menu shell. The caller owns placement, the click handler and the
 * ARIA menu wiring, so this only produces the rows in their rest state.
 */
export function buildControlsMenu(): HTMLElement {
  const menu = document.createElement("div");
  menu.className = "context-menu";
  menu.id = "tv-control-menu";

  // Rows stay plain menu items, like every other context menu in the app. The
  // switch is decorative: the row is what is clicked and what holds focus, so
  // aria-checked remains the single source of the state.
  const item = (control: string, label: string, role: "menuitem" | "menuitemcheckbox") => {
    const el = document.createElement("div");
    el.className = "ctx-item";
    el.dataset.control = control;
    el.setAttribute("role", role);

    const icon = document.createElement("span");
    icon.className = "ctx-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.innerHTML = ROW_ICONS[control] ?? "";

    const text = document.createElement("span");
    text.className = "ctx-label";
    text.textContent = label;

    el.append(icon, text);

    if (role === "menuitemcheckbox") {
      const wrap = document.createElement("span");
      wrap.className = "ctx-switch";
      wrap.setAttribute("aria-hidden", "true");
      const box = document.createElement("input");
      box.type = "checkbox";
      box.className = "settings-switch";
      box.tabIndex = -1;
      wrap.appendChild(box);
      el.appendChild(wrap);
    }

    menu.appendChild(el);
    return el;
  };
  const divider = () => {
    const el = document.createElement("div");
    el.className = "ctx-divider";
    menu.appendChild(el);
  };

  item("timestamps", "Line timestamps", "menuitemcheckbox");
  item("suggestions", "Command suggestions", "menuitemcheckbox");
  item("auto-copy", "Auto-copy on selection", "menuitemcheckbox");
  item("highlight", "Output highlighting", "menuitemcheckbox");
  divider();
  item("theme", "Terminal theme", "menuitem");
  item("search", "Search scrollback", "menuitem");

  return menu;
}

/** Paint the open menu from one snapshot of the active session's state. */
export function syncControlsMenu(
  menu: HTMLElement,
  state: MenuControlFlags,
  themeLine: string,
): void {
  const apply = (control: string, checked: boolean, disabled = false, hint?: string) => {
    const item = menu.querySelector<HTMLElement>(`.ctx-item[data-control="${control}"]`);
    if (!item) return;
    item.setAttribute("aria-checked", String(checked));
    item.classList.toggle("ctx-disabled", disabled);
    if (disabled) {
      item.setAttribute("aria-disabled", "true");
    } else {
      item.removeAttribute("aria-disabled");
    }
    if (disabled && hint) item.title = hint;
    else item.removeAttribute("title");
    // The switch mirrors the row: it is decorative, so it follows the checked
    // state but never owns it. The row's own dimming handles the disabled cue.
    const box = item.querySelector<HTMLInputElement>(".ctx-switch input");
    if (box) box.checked = checked;
  };
  apply("timestamps", state.timestamps);
  apply("suggestions", state.suggestions);
  apply("auto-copy", state.autoCopy);
  apply("highlight", state.highlight, !state.highlightAvailable, UNAVAILABLE_HINT);

  const theme = menu.querySelector<HTMLElement>('.ctx-item[data-control="theme"] .ctx-label');
  if (theme) theme.textContent = themeLine;
}
