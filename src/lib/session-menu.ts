/**
 * Status-bar live-session list — model, markup and keyboard interaction.
 *
 * The status bar's "N sessions" item opens a dropup listing every live
 * session. A device with more than one live session becomes a submenu
 * trigger, labelled the same way the tab bar labels duplicate tabs.
 *
 * The model is pure: main.ts feeds it the tab map and the active id, so the
 * live-only filter, grouping, order and labels are unit-testable without the
 * App class. The DOM half is plain vanilla TypeScript, appended to the body so
 * the status bar's `contentinfo` role and layout are untouched.
 */

import {
  countLiveSessions, isLiveSession, type SessionLifecycle,
} from "./duplicate-session";
import { sessionTabLabels } from "./session-label";
import { connectionLabel } from "./tab-description";

/** The tab facts the list needs, in tab order. */
export interface SessionMenuTab {
  sessionId: number;
  hostId: string;
  displayName: string;
  status: SessionLifecycle;
}

/** One live session row. */
export interface SessionMenuLeaf {
  kind: "session";
  sessionId: number;
  /** Stable pointer for rebuilding the open menu without losing focus. */
  focusKey: string;
  /** Visible text: the tab's label, including ", session 1 of 2". */
  label: string;
  /** The device name without the duplicate suffix (a group's heading). */
  deviceLabel: string;
  /** Connected / Connecting — never a dead state, which is filtered out. */
  stateLabel: string;
  active: boolean;
}

/** A device with more than one live session: a submenu trigger. */
export interface SessionMenuGroup {
  kind: "group";
  hostId: string;
  focusKey: string;
  /** Visible text: the device name. */
  label: string;
  sessions: SessionMenuLeaf[];
  /** True when the active session is one of the nested rows. */
  containsActive: boolean;
}

export type SessionMenuItem = SessionMenuLeaf | SessionMenuGroup;

export interface SessionMenuModel {
  items: SessionMenuItem[];
  /** Live session count — `countLiveSessions` over the same tab list. */
  count: number;
  /** Visible button text: "2 sessions". */
  countLabel: string;
  /**
   * The button's accessible name. It must contain the visible text (WCAG
   * 2.5.3), so assistive technology still finds the button by its label.
   */
  buttonLabel: string;
}

export function sessionCountLabel(count: number): string {
  return `${count} session${count === 1 ? "" : "s"}`;
}

export function sessionMenuButtonLabel(count: number): string {
  return count === 0
    ? `${sessionCountLabel(0)} — no live sessions`
    : `${sessionCountLabel(count)} — open list`;
}

function sessionFocusKey(sessionId: number): string {
  return `session:${sessionId}`;
}

function groupFocusKey(hostId: string): string {
  return `group:${hostId}`;
}

/**
 * Build the list from the tab map. Tabs are already in tab order, and the
 * first live tab to a device decides where its group sits.
 *
 * Labels come from every tab, not just the live ones, so a submenu row reads
 * exactly as the tab bar labels the same session ("session 1 of 2"). Only live
 * sessions are listed and counted.
 */
export function buildSessionMenuModel(
  tabs: readonly SessionMenuTab[],
  activeSessionId: number | null,
): SessionMenuModel {
  const count = countLiveSessions(tabs.map((tab) => tab.status));
  const labels = sessionTabLabels(
    tabs.map((tab) => ({
      sessionId: tab.sessionId,
      hostId: tab.hostId,
      displayName: tab.displayName,
    })),
  );

  const groups = new Map<string, SessionMenuLeaf[]>();
  const order: string[] = [];
  for (const tab of tabs) {
    if (!isLiveSession(tab.status)) continue;
    const naming = labels.get(tab.sessionId);
    const leaf: SessionMenuLeaf = {
      kind: "session",
      sessionId: tab.sessionId,
      focusKey: sessionFocusKey(tab.sessionId),
      label: naming?.accessibleLabel ?? tab.displayName,
      deviceLabel: naming?.label ?? tab.displayName,
      stateLabel: connectionLabel(tab.status),
      active: tab.sessionId === activeSessionId,
    };
    const group = groups.get(tab.hostId);
    if (group) group.push(leaf);
    else {
      groups.set(tab.hostId, [leaf]);
      order.push(tab.hostId);
    }
  }

  const items: SessionMenuItem[] = [];
  for (const hostId of order) {
    const sessions = groups.get(hostId)!;
    if (sessions.length === 1) {
      items.push(sessions[0]);
    } else {
      items.push({
        kind: "group",
        hostId,
        focusKey: groupFocusKey(hostId),
        label: sessions[0].deviceLabel,
        sessions,
        containsActive: sessions.some((session) => session.active),
      });
    }
  }

  return {
    items,
    count,
    countLabel: sessionCountLabel(count),
    buttonLabel: sessionMenuButtonLabel(count),
  };
}

