/**
 * App-wide keyboard shortcuts. The listener stays in the frontend beside the
 * xterm key handler (ADR-002) and calls back into App's view/session seams.
 *
 * Ctrl+W and Escape are fixed semantics, checked around the registry-driven
 * switch exactly where they always were (docs/specs/11).
 */

import type { AppView } from "./app-view";
import { matches } from "./shortcuts";
import { cycleSidePanel } from "./side-panel";
import {
  getTerminalFontSize, setTerminalFontSize, TERMINAL_FONT_DEFAULT,
} from "./terminal-prefs";

export interface GlobalShortcutDeps {
  getView(): AppView;
  getActiveSessionId(): number | null;
  showView(view: AppView): void;
  detachSession(sessionId: number): void;
  closeSessionTab(sessionId: number): void;
  openNewConnection(): void;
  isNavCollapsed(): boolean;
  setNavCollapsed(collapsed: boolean): void;
  focusSearch(): void;
  toggleShortcutsModal(): void;
  /** Test seams; production defaults use the side-panel and font helpers. */
  cycleSidePanel?: () => void;
  getFontSize?: () => number;
  setFontSize?: (px: number) => void;
}

/** Attach the window keydown listener; returns the unbind function. */
export function bindGlobalShortcuts(deps: GlobalShortcutDeps): () => void {
  const cyclePanel = deps.cycleSidePanel ?? cycleSidePanel;
  const getFontSize = deps.getFontSize ?? getTerminalFontSize;
  const setFontSize = deps.setFontSize ?? setTerminalFontSize;

  const onKeyDown = (e: KeyboardEvent): void => {
    const view = deps.getView();
    const activeSessionId = deps.getActiveSessionId();

    // Ctrl+W — MUST pass through to remote. Prevent browser/app close.
    // Never a registry action (AGENTS.md rule 6; spec 11 Fixed table) —
    // the guard stays hardcoded and first so no override can ever
    // swallow the delete-word byte.
    if (e.ctrlKey && !e.shiftKey && e.key === "w") {
      if (view === "terminal") {
        e.preventDefault();
      }
      return;
    }

    // Open / undock / dock the side panel — terminal scope, because the
    // panel belongs to the active session (ADR-013). TerminalView's xterm
    // handler swallows the byte for this combo, so the key never reaches the
    // remote and this listener is its only owner.
    if (
      view === "terminal" && activeSessionId &&
      matches(e, "terminal") === "toggle-side-panel"
    ) {
      e.preventDefault();
      cyclePanel();
      return;
    }

    // Registry-driven actions (docs/specs/11). The cases call the exact
    // code paths the old per-combo if-chains had, preventDefault at the
    // same points included.
    switch (matches(e, "global")) {
      case "toggle-kb": {
        e.preventDefault();
        if (view === "knowledge-base") {
          deps.showView("connections");
        } else {
          // Detach terminal if needed (keep session alive)
          if (view === "terminal" && activeSessionId) {
            deps.detachSession(activeSessionId);
          }
          deps.showView("knowledge-base");
        }
        return;
      }

      // Ctrl+Shift+N — hide/expand the nav column (issue #287).
      case "toggle-nav":
        e.preventDefault();
        deps.setNavCollapsed(!deps.isNavCollapsed());
        return;

      // Ctrl+N — new connection, the same seam as the nav panel's
      // New Connection button (spec 11 "Also decided").
      case "new-connection":
        e.preventDefault();
        deps.showView("connections");
        deps.openNewConnection();
        return;

      // Ctrl+, — open Settings
      case "open-settings":
        e.preventDefault();
        deps.showView("settings");
        return;

      // Ctrl+Shift+W / Ctrl+Shift+Q — close active tab with confirm.
      // Two registry ids, one behaviour: both were promised by the old
      // help modal and stay separately mappable (spec 11 "Also decided").
      case "close-session-tab":
      case "disconnect":
        if (view === "terminal" && activeSessionId) {
          e.preventDefault();
          deps.closeSessionTab(activeSessionId);
        }
        return;

      // Ctrl+= / Ctrl++ — zoom in
      case "font-zoom-in":
        if (view === "terminal" && activeSessionId) {
          e.preventDefault();
          setFontSize(getFontSize() + 2);
        }
        return;

      // Ctrl+- — zoom out
      case "font-zoom-out":
        if (view === "terminal" && activeSessionId) {
          e.preventDefault();
          setFontSize(getFontSize() - 2);
        }
        return;

      // Ctrl+0 — zoom reset
      case "font-zoom-reset":
        if (view === "terminal" && activeSessionId) {
          e.preventDefault();
          setFontSize(TERMINAL_FONT_DEFAULT);
        }
        return;

      // / — focus global search (bareKeyOnly gate lives in the matcher)
      case "focus-search":
        e.preventDefault();
        deps.focusSearch();
        return;

      // ? — toggle shortcuts modal (bareKeyOnly gate lives in the matcher)
      case "shortcuts-modal":
        e.preventDefault();
        deps.toggleShortcutsModal();
        return;
    }

    // Escape — from KB / settings view, return to connections.
    // Open modals handle Escape themselves (modal shell, capture phase).
    // Not a registry action: fixed cascade semantics (spec 11 Fixed table).
    if (e.key === "Escape" && !e.ctrlKey && !e.altKey && !e.metaKey) {
      if (view === "knowledge-base" || view === "settings") {
        e.preventDefault();
        deps.showView("connections");
        return;
      }
    }
  };

  window.addEventListener("keydown", onKeyDown);
  return () => window.removeEventListener("keydown", onKeyDown);
}
