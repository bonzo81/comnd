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
  ghostText: boolean;
  autoCopy: boolean;
  highlight: boolean;
  /** False when the active host has no highlighter profile: the row is disabled. */
  highlightAvailable: boolean;
  theme: TerminalTheme;
}

/** Why the output-highlighting row is off limits, surfaced in its tooltip. */
const UNAVAILABLE_HINT = "This host has no highlighter profile, so there is nothing to colour.";

/** Order of the toggle rows, below the two action rows and the divider. */
const TOGGLE_ROWS: Array<[control: string, label: string]> = [
  ["timestamps", "Line timestamps"],
  ["suggestions", "Command suggestions"],
  ["ghost-text", "Inline ghost text"],
  ["auto-copy", "Auto-copy on selection"],
  ["highlight", "Output highlighting"],
];

/**
 * The fuller description each row's (i) tip carries — the same relationship a
 * Settings row has between its label and its info tooltip.
 */
const ROW_DESCRIPTIONS: Record<string, string> = {
  theme: "Cycle the terminal colour scheme.",
  timestamps: "Show when each line of output arrived, in a gutter beside the terminal.",
  suggestions: "Suggest commands from the knowledge base for this platform as you type.",
  "ghost-text": "Show the top command match inline, after the cursor, as you type.",
  "auto-copy": "Copy the selection to the clipboard as soon as it is made.",
  highlight: "Colour errors, warnings and key values as output arrives.",
};

