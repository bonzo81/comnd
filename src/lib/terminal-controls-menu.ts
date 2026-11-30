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
 * Build the menu shell. The caller owns placement, the click handler and the
 * ARIA menu wiring, so this only produces the rows in their rest state.
 */
export function buildControlsMenu(): HTMLElement {
  const menu = document.createElement("div");
  menu.className = "context-menu";
  menu.id = "tv-control-menu";

  const item = (control: string, label: string, role: "menuitem" | "menuitemcheckbox") => {
    const el = document.createElement("div");
    el.className = "ctx-item";
    el.dataset.control = control;
    el.setAttribute("role", role);
    if (role === "menuitemcheckbox") {
      // The tick is the visible half of aria-checked. aria-hidden keeps it out
      // of the accessible name, which the label text already carries.
      const check = document.createElement("span");
      check.className = "ctx-check";
      check.setAttribute("aria-hidden", "true");
      check.innerHTML = icons.check;
      const text = document.createElement("span");
      text.className = "ctx-label";
      text.textContent = label;
      el.append(check, text);
    } else {
      el.textContent = label;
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
  };
  apply("timestamps", state.timestamps);
  apply("suggestions", state.suggestions);
  apply("auto-copy", state.autoCopy);
  apply("highlight", state.highlight, !state.highlightAvailable, UNAVAILABLE_HINT);

  const theme = menu.querySelector<HTMLElement>('.ctx-item[data-control="theme"]');
  if (theme) theme.textContent = themeLine;
}
