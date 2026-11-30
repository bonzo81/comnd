/**
 * The session tab bar's controls menu — its markup and the paint of its rows.
 * Kept out of main.ts so the sync, which a shortcut-driven preference change
 * and another tab both rely on, is unit-testable.
 *
 * Rows are compact: a glyph, the Settings pill switch for the toggle rows, and
 * the row's name in a hover/focus tooltip. The terminal theme is the one row
 * that keeps visible text, because its icon and name change together.
 */

import { icons } from "./icons";
import { nextTerminalTheme, terminalThemeLabel, type TerminalTheme } from "./theme";

/** The state the menu paints itself from — the control flags plus the theme. */
export interface MenuControlState {
  timestamps: boolean;
  suggestions: boolean;
  autoCopy: boolean;
  highlight: boolean;
  /** False when the active host has no highlighter profile: the row is disabled. */
  highlightAvailable: boolean;
  theme: TerminalTheme;
}

/** Why the output-highlighting row is off limits, surfaced in its tooltip. */
const UNAVAILABLE_HINT = "this host has no highlighter profile";

/** Order of the toggle rows, below the two action rows and the divider. */
const TOGGLE_ROWS: Array<[control: string, label: string]> = [
  ["timestamps", "Line timestamps"],
  ["suggestions", "Command suggestions"],
  ["auto-copy", "Auto-copy on selection"],
  ["highlight", "Output highlighting"],
];

/** The glyph each row leads with — the same icons the collapsed toolbar used. */
const ROW_ICONS: Record<string, string> = {
  search: icons.search,
  theme: icons.sun,
  timestamps: icons.clock,
  suggestions: icons.lightbulb,
  "auto-copy": icons.copy,
  highlight: icons.paintbrush,
};

/** The theme row's glyph follows the theme, so the control reads on sight. */
const THEME_ICONS: Record<TerminalTheme, string> = {
  dark: icons.moon,
  light: icons.sun,
  "warm-charcoal": icons.moonStar,
  cream: icons.sunDim,
};

function iconSpan(html: string): HTMLSpanElement {
  const icon = document.createElement("span");
  icon.className = "ctx-icon";
  icon.setAttribute("aria-hidden", "true");
  icon.innerHTML = html;
  return icon;
}

/** The row's name, shown on hover and on keyboard focus, never inline. */
function tipSpan(text: string): HTMLSpanElement {
  const tip = document.createElement("span");
  tip.className = "ctx-tip";
  tip.setAttribute("aria-hidden", "true");
  tip.textContent = text;
  return tip;
}

/**
 * Build the menu shell. The caller owns placement, the click handler and the
 * ARIA menu wiring, so this only produces the rows in their rest state.
 */
export function buildControlsMenu(): HTMLElement {
  const menu = document.createElement("div");
  menu.className = "context-menu";
  menu.id = "tv-control-menu";

  // Search first: it is the one row that starts something rather than changing
  // a setting, and it is reached most often mid-session.
  const search = document.createElement("div");
  search.className = "ctx-item";
  search.dataset.control = "search";
  search.setAttribute("role", "menuitem");
  search.setAttribute("aria-label", "Search scrollback");
  search.append(iconSpan(ROW_ICONS.search), tipSpan("Search scrollback"));
  menu.appendChild(search);

  // Theme keeps its name on screen: the glyph and the name both change with the
  // theme, so a tooltip-only row would hide the confirmation the click gives.
  const theme = document.createElement("div");
  theme.className = "ctx-item";
  theme.dataset.control = "theme";
  theme.setAttribute("role", "menuitem");
  theme.setAttribute("aria-label", "Terminal theme");
  const themeName = document.createElement("span");
  themeName.className = "ctx-label";
  theme.append(iconSpan(ROW_ICONS.theme), themeName, tipSpan("Terminal theme"));
  menu.appendChild(theme);

  const divider = document.createElement("div");
  divider.className = "ctx-divider";
  menu.appendChild(divider);

  // Toggles: glyph, the Settings pill switch, and the name in the tooltip. The
  // switch is decorative — the row is the menu item, the click target and the
  // focus target, so aria-checked stays the single source of the state.
  for (const [control, label] of TOGGLE_ROWS) {
    const row = document.createElement("div");
    row.className = "ctx-item";
    row.dataset.control = control;
    row.setAttribute("role", "menuitemcheckbox");
    row.setAttribute("aria-label", label);

    const wrap = document.createElement("span");
    wrap.className = "ctx-switch";
    wrap.setAttribute("aria-hidden", "true");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.className = "settings-switch";
    box.tabIndex = -1;
    wrap.appendChild(box);

    row.append(iconSpan(ROW_ICONS[control] ?? ""), tipSpan(label), wrap);
    menu.appendChild(row);
  }

  return menu;
}

/** Paint the open menu from one snapshot of the active session's state. */
export function syncControlsMenu(menu: HTMLElement, state: MenuControlState): void {
  const apply = (control: string, label: string, checked: boolean, disabled = false) => {
    const row = menu.querySelector<HTMLElement>(`.ctx-item[data-control="${control}"]`);
    if (!row) return;

    row.setAttribute("aria-checked", String(checked));
    row.classList.toggle("ctx-disabled", disabled);
    if (disabled) row.setAttribute("aria-disabled", "true");
    else row.removeAttribute("aria-disabled");

    // A disabled row keeps its own name but explains itself: the reason is what
    // a sighted user needs, and the label alone would say nothing new.
    const tip = row.querySelector<HTMLElement>(".ctx-tip");
    if (tip) tip.textContent = disabled ? `${label} — ${UNAVAILABLE_HINT}` : label;
    row.setAttribute("aria-label", disabled ? `${label} — ${UNAVAILABLE_HINT}` : label);

    const box = row.querySelector<HTMLInputElement>(".ctx-switch input");
    if (box) box.checked = checked;
  };

  const checkedFor: Record<string, boolean> = {
    timestamps: state.timestamps,
    suggestions: state.suggestions,
    "auto-copy": state.autoCopy,
    highlight: state.highlight,
  };
  for (const [control, label] of TOGGLE_ROWS) {
    const disabled = control === "highlight" && !state.highlightAvailable;
    apply(control, label, checkedFor[control], disabled);
  }

  const theme = menu.querySelector<HTMLElement>('.ctx-item[data-control="theme"]');
  if (!theme) return;
  const name = terminalThemeLabel(state.theme);
  const next = terminalThemeLabel(nextTerminalTheme(state.theme));
  const icon = theme.querySelector<HTMLElement>(".ctx-icon");
  if (icon) icon.innerHTML = THEME_ICONS[state.theme];
  const label = theme.querySelector<HTMLElement>(".ctx-label");
  if (label) label.textContent = name;
  const tip = theme.querySelector<HTMLElement>(".ctx-tip");
  if (tip) tip.textContent = `Terminal theme — click for ${next}`;
  theme.setAttribute("aria-label", `Terminal theme: ${name} — click for ${next}`);
}