/** The glyph each row leads with — the same icons the collapsed toolbar used. */
const ROW_ICONS: Record<string, string> = {
  search: icons.search,
  theme: icons.sun,
  timestamps: icons.clock,
  suggestions: icons.lightbulb,
  "ghost-text": icons.type,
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

/**
 * The control at the right edge, in the slot a Settings row gives its switch.
 * It is the row's control icon, and it paints itself active or idle from the
 * row's aria-checked — the icon *is* the toggle, so no separate switch sits
 * beside it. Decorative: the row is the click and focus target.
 */
function controlSpan(html: string): HTMLSpanElement {
  const control = document.createElement("span");
  control.className = "ctx-control";
  control.setAttribute("aria-hidden", "true");
  control.innerHTML = html;
  return control;
}

/** The row's name, painted inline like a Settings row's label. */
function labelSpan(text: string): HTMLSpanElement {
  const label = document.createElement("span");
  label.className = "ctx-label";
  label.textContent = text;
  return label;
}

/**
 * The Settings page's info affordance: a small glyph whose tooltip carries the
 * fuller description. Decorative for assistive technology — the row's
 * accessible name already carries the same words — and it opens the same way,
 * through a `data-tip-open` attribute the controller below sets.
 */
function infoSpan(description: string): HTMLSpanElement {
  const info = document.createElement("span");
  info.className = "ctx-info settings-info";
  info.setAttribute("aria-hidden", "true");
  info.innerHTML = icons.info;
  const tip = document.createElement("span");
  tip.className = "ctx-tip settings-info-tip";
  tip.setAttribute("aria-hidden", "true");
  tip.textContent = description;
  info.appendChild(tip);
  return info;
}

const OPEN_DELAY_MS = 350;
const CLOSE_GRACE_MS = 250;

/**
 * Open and close the row tooltips. Attribute-driven rather than `:hover` so a
 * bubble can be dismissed: Escape closes the tip and stops there, instead of
 * also closing the menu. The delay and grace period are the Settings page's.
 */
function bindInfoTips(menu: HTMLElement): void {
  let openTimer: number | undefined;
  let closeTimer: number | undefined;

  const closeAll = () => {
    menu.querySelectorAll<HTMLElement>(".ctx-info[data-tip-open]").forEach((el) => {
      el.removeAttribute("data-tip-open");
    });
  };
  const infoFor = (target: EventTarget | null) =>
    target instanceof Element ? target.closest<HTMLElement>(".ctx-info") : null;

  menu.addEventListener("pointerover", (e) => {
    const info = infoFor(e.target);
    if (!info) return;
    window.clearTimeout(openTimer);
    window.clearTimeout(closeTimer);
    openTimer = window.setTimeout(() => {
      closeAll();
      info.setAttribute("data-tip-open", "");
    }, OPEN_DELAY_MS);
  });

  menu.addEventListener("pointerout", (e) => {
    const info = infoFor(e.target);
    if (!info) return;
    window.clearTimeout(openTimer);
    const next = (e as PointerEvent).relatedTarget;
    if (next instanceof Node && info.contains(next)) return;
    closeTimer = window.setTimeout(() => info.removeAttribute("data-tip-open"), CLOSE_GRACE_MS);
  });

  menu.addEventListener(
    "keydown",
    (e) => {
      if (e.key !== "Escape") return;
      if (!menu.querySelector(".ctx-info[data-tip-open]")) return;
      e.preventDefault();
      e.stopPropagation();
      closeAll();
    },
    true,
  );

  // Touch and pointer-less use: a click opens the tip. The menu's own click
  // handler skips clicks that land on the info glyph, so this cannot toggle the
  // row underneath.
  menu.addEventListener("click", (e) => {
    const info = infoFor(e.target);
    if (!info) return;
    const wasOpen = info.hasAttribute("data-tip-open");
    closeAll();
    if (!wasOpen) info.setAttribute("data-tip-open", "");
  });
}

/**
 * Build the menu shell. The caller owns placement, the click handler and the
 * ARIA menu wiring, so this only produces the rows in their rest state.
 *
 * Row anatomy: name, the (i) description tip, then the control glyph at the
 * right edge — the slot a Settings row gives its switch, holding that row's
 * icon instead.
 */
export function buildControlsMenu(): HTMLElement {
  const menu = document.createElement("div");
  menu.className = "context-menu";
  menu.id = "tv-control-menu";

  // The search field is the first row, not a row that opens one: typing goes
  // straight into the scrollback, and the shortcut lands here with the caret
  // already in place.
  const searchRow = document.createElement("div");
  searchRow.className = "ctx-search-row";
  searchRow.setAttribute("role", "none");

  const glyph = document.createElement("span");
  glyph.className = "ctx-search-icon";
  glyph.setAttribute("aria-hidden", "true");
  glyph.innerHTML = ROW_ICONS.search;

  const field = document.createElement("input");
  field.type = "search";
  field.className = "form-input form-input-sm ctx-search";
  field.placeholder = "Search terminal";
  field.setAttribute("aria-label", "Search terminal");
  field.autocomplete = "off";
  field.spellcheck = false;

  // The glyph and the match count both ride inside the field's own insets, so
  // the box spans the menu's width: the glyph keeps the text clear of it, and
  // the count sits at the right edge.
  const wrap = document.createElement("div");
  wrap.className = "ctx-search-wrap";
  wrap.append(field, glyph);

  const count = document.createElement("span");
  count.className = "ctx-search-count";
  count.setAttribute("aria-live", "polite");
  count.setAttribute("aria-label", "Matches");

  // Stepping between matches, as the old search bar's arrows did. The pair only
  // appears once there is more than one result to step through.
  const nav = document.createElement("span");
  nav.className = "ctx-search-nav";
  nav.hidden = true;
  for (const [step, label, glyph] of [
    ["prev", "Previous match", "↑"],
    ["next", "Next match", "↓"],
  ] as const) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "ctx-search-step";
    button.dataset.step = step;
    button.setAttribute("aria-label", label);
    button.title = label;
    button.textContent = glyph;
    nav.appendChild(button);
  }

  wrap.append(field, glyph, count, nav);
  searchRow.append(wrap);
  menu.appendChild(searchRow);

  // Theme keeps its name and current value on screen: the glyph and the name
  // both change with the theme, so the click confirms itself.
  const theme = document.createElement("div");
  theme.className = "ctx-item";
  theme.dataset.control = "theme";
  theme.setAttribute("role", "menuitem");
  theme.setAttribute("aria-label", "Terminal theme");
  theme.append(
    labelSpan("Terminal theme"),
    infoSpan(ROW_DESCRIPTIONS.theme),
    controlSpan(ROW_ICONS.theme),
  );
  menu.appendChild(theme);

  const divider = document.createElement("div");
  divider.className = "ctx-divider";
  menu.appendChild(divider);

  // Toggles: the name, the description tip, then the control glyph — which is
  // the toggle, painted accent while the setting is on. aria-checked stays the
  // single source of the state.
  for (const [control, label] of TOGGLE_ROWS) {
    const row = document.createElement("div");
    row.className = "ctx-item";
    row.dataset.control = control;
    row.setAttribute("role", "menuitemcheckbox");
    row.setAttribute("aria-label", label);

    row.append(
      labelSpan(label),
      infoSpan(ROW_DESCRIPTIONS[control] ?? label),
      controlSpan(ROW_ICONS[control] ?? ""),
    );
    menu.appendChild(row);
  }

  bindInfoTips(menu);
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

    // A disabled row explains why in its tip, and the reason reaches assistive
    // technology through the row's accessible name.
    const description = ROW_DESCRIPTIONS[control] ?? label;
    const tip = row.querySelector<HTMLElement>(".ctx-tip");
    if (tip) tip.textContent = disabled ? `${description} ${UNAVAILABLE_HINT}` : description;
    row.setAttribute(
      "aria-label",
      disabled ? `${label}. ${description} ${UNAVAILABLE_HINT}` : `${label}. ${description}`,
    );
  };

  const checkedFor: Record<string, boolean> = {
    timestamps: state.timestamps,
    suggestions: state.suggestions,
    "ghost-text": state.ghostText,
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
  const icon = theme.querySelector<HTMLElement>(".ctx-control");
  if (icon) icon.innerHTML = THEME_ICONS[state.theme];
  const label = theme.querySelector<HTMLElement>(".ctx-label");
  if (label) label.textContent = `Terminal theme: ${name}`;
  const tip = theme.querySelector<HTMLElement>(".ctx-tip");
  const description = `${ROW_DESCRIPTIONS.theme} Next: ${next}.`;
  if (tip) tip.textContent = description;
  theme.setAttribute("aria-label", `Terminal theme: ${name}. ${description}`);
}