function renderLeaf(session: SessionMenuLeaf): HTMLElement {
  const row = document.createElement("div");
  row.className = "session-menu-item" + (session.active ? " active" : "");
  row.setAttribute("role", "menuitem");
  row.tabIndex = -1;
  row.dataset.sessionId = String(session.sessionId);
  row.dataset.focusKey = session.focusKey;
  if (session.active) row.setAttribute("aria-current", "true");
  row.setAttribute(
    "aria-label",
    `${session.label} — ${session.stateLabel}${session.active ? " — active session" : ""}`,
  );

  if (session.active) {
    const marker = document.createElement("span");
    marker.className = "session-menu-active-dot";
    marker.setAttribute("aria-hidden", "true");
    marker.textContent = "●";
    row.appendChild(marker);
  }

  const label = document.createElement("span");
  label.className = "session-menu-label";
  label.textContent = session.label;
  row.appendChild(label);

  const state = document.createElement("span");
  state.className = "session-menu-state";
  state.textContent = session.stateLabel;
  row.appendChild(state);

  return row;
}

function renderGroup(group: SessionMenuGroup): HTMLElement {
  const wrapper = document.createElement("div");
  wrapper.className = "session-menu-group";
  wrapper.dataset.hostId = group.hostId;

  const trigger = document.createElement("div");
  trigger.className = "session-menu-trigger" + (group.containsActive ? " has-active" : "");
  trigger.setAttribute("role", "menuitem");
  trigger.setAttribute("aria-haspopup", "menu");
  trigger.setAttribute("aria-expanded", "false");
  trigger.tabIndex = -1;
  trigger.dataset.focusKey = group.focusKey;
  trigger.setAttribute(
    "aria-label",
    `${group.label} — ${group.sessions.length} sessions`
      + `${group.containsActive ? " — active session inside" : ""}`,
  );

  const label = document.createElement("span");
  label.className = "session-menu-label";
  label.textContent = group.label;
  trigger.appendChild(label);

  const count = document.createElement("span");
  count.className = "session-menu-state";
  count.textContent = `${group.sessions.length} sessions`;
  trigger.appendChild(count);

  const chevron = document.createElement("span");
  chevron.className = "session-menu-chevron";
  chevron.setAttribute("aria-hidden", "true");
  chevron.textContent = "▸";
  trigger.appendChild(chevron);

  const submenu = document.createElement("div");
  submenu.className = "session-menu-submenu";
  submenu.setAttribute("role", "menu");
  submenu.setAttribute("aria-label", `${group.label} sessions`);
  submenu.hidden = true;
  for (const session of group.sessions) submenu.appendChild(renderLeaf(session));

  wrapper.append(trigger, submenu);
  return wrapper;
}

/** Markup for the whole list. State and focus wiring lives in showSessionMenu. */
export function renderSessionMenu(model: SessionMenuModel): HTMLElement {
  const menu = document.createElement("div");
  menu.className = "session-menu";
  menu.id = "session-menu";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", "Live sessions");
  menu.tabIndex = -1;

  for (const item of model.items) {
    menu.appendChild(item.kind === "session" ? renderLeaf(item) : renderGroup(item));
  }
  return menu;
}

export interface SessionMenuOptions {
  model: SessionMenuModel;
  anchor: HTMLElement;
  /** Row to focus on open/rebuild (`data-focus-key`); defaults to the first. */
  focusKey?: string | null;
  onSelect: (sessionId: number) => void;
  onClose: () => void;
}

export interface SessionMenuHandle {
  readonly element: HTMLElement;
  /** Focused row key, so a rebuild can land on the same row. */
  focusedKey(): string | null;
  /** Remove the menu; `restoreFocus` puts focus back on the anchor. */
  close(restoreFocus?: boolean): void;
}

/**
 * Open the list above the status-bar button. Position is anchored to the
 * button and clamped to the viewport the way the Reading Comfort dropup is.
 *
 * Hover and focus both reveal a submenu; the arrow keys, Enter and Escape
 * drive the same menu without a mouse. Nothing claims a key with Ctrl, Meta
 * or Alt held, so Ctrl+W still passes through to the remote shell.
 */
export function showSessionMenu(options: SessionMenuOptions): SessionMenuHandle {
  const { model, anchor, onSelect, onClose } = options;
  const menu = renderSessionMenu(model);
  document.body.appendChild(menu);
  place(menu, anchor);

  let closed = false;
  // Focus normally reveals a submenu. A deliberate collapse that returns
  // focus to the trigger (Left, or a second click) must not undo itself.
  const suppressFocusOpen = new WeakSet<HTMLElement>();

  const topItems = (): HTMLElement[] => {
    const items: HTMLElement[] = [];
    for (const child of Array.from(menu.children)) {
      if (child.classList.contains("session-menu-group")) {
        const trigger = child.querySelector<HTMLElement>(".session-menu-trigger");
        if (trigger) items.push(trigger);
      } else if (child.classList.contains("session-menu-item")) {
        items.push(child as HTMLElement);
      }
    }
    return items;
  };

  const activeRow = (): HTMLElement | null => {
    const el = document.activeElement;
    return el instanceof HTMLElement && menu.contains(el) ? el : null;
  };

  const levelItems = (row: HTMLElement): HTMLElement[] => {
    const submenu = row.closest<HTMLElement>(".session-menu-submenu");
    if (submenu) return Array.from(submenu.querySelectorAll<HTMLElement>(".session-menu-item"));
    return topItems();
  };

  const collapse = (trigger: HTMLElement | null | undefined): void => {
    if (!trigger) return;
    const submenu = trigger
      .closest<HTMLElement>(".session-menu-group")
      ?.querySelector<HTMLElement>(".session-menu-submenu");
    if (submenu) submenu.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
  };

  const collapseOthers = (keep: HTMLElement): void => {
    for (const other of Array.from(menu.querySelectorAll<HTMLElement>(".session-menu-group"))) {
      if (other === keep) continue;
      collapse(other.querySelector<HTMLElement>(".session-menu-trigger"));
    }
  };

  const expand = (trigger: HTMLElement, focusFirst: boolean): void => {
    const wrapper = trigger.closest<HTMLElement>(".session-menu-group");
    const submenu = wrapper?.querySelector<HTMLElement>(".session-menu-submenu");
    if (!wrapper || !submenu) return;
    collapseOthers(wrapper);
    submenu.hidden = false;
    trigger.setAttribute("aria-expanded", "true");

    // Flip the submenu to the trigger's left when it would cross the right
    // edge. Position only — the stylesheet owns everything visual.
    submenu.style.left = "";
    submenu.style.right = "";
    const rect = trigger.getBoundingClientRect();
    if (rect.right + submenu.offsetWidth > window.innerWidth - 4) {
      submenu.style.left = "auto";
      submenu.style.right = "100%";
    }

    if (focusFirst) submenu.querySelector<HTMLElement>(".session-menu-item")?.focus();
  };

  const reveal = (row: HTMLElement): void => {
    const submenu = row.closest<HTMLElement>(".session-menu-submenu");
    if (submenu) {
      const trigger = submenu
        .closest<HTMLElement>(".session-menu-group")
        ?.querySelector<HTMLElement>(".session-menu-trigger");
      if (trigger) expand(trigger, false);
    }
    row.focus();
  };

  const activate = (row: HTMLElement): void => {
    const sessionId = Number(row.dataset.sessionId);
    if (!Number.isFinite(sessionId)) return;
    close(false);
    onSelect(sessionId);
  };

  const onClick = (e: MouseEvent): void => {
    const target = e.target as HTMLElement | null;
    if (!target) return;
    const row = target.closest<HTMLElement>(".session-menu-trigger, .session-menu-item");
    if (!row || !menu.contains(row)) return;
    if (row.classList.contains("session-menu-trigger")) {
      const submenu = row
        .closest<HTMLElement>(".session-menu-group")
        ?.querySelector<HTMLElement>(".session-menu-submenu");
      if (submenu?.hidden) expand(row, true);
      else {
        collapse(row);
        if (document.activeElement !== row) suppressFocusOpen.add(row);
        row.focus();
      }
      return;
    }
    activate(row);
  };

  const onHover = (e: MouseEvent): void => {
    const target = e.target as HTMLElement | null;
    const wrapper = target?.closest<HTMLElement>(".session-menu-group");
    if (!wrapper) return;
    const trigger = wrapper.querySelector<HTMLElement>(".session-menu-trigger");
    if (trigger && trigger.getAttribute("aria-expanded") !== "true") expand(trigger, false);
  };

  const onFocusIn = (e: FocusEvent): void => {
    const target = e.target as HTMLElement | null;
    if (!target) return;
    const wrapper = target.closest<HTMLElement>(".session-menu-group");
    if (wrapper) {
      const trigger = wrapper.querySelector<HTMLElement>(".session-menu-trigger");
      if (!trigger) return;
      if (suppressFocusOpen.has(trigger)) {
        suppressFocusOpen.delete(trigger);
        return;
      }
      expand(trigger, false);
      return;
    }
    for (const other of Array.from(menu.querySelectorAll<HTMLElement>(".session-menu-group"))) {
      collapse(other.querySelector<HTMLElement>(".session-menu-trigger"));
    }
  };

  const move = (delta: number): void => {
    const current = activeRow();
    const items = current ? levelItems(current) : topItems();
    if (items.length === 0) return;
    const index = current ? items.indexOf(current) : -1;
    const next = index < 0 ? 0 : (index + delta + items.length) % items.length;
    reveal(items[next]);
  };

  const claim = (e: KeyboardEvent): void => {
    e.preventDefault();
    e.stopPropagation();
  };

  const onKeyDown = (e: KeyboardEvent): void => {
    if (closed || !menu.isConnected) return;
    // Never claim a chord: Ctrl+W is delete-word in the remote shell and must
    // pass through untouched.
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const row = activeRow();

    switch (e.key) {
      case "ArrowDown":
        claim(e);
        move(1);
        break;
      case "ArrowUp":
        claim(e);
        move(-1);
        break;
      case "ArrowRight":
        if (!row) {
          claim(e);
          reveal(topItems()[0]);
        } else if (row.classList.contains("session-menu-trigger")) {
          claim(e);
          expand(row, true);
        }
        break;
      case "ArrowLeft": {
        const submenu = row?.closest<HTMLElement>(".session-menu-submenu");
        if (submenu) {
          claim(e);
          const trigger = submenu
            .closest<HTMLElement>(".session-menu-group")
            ?.querySelector<HTMLElement>(".session-menu-trigger");
          collapse(trigger);
          if (trigger) {
            if (document.activeElement !== trigger) suppressFocusOpen.add(trigger);
            trigger.focus();
          }
        } else if (row?.classList.contains("session-menu-trigger")) {
          claim(e);
          collapse(row);
        }
        break;
      }
      case "Enter":
      case " ":
        if (!row) return;
        claim(e);
        if (row.classList.contains("session-menu-trigger")) expand(row, true);
        else activate(row);
        break;
      case "Escape":
        claim(e);
        close(true);
        break;
      case "Tab":
        claim(e);
        close(true);
        break;
      default:
        break;
    }
  };

  const onMouseDown = (e: MouseEvent): void => {
    const target = e.target as Node | null;
    if (!target) return;
    if (menu.contains(target) || anchor.contains(target)) return;
    close(false);
  };

  function close(restoreFocus = false): void {
    if (closed) return;
    closed = true;
    document.removeEventListener("keydown", onKeyDown, true);
    document.removeEventListener("mousedown", onMouseDown, true);
    menu.removeEventListener("click", onClick);
    menu.removeEventListener("mouseover", onHover);
    menu.removeEventListener("focusin", onFocusIn);
    menu.remove();
    if (restoreFocus && anchor.isConnected) anchor.focus();
    onClose();
  }

  menu.addEventListener("click", onClick);
  menu.addEventListener("mouseover", onHover);
  menu.addEventListener("focusin", onFocusIn);
  document.addEventListener("keydown", onKeyDown, true);
  document.addEventListener("mousedown", onMouseDown, true);

  const initial = options.focusKey
    ? Array.from(menu.querySelectorAll<HTMLElement>("[data-focus-key]"))
      .find((el) => el.dataset.focusKey === options.focusKey)
    : undefined;
  const first = initial ?? topItems()[0];
  if (first) reveal(first);

  return {
    element: menu,
    focusedKey: () => activeRow()?.dataset.focusKey ?? null,
    close: (restoreFocus = false) => close(restoreFocus),
  };
}

/** Anchor above the button, clamped to the viewport like the RC dropup. */
function place(menu: HTMLElement, anchor: HTMLElement): void {
  const rect = anchor.getBoundingClientRect();
  const left = Math.max(4, Math.min(rect.left, window.innerWidth - menu.offsetWidth - 4));
  const top = Math.max(4, rect.top - menu.offsetHeight - 6);
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}
