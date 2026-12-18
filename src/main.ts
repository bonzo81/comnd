import { getCurrentWindow, type CloseRequestedEvent } from "@tauri-apps/api/window";
import { HostScreen } from "./components/host-screen";
import { TerminalView } from "./components/terminal-view";
import { KbScreen } from "./components/kb-screen";
import { NavPanel } from "./components/nav-panel";
import { GlobalSearch } from "./components/global-search";
import { SettingsScreen } from "./components/settings-screen";
import { ReplayScreen } from "./components/replay-screen";
import { Host, getLogLevel, getLogStatus } from "./lib/tauri-api";
import { isNetboxHostId } from "./lib/host-filters";
import { showToast } from "./lib/toast";
import { log, LogLevel, LogTag, setLogLevel } from "./lib/logger";
import { emitTo, listen } from "@tauri-apps/api/event";
import { importJob } from "./lib/import-status";
import { icons } from "./lib/icons";
import {
  checkForUpdatesNow, currentUpdateAction, getUpdateStatus, subscribeUpdates,
} from "./lib/updater";
import { confirmUpdate } from "./lib/update-confirm";
import { escHtml } from "./lib/format";
import { confirmDialog } from "./lib/confirm-dialog";
import { describeWindowClose } from "./lib/window-close";
import { shouldConfirmSessionClose } from "./lib/session-close";
import { openModal, ModalHandle } from "./lib/modal";
import { TabState, activateTab as activateTabState, closeTab as closeTabState } from "./lib/tab-state";
import { mintSessionId } from "./lib/session-id";
import {
  countLiveSessions, isLiveSession, normalizeDuplicateSessionPolicy,
  resolveDuplicateSessionAction, resolveSessionLimit, type DuplicateSessionPolicy,
  type SessionLifecycle,
} from "./lib/duplicate-session";
import { openDuplicateSessionDialog, policyForRememberedChoice } from "./lib/duplicate-session-dialog";
import {
  getAppConfig, getHosts, openUrl, setConfirmSshLink, setDuplicateSessionPolicy,
  takePendingSshLinks, type AppConfig,
} from "./lib/tauri-api";
import { openSshLinkDialog } from "./lib/ssh-link-dialog";
import {
  connectAccountKey, findMatchingHost, formatSshLinkEndpoint, isSameConnectAccount, parseSshLink,
  resolveSshLinkHost, validateSshLinkUsername,
} from "./lib/ssh-link";
import { getTerminalEvents } from "./lib/terminal-event-rules";
import { setSidePanelEventsEnabled } from "./lib/side-panel";
import { getAppTheme, setAppTheme } from "./lib/theme";
import {
  isReadingComfortEnabled, enable as rcEnable, disable as rcDisable,
  update as rcUpdate, resetToPreset as rcReset, getReadingComfortState, RC_PRESET,
  applyReadingComfort,
} from "./lib/reading-comfort";
import { startApp } from "./lib/app-startup";
import {
  applySidePanelAction, closeSidePanel, cycleSidePanel, flushSidePanelWidth,
  getSidePanelState, handlePanelWindowClosed, initSidePanel,
  notifySidePanelSessionsChanged, onSidePanelAction, subscribeSidePanel, toggleSidePanel,
  type SidePanelAction,
} from "./lib/side-panel";
import { resolvePeerHost as matchNetboxPeerHost, type NetBoxPeerSession } from "./lib/netbox-peer";
import { sessionTabLabels } from "./lib/session-label";
import {
  buildSessionMenuModel, showSessionMenu, type SessionMenuHandle, type SessionMenuTab,
} from "./lib/session-menu";
import { getTerminalFontSize, setTerminalFontSize, TERMINAL_FONT_MIN, TERMINAL_FONT_MAX, TERMINAL_FONT_DEFAULT } from "./lib/terminal-prefs";
import {
  ariaKeyShortcuts, formatCombo, getOverrides, initShortcuts, matches, resolvedCombo,
  SECTION_TITLES, SHORTCUT_DEFS, SHORTCUT_SECTIONS,
} from "./lib/shortcuts";
import { initContextMenu, setToggleState } from "./lib/a11y";
import { buildControlsMenu, syncControlsMenu } from "./lib/terminal-controls-menu";
import { tabText } from "./lib/tab-description";
import { readStorage, writeStorage } from "./lib/storage";
import {
  NAV_COLLAPSED_KEY, navCollapsedFromStorage, navCollapsedToStorage,
} from "./lib/nav-collapse";
import "@fontsource/inter/400.css";
import "@fontsource/inter/500.css";
import "@fontsource/inter/600.css";
import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/500.css";
import "@fontsource/jetbrains-mono/600.css";
import "@fontsource/jetbrains-mono/700.css";
import "./styles/main.css";
import "./styles/components/_sftp.css";

// Kick off the JetBrains Mono download at startup. xterm measures char size
// synchronously when a terminal opens; if JBM isn't loaded yet, rows are sized
// to fallback metrics and clip glyphs (see the document.fonts.ready gate in
// terminal-view.ts). Queuing the load here guarantees that gate waits for it.
// No-op where the FontFaceSet API is absent (e.g. jsdom test environment).
document.fonts?.load("14px 'JetBrains Mono'", "W")?.catch(() => {});

// App state
type AppView = "connections" | "terminal" | "knowledge-base" | "replay" | "settings";

interface SessionTab {
  /** Tab key — the SSH session id, not the host id. Two live sessions to the
   *  same host are independent tabs with their own id. */
  sessionId: number;
  host: Host;
  view: TerminalView;
  wrapper: HTMLElement;
}

/**
 * Live-session states for the window-close guard. App registers this once its
 * tab map exists; a close request before then has no sessions to lose.
 */
let sessionStatesForClose: () => SessionLifecycle[] = () => [];

class App {
  private currentView: AppView = "connections";
  private container: HTMLElement;
  private hostScreen: HostScreen;

  // Persistent wrapper elements — never destroyed
  private hostScreenWrapper: HTMLElement;
  private kbScreen: KbScreen;
  private kbScreenWrapper: HTMLElement;
  private settingsWrapper: HTMLElement;
  private settingsScreen: SettingsScreen;
  private settingsItemId = "general";
  private sshLinkQueue: Promise<void> = Promise.resolve();
  private replayWrapper: HTMLElement | null = null;
  private replayScreen: ReplayScreen | null = null;
  private contentCol: HTMLElement;
  private bodyRow: HTMLElement;
  /** Content-column stack: title bar, content column, status bar stays in #app. */
  private appMain: HTMLElement;
  /** Full-height nav column: top reserve, scroll box and footer. */
  private navShell: HTMLElement;
  private navResizer: HTMLElement | null = null;
  private navCollapseBtn: HTMLButtonElement | null = null;
  private navRevealBtn: HTMLButtonElement | null = null;
  private navCollapsed = false;
  private navPanel: NavPanel;

  // Session tabs — one per live SSH session, keyed by session id. A host may
  // appear in more than one tab (issue #67).
  private tabs = new Map<number, SessionTab>();
  private activeTabId: number | null = null;
  /** Host ids with a duplicate-session prompt on screen, so a repeated connect
   *  cannot stack a second dialog. */
  private pendingDuplicatePrompt = new Set<string>();
  private sessionTabBar: HTMLElement | null = null;
  private sessionTabList: HTMLElement | null = null;
  private sessionTabDescs: HTMLElement | null = null;
  /** Controls menu — built on open so its state always mirrors the tab. */
  private controlsMenuEl: HTMLElement | null = null;
  private controlsMenuOutside: ((e: MouseEvent) => void) | null = null;
  private controlsMenuUnsubPrefs: (() => void) | null = null;
  private controlsMenuUnsubSearch: (() => void) | null = null;
  /** The session view whose search the open menu drives, so closing clears the
   *  marks on that view even if the active tab changed meanwhile. */
  private controlsMenuView: TerminalView | null = null;
  private panelStateUnsub: (() => void) | null = null;
  private terminalArea: HTMLElement;

  /** Host ids that currently have at least one live session. Derived from
   *  `tabs` so duplicate sessions collapse to one connected host. */
  get activeSessions(): Set<string> {
    return new Set([...this.tabs.values()].map((t) => t.host.id));
  }

  // Global shortcuts modal (lives in app tab bar, visible in all views)
  private showShortcuts = false;
  private shortcutsModalHandle: ModalHandle | null = null;
  private globalSearch: GlobalSearch | null = null;

  // Bottom status bar (VS Code style)
  private sbSessions: HTMLElement | null = null;
  private sbView: HTMLElement | null = null;
  private sbReadingComfort: HTMLElement | null = null;
  /** Open live-session dropup; rebuilt by refreshStatusBar when a tab or
   *  connection state changes, so the list never goes stale. */
  private sessionMenu: SessionMenuHandle | null = null;
  private rcPopover: HTMLElement | null = null;
  private rcPopoverOn = false; // enabled-state the open popover was built with
  private rcPopoverOutside: ((e: MouseEvent) => void) | null = null;
  private rcPopoverEscape: ((e: KeyboardEvent) => void) | null = null;

  constructor() {
    this.container = document.getElementById("app")!;
    setAppTheme(getAppTheme());

    // Restore the collapsed nav before the first paint so the title bar never
    // flashes expanded on a profile that hid the panel.
    this.navCollapsed = navCollapsedFromStorage(readStorage(NAV_COLLAPSED_KEY));
    this.container.classList.toggle("nav-collapsed", this.navCollapsed);

    // The window-close guard reads live status off the tab map.
    sessionStatesForClose = () =>
      [...this.tabs.values()].map((t) => t.view.connectionStatus);

    // Suppress native context menus everywhere except host list items
    document.addEventListener(
      "contextmenu",
      (e) => {
        const t = e.target as HTMLElement | null;
        if (!t || !t.closest(".hs-host-item")) e.preventDefault();
      },
      true
    );

    // Keep the status-bar Reading Comfort toggle in sync with pane/terminal toggles;
    // an open quick-adjust popover rebuilds only when the enabled state flips
    // (slider drags dispatch the same event — must not destroy a mid-drag slider)
    window.addEventListener("comnd:reading-comfort", () => {
      this.syncReadingComfort();
      const on = isReadingComfortEnabled();
      if (this.rcPopover && on !== this.rcPopoverOn && this.sbReadingComfort) {
        const cog = this.sbReadingComfort.parentElement?.querySelector<HTMLElement>(".rc-cog");
        if (cog) this.showRcPopover(cog);
      }
    });

    // A rebinding (Settings pane) re-emits "comnd:shortcuts"; an open
    // help modal re-renders so the grid never shows stale combos.
    window.addEventListener("comnd:shortcuts", () => {
      if (this.showShortcuts) this.renderShortcutsModal();
      // The undocked window keeps its own registry: hand it the new map so a
      // rebound panel shortcut still docks from there, and refresh the
      // advertised combination on both Dock controls.
      void emitTo("panel", "comnd:shortcuts", getOverrides()).catch(() => {});
      this.publishPanelPreferences();
      this.updatePanelButtonShortcut();
      // Overrides load after the nav buttons exist, and a rebind changes the
      // advertised chord: keep the title and aria-keyshortcuts current.
      this.syncNavCollapseState();
    });

    // Theme and Reading Comfort are per-document: the undocked panel would
    // otherwise keep the scale it opened with until it was reopened.
    window.addEventListener("comnd:theme", () => this.publishPanelPreferences());
    window.addEventListener("comnd:reading-comfort", () => this.publishPanelPreferences());

    // Content column — holds the three view wrappers, sits right of nav panel
    this.contentCol = document.createElement("div");
    this.contentCol.className = "app-content";

    // Create persistent wrapper divs for views
    this.hostScreenWrapper = document.createElement("div");
    this.hostScreenWrapper.className = "app-view";
    this.hostScreenWrapper.style.display = "";

    this.terminalArea = document.createElement("div");
    this.terminalArea.className = "app-view session-tab-host";
    this.terminalArea.style.display = "none";

    this.contentCol.appendChild(this.hostScreenWrapper);
    this.contentCol.appendChild(this.terminalArea);

    // KB screen wrapper (persistent — import progress events never lost)
    this.kbScreenWrapper = document.createElement("div");
    this.kbScreenWrapper.className = "app-view";
    this.kbScreenWrapper.style.display = "none";
    this.contentCol.appendChild(this.kbScreenWrapper);

    // Settings view wrapper (persistent — settings form state survives view switches)
    this.settingsWrapper = document.createElement("div");
    this.settingsWrapper.className = "app-view";
    this.settingsWrapper.style.display = "none";
    this.contentCol.appendChild(this.settingsWrapper);

    // Command Replay management view wrapper
    this.replayWrapper = document.createElement("div");
    this.replayWrapper.className = "app-view";
    this.replayWrapper.style.display = "none";
    this.contentCol.appendChild(this.replayWrapper);
    this.replayScreen = new ReplayScreen();
    this.replayScreen.onTreeChanged = () => void this.navPanel.refresh();
    void this.replayScreen.mount(this.replayWrapper);

    this.settingsScreen = new SettingsScreen();
    // Icon-nav clicks inside the settings screen update the view's
    // truth-holder so re-opening Settings shows the last page. The nav
    // panel has no Settings sub-items to highlight anymore.
    this.settingsScreen.onItemChanged = (id) => {
      this.settingsItemId = id;
    };
    this.settingsScreen.onTreeChanged = () => void this.navPanel.refresh();
    void this.settingsScreen.mount(this.settingsWrapper);

    // Body row — full-height nav column left, content column right. The
    // status bar stays a direct child of #app so it spans the whole app width
    // (issue #287, user-adjusted layout).
    this.bodyRow = document.createElement("div");
    this.bodyRow.className = "app-body";
    this.container.appendChild(this.bodyRow);
    this.appMain = document.createElement("div");
    this.appMain.className = "app-main";
    this.bodyRow.appendChild(this.appMain);
    this.appMain.appendChild(this.contentCol);

    this.kbScreen = new KbScreen(
      () => this.showView("connections"),
      () => void this.navPanel.refresh(),
    );
    void this.kbScreen.mount(this.kbScreenWrapper);

    // Mount host screen (recent sessions list)
    this.hostScreen = new HostScreen(
      (host) => void this.onConnect(host),
      () => this.activeSessions,
      () => void this.navPanel.refresh(),
    );
    void this.hostScreen.mount(this.hostScreenWrapper);

    // Left nav column — top reserve with the collapse control, the scroll
    // box (NavPanel owns its innerHTML) and the footer with Settings.
    this.navShell = document.createElement("div");
    this.navShell.className = "app-nav-shell";
    this.navShell.id = "app-nav-shell";
    this.bodyRow.insertBefore(this.navShell, this.appMain);

    const navTop = document.createElement("div");
    navTop.className = "nav-top";
    this.navCollapseBtn = this.createNavToggleButton("nav-collapse-btn", "Collapse navigation");
    navTop.appendChild(this.navCollapseBtn);
    this.navShell.appendChild(navTop);

    const navContainer = document.createElement("div");
    navContainer.className = "app-nav";
    navContainer.id = "app-nav-region";
    this.navShell.appendChild(navContainer);
    this.initNavResize(this.navShell);
    this.navPanel = new NavPanel(navContainer, {
      onSelectHost: (hostId) => {
        this.showView("connections");
        this.hostScreen.selectHost(hostId);
      },
      onConnectHost: (hostId) => {
        this.connectHostById(hostId);
      },
      onEditHost: (hostId) => {
        this.showView("connections");
        this.hostScreen.openEditHost(hostId);
      },
      onKbTab: (tab) => {
        this.kbScreen.setTab(tab);
        this.showView("knowledge-base");
      },
      onOpenReplay: () => {
        this.showView("replay");
      },
      onNewConnection: () => {
        this.showView("connections");
        this.hostScreen.openNewConnection();
      },
      onAddHostToGroup: (groupId) => {
        this.showView("connections");
        this.hostScreen.openAddHost(groupId);
      },
      onTreeChanged: () => {
        void this.hostScreen.refresh();
      },
      getActiveSessions: () => this.activeSessions,
    });
    void this.navPanel.mount();

    const navFooter = document.createElement("div");
    navFooter.className = "nav-footer";
    const settingsBtn = document.createElement("button");
    settingsBtn.type = "button";
    settingsBtn.id = "nav-settings";
    settingsBtn.className = "nav-footer-btn";
    settingsBtn.title = "Settings";
    settingsBtn.setAttribute("aria-label", "Settings");
    settingsBtn.innerHTML = icons.settings;
    settingsBtn.addEventListener("click", () => this.showView("settings"));
    navFooter.appendChild(settingsBtn);
    this.navShell.appendChild(navFooter);

    // The reveal control keeps the in-nav collapse control's top-left slot.
    this.navRevealBtn = this.createNavToggleButton("nav-reveal-btn", "Show navigation panel");
    this.navRevealBtn.addEventListener("click", () => this.setNavCollapsed(false));
    this.navCollapseBtn.addEventListener("click", () => this.setNavCollapsed(true));
    this.container.appendChild(this.navRevealBtn);
    this.syncNavCollapseState();

    log.info(LogTag.App, "Initialized");
    void this.syncLogLevel();
    void this.syncLogStatus();
    // Registry overrides load async from config; matches() runs on
    // defaults until then — no race (docs/plans/058 phase 1).
    void initShortcuts();
    this.registerGlobalShortcuts();
    this.initSidePanelBridge();
    this.initSshLinkBridge();
    this.renderTitleBar();
    this.renderStatusBar();
    // P1.4 — check for updates on startup (silent; indicator shows only if one exists).
    void checkForUpdatesNow();
  }

  private createNavToggleButton(id: string, label: string): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.id = id;
    button.className = id === "nav-reveal-btn" ? "nav-reveal-btn" : "nav-collapse-btn";
    button.setAttribute("aria-controls", "app-nav-region");
    button.setAttribute("aria-expanded", String(!this.navCollapsed));
    button.setAttribute("aria-label", label);
    button.setAttribute("aria-keyshortcuts", ariaKeyShortcuts("toggle-nav"));
    button.title = `${label} (${formatCombo(resolvedCombo("toggle-nav"))})`;
    button.innerHTML = icons.panelLeft;
    button.style.setProperty("-webkit-app-region", "no-drag");
    return button;
  }

  /** Apply the current state without persisting it or moving focus. */
  private syncNavCollapseState(): void {
    // A rebind can fire before the shell is built; nothing to paint yet.
    if (!this.navShell) return;
    this.container.classList.toggle("nav-collapsed", this.navCollapsed);
    this.navShell.toggleAttribute("inert", this.navCollapsed);
    if (this.navCollapsed) this.navShell.setAttribute("aria-hidden", "true");
    else this.navShell.removeAttribute("aria-hidden");

    const label = this.navCollapsed ? "Expand navigation panel" : "Collapse navigation panel";
    const hint = formatCombo(resolvedCombo("toggle-nav"));
    for (const button of [this.navCollapseBtn, this.navRevealBtn]) {
      if (!button) continue;
      button.setAttribute("aria-expanded", String(!this.navCollapsed));
      button.setAttribute("aria-label", label);
      button.setAttribute("aria-keyshortcuts", ariaKeyShortcuts("toggle-nav"));
      button.title = `${label} (${hint})`;
    }

    // The resizer is display:none while collapsed; when it comes back the
    // announced value must be the width the user last chose, not 0.
    if (!this.navCollapsed && this.navResizer) {
      const width = Number.parseFloat(
        getComputedStyle(this.navShell).getPropertyValue("--local-nav-width"),
      );
      if (Number.isFinite(width)) {
        this.navResizer.setAttribute("aria-valuenow", String(Math.round(width)));
      }
    }
  }

  /**
   * Collapse or expand the nav. Focus only moves when it would otherwise be
   * stranded: collapsing with focus inside the nav, or on its resizer, sends it
   * to the reveal control, and expanding from the reveal control sends it back
   * to the in-nav toggle. A shortcut pressed while the terminal has focus
   * leaves it there.
   */
  private setNavCollapsed(collapsed: boolean): void {
    if (this.navCollapsed === collapsed) {
      this.syncNavCollapseState();
      return;
    }
    const active = document.activeElement;
    // The resizer is a sibling of the nav column, so it needs naming too:
    // collapsing hides it, and a hidden control cannot keep focus.
    const focusInNav = active instanceof Node && this.navShell.contains(active);
    const resizerWasFocused = active === this.navResizer;
    const revealWasFocused = active === this.navRevealBtn;

    this.navCollapsed = collapsed;
    writeStorage(NAV_COLLAPSED_KEY, navCollapsedToStorage(collapsed));
    this.syncNavCollapseState();

    if (collapsed && (focusInNav || resizerWasFocused)) this.navRevealBtn?.focus();
    else if (!collapsed && (revealWasFocused || focusInNav)) this.navCollapseBtn?.focus();

    // The content column changed width; the terminal's ResizeObserver and the
    // suggestion/ghost overlays already listen for this event. The second
    // dispatch lands after the 160ms width transition so the resizer's clamp
    // sees the settled width on a narrow window.
    requestAnimationFrame(() => window.dispatchEvent(new Event("resize")));
    window.setTimeout(() => window.dispatchEvent(new Event("resize")), 200);
  }

  /**
   * Drag the boundary between the nav panel and the content column.
   *
   * The width is session state, exactly like the terminal sidebar's: the width
   * is not persisted, and the clamp is re-applied on a window resize so a
   * narrow window never squeezes the content column out. The collapsed state
   * is persisted separately (`nav-collapse.ts`). The nav carries the full
   * folder and host names (ADR 024), so a wide tree is readable by growing the
   * panel instead of wrapping rows.
   */
  private initNavResize(nav: HTMLElement) {
    const resizer = document.createElement("div");
    resizer.className = "nav-resizer";
    resizer.tabIndex = 0;
    resizer.setAttribute("role", "separator");
    resizer.setAttribute("aria-orientation", "vertical");
    resizer.setAttribute("aria-label", "Resize navigation panel");
    this.navResizer = resizer;
    this.bodyRow.insertBefore(resizer, this.appMain);

    const MIN_WIDTH = 180;
    const MAX_WIDTH = 420;

    // 40% of the body leaves the content column the larger share at every
    // window width, including the 1200px default and the 1280px smoke viewport.
    const maxWidth = () => Math.max(
      MIN_WIDTH,
      Math.min(MAX_WIDTH, Math.floor(this.bodyRow.clientWidth * 0.4)),
    );

    // The nav tooltip is fixed to the viewport, so announce the layout change
    // once per frame; the terminal refits from its own ResizeObserver.
    let frame = 0;
    const settle = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        window.dispatchEvent(new Event("resize"));
      });
    };

    // The shell's width transition animates getBoundingClientRect, so a
    // keyboard step, a drag start or the shrink clamp taken mid-transition
    // would compute from an intermediate value: Right-then-Left would not
    // return to the original width and repeat presses would not accumulate
    // the documented 16px/48px. Read the stored target instead; the CSS
    // default covers the state before any change.
    const targetWidth = () => {
      const stored = Number.parseFloat(
        getComputedStyle(nav).getPropertyValue("--local-nav-width"),
      );
      return Number.isFinite(stored) ? stored : nav.getBoundingClientRect().width;
    };

    const applyWidth = (width: number) => {
      const max = maxWidth();
      const next = Math.round(Math.min(max, Math.max(MIN_WIDTH, width)));
      // The shell reads this property; the collapsed class sets width 0
      // without destroying the width the user chose.
      nav.style.setProperty("--local-nav-width", `${next}px`);
      resizer.setAttribute("aria-valuemin", String(MIN_WIDTH));
      resizer.setAttribute("aria-valuemax", String(max));
      resizer.setAttribute("aria-valuenow", String(next));
      settle();
    };

    resizer.setAttribute("aria-valuemin", String(MIN_WIDTH));
    resizer.setAttribute("aria-valuemax", String(maxWidth()));
    resizer.setAttribute("aria-valuenow", String(Math.round(targetWidth())));

    resizer.addEventListener("pointerdown", (e: PointerEvent) => {
      e.preventDefault();
      const startX = e.clientX;
      const startWidth = targetWidth();
      resizer.setPointerCapture(e.pointerId);
      resizer.classList.add("active");
      document.body.classList.add("nav-resizing");

      // The panel is on the left, so moving the boundary right widens it — the
      // opposite sign to the terminal sidebar's drag.
      const onMove = (ev: PointerEvent) => {
        applyWidth(startWidth + (ev.clientX - startX));
      };

      const stop = (ev: PointerEvent) => {
        if (resizer.hasPointerCapture(ev.pointerId)) resizer.releasePointerCapture(ev.pointerId);
        resizer.classList.remove("active");
        document.body.classList.remove("nav-resizing");
        resizer.removeEventListener("pointermove", onMove);
        resizer.removeEventListener("pointerup", stop);
        resizer.removeEventListener("pointercancel", stop);
      };

      resizer.addEventListener("pointermove", onMove);
      resizer.addEventListener("pointerup", stop);
      resizer.addEventListener("pointercancel", stop);
    });

    resizer.addEventListener("keydown", (e: KeyboardEvent) => {
      const step = e.shiftKey ? 48 : 16;
      if (e.key === "ArrowRight") applyWidth(targetWidth() + step);
      else if (e.key === "ArrowLeft") applyWidth(targetWidth() - step);
      else if (e.key === "Home") applyWidth(MIN_WIDTH);
      else if (e.key === "End") applyWidth(Number.MAX_SAFE_INTEGER);
      else return;
      e.preventDefault();
    });

    window.addEventListener("resize", () => {
      const max = maxWidth();
      // Only take the width back when the window shrank past the clamp; a
      // plain resize must not undo a width the user chose.
      if (targetWidth() > max) applyWidth(max);
      else resizer.setAttribute("aria-valuemax", String(max));
    });
  }

  private async syncLogLevel() {
    const level = await getLogLevel().catch(() => null);
    if (level) {
      setLogLevel(level as LogLevel);
    }
    try {
      await listen<string>("log-level-changed", (event) => {
        setLogLevel(event.payload as LogLevel);
      });
    } catch {
      // Tauri not running (unit test) — ignore
    }
  }

  private async syncLogStatus() {
    const status = await getLogStatus().catch(() => null);
    if (status) {
      showToast(status, "error", 8000);
    }
    try {
      await listen<string>("log-location-warning", (event) => {
        showToast(event.payload, "error", 8000);
      });
    } catch {
      // Tauri not running (unit test) — ignore
    }
  }

  private renderTitleBar() {
    const bar = document.createElement("div");
    bar.className = "title-bar";
    bar.id = "title-bar";

    const title = document.createElement("span");
    title.className = "title-bar-title";
    title.textContent = "Comnd";

    const controls = document.createElement("div");
    controls.className = "title-bar-controls";

    const makeBtn = (markup: string, action: () => void, ariaLabel: string): HTMLButtonElement => {
      const b = document.createElement("button");
      b.className = "title-bar-btn";
      b.style.setProperty("-webkit-app-region", "no-drag");
      b.innerHTML = markup;
      b.setAttribute("aria-label", ariaLabel);
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        try {
          action();
        } catch (err) {
          log.error(LogTag.App, "title-bar action failed:", err);
        }
      });
      controls.appendChild(b);
      return b;
    };
    /** Maximize is a two-state control: the mark and the name follow the window. */
    const paintMaximize = (maximized: boolean) => {
      maximizeBtn.innerHTML = maximized ? icons.winRestore : icons.winMaximize;
      maximizeBtn.setAttribute("aria-label", maximized ? "Restore" : "Maximize");
    };
    makeBtn(icons.winMinimize, () => void getCurrentWindow().minimize(), "Minimize");
    const maximizeBtn = makeBtn(
      icons.winMaximize, () => void getCurrentWindow().toggleMaximize(), "Maximize",
    );
    makeBtn(icons.winClose, () => void getCurrentWindow().close(), "Close");
    // A title-bar double-click maximizes too, so the window is the source of
    // truth rather than the button's own click.
    void (async () => {
      try {
        const win = getCurrentWindow();
        await win.onResized(() => void win.isMaximized().then(paintMaximize));
        paintMaximize(await win.isMaximized());
      } catch {
        // Tauri not running (unit test) — the default Maximize mark stands.
      }
    })();

    // The Settings entry point now lives in the nav footer (issue #287). The
    // conditional import and update indicators still sit left of the window
    // controls: import · update · minimize/max/close.
    bar.appendChild(title);

    // Global search — centered in the title bar (absolute, relative to the bar)
    const searchWrap = document.createElement("div");
    searchWrap.className = "title-bar-search-wrap";
    this.globalSearch = new GlobalSearch(
      searchWrap,
      (h) => void this.onConnect(h),
      (p, c) => {
        this.showView("knowledge-base");
        this.kbScreen.openCommand(p, c);
        // openCommand switches to the browse tab — re-sync the nav highlight.
        this.navPanel.syncActiveItem({ section: "kb", id: this.kbScreen.getActiveTab() });
      },
    );
    bar.appendChild(searchWrap);

    bar.appendChild(controls);
    this.appMain.insertBefore(bar, this.contentCol);
    this.initImportIndicator(bar);
    this.initUpdateIndicator(bar);
  }

  // ─── Import job indicator + modal (title bar) ──────────────────────

  private importIndicator: HTMLElement | null = null;
  private importModalHandle: ModalHandle | null = null;
  private unlistenImportJob: (() => void) | null = null;
  /** Last modal stage label — full modal rebuild only when it changes. */
  private modalStageKey: string = "";

  private initImportIndicator(bar: HTMLElement) {
    const indicator = document.createElement("button");
    indicator.className = "title-import-indicator";
    indicator.id = "title-import-indicator";
    indicator.hidden = true;
    indicator.setAttribute("aria-label", "Import job — click for details");
    // Spinner while running; tick (styled by main.css) once done — the
    // indicator stays visible until the user opens + closes the modal, so
    // the completion summary is reachable after wandering off.
    indicator.innerHTML = `<span class="tii-spinner"></span><span class="tii-done hidden">${icons.check}</span>`;
    indicator.addEventListener("click", (e) => {
      e.stopPropagation();
      this.toggleImportModal();
    });

    // Insert left of the window controls
    bar.insertBefore(indicator, bar.querySelector(".title-bar-controls"));
    this.importIndicator = indicator;

    this.unlistenImportJob = importJob.subscribe(() => this.refreshImportIndicator());
  }

  private refreshImportIndicator() {
    if (!this.importIndicator) return;
    // Visible while running AND after completion (result summary pending) —
    // cleared when the status modal is closed.
    const showDone = !importJob.active && (importJob.result !== null || importJob.lines.length > 0);
    this.importIndicator.hidden = !(importJob.active || showDone);
    this.importIndicator.title = importJob.active
      ? (importJob.stageLabel || "Import running — click for details")
      : "Import job finished — click for details";
    const spinner = this.importIndicator.querySelector<HTMLElement>(".tii-spinner");
    const done = this.importIndicator.querySelector<HTMLElement>(".tii-done");
    if (spinner) spinner.classList.toggle("hidden", !importJob.active);
    if (done) done.classList.toggle("hidden", importJob.active);
    if (this.importModalHandle) {
      // Same-stage emits: update text in place. Rebuilding the modal HTML
      // recreates the h3 spinner element and resets its CSS animation
      // (stuttering); rebuild only on stage transitions.
      if (this.updateImportModalInPlace()) return;
      this.renderImportModalContent();
    }
  }

  /** Text-only modal update while the backend stage is unchanged. */
  private updateImportModalInPlace(): boolean {
    const modal = this.importModalHandle?.panel ?? null;
    if (!modal || !importJob.active) return false;
    const prevStage = this.modalStageKey;
    const head = modal.querySelector<HTMLElement>(".import-status-head");
    if (head && importJob.stageLabel) head.textContent = importJob.stageLabel;
    const indicator = document.getElementById("title-import-indicator");
    const key = importJob.stageLabel || "running";
    this.modalStageKey = key;
    return key === prevStage && !!indicator;
  }

  private toggleImportModal() {
    if (this.importModalHandle) {
      this.closeImportModal();
      return;
    }
    const handle = openModal({
      panelClass: "import-status-modal",
      content: "",
      onDismiss: () => this.closeImportModal(),
    });
    handle.panel.setAttribute("aria-labelledby", "import-status-title");
    this.importModalHandle = handle;
    this.renderImportModalContent();
  }

  private closeImportModal() {
    this.importModalHandle?.close();
    this.importModalHandle = null;
    // Job fully acknowledged — retire the indicator tick.
    importJob.setResult(null);
    if (this.importIndicator) this.importIndicator.hidden = true;
  }

  private renderImportModalContent() {
    const panel = this.importModalHandle?.panel;
    if (!panel) return;
    this.modalStageKey = importJob.active ? (importJob.stageLabel || "running") : "done";
    // Preserve the collapsible LLM output state across live re-renders.
    const detailsOpen = panel.querySelector<HTMLDetailsElement>("details.import-llm-details")?.open ?? false;
    const done = !importJob.active;
    const last = importJob.lines[importJob.lines.length - 1];
    const headText = done
      ? (last?.text ?? "No import job")
      : (importJob.stageLabel || "Import running…");
    const lines = importJob.lines.map((l) =>
      `<div class="import-status-line import-status-${l.kind}"><span class="import-status-time">${escHtml(l.time)}</span>${escHtml(l.text)}</div>`
    ).join("");
    const r = importJob.result;
    const summary = done && r?.ok ? `
          <div class="import-result-details">
            <div class="import-result-row">
              <span class="import-result-label">Commands imported:</span>
              <span class="import-result-value">${r.commandsImported}</span>
            </div>
            <div class="import-result-row">
              <span class="import-result-label">Target file:</span>
              <span class="import-result-value import-result-path">${escHtml(r.targetFile)}</span>
            </div>
          </div>` : "";
    panel.innerHTML = `
      <h3 id="import-status-title">${done ? icons.check : ""} Import Job ${done ? "" : '<span class="tii-spinner tii-spinner-inline"></span>'}</h3>
      <div class="import-status-head">${escHtml(headText)}</div>
      ${summary}
      <div class="import-status-log" id="import-status-log">${lines}</div>
      ${importJob.llmTail ? `
      <details class="import-llm-details"${detailsOpen ? " open" : ""}>
        <summary>LLM output (live)</summary>
        <pre id="import-status-llm-tail">${escHtml(importJob.llmTail)}</pre>
      </details>` : ""}
      <div class="form-actions">
        ${!done && !importJob.committing ? `<button class="btn-text" id="import-status-cancel-btn">Cancel</button>` : ""}
        <button class="btn-text" id="import-status-close-btn">Close</button>
      </div>`;
    const log2 = panel.querySelector("#import-status-log");
    if (log2) log2.scrollTop = log2.scrollHeight;
    const tail = panel.querySelector("#import-status-llm-tail");
    if (tail && detailsOpen) tail.scrollTop = tail.scrollHeight;
    panel.querySelector("#import-status-close-btn")?.addEventListener("click", () => this.closeImportModal());
    panel.querySelector("#import-status-cancel-btn")?.addEventListener("click", () => {
      const ok = importJob.requestCancel();
      if (!ok) showToast("Import is committing — too late to cancel", "error");
      else showToast("Import cancelled — nothing was imported", "info");
    });
  }

  // ─── Update indicator (title bar, P1.4) ────────────────────────────

  private updateIndicator: HTMLElement | null = null;
  private unsubUpdates: (() => void) | null = null;

  private initUpdateIndicator(bar: HTMLElement) {
    const indicator = document.createElement("button");
    indicator.className = "title-update-indicator";
    indicator.id = "title-update-indicator";
    indicator.hidden = true;
    indicator.innerHTML = icons.download;
    indicator.addEventListener("click", (e) => {
      e.stopPropagation();
      // WebView2 focuses a clicked button, but do it explicitly so the modal
      // always has the indicator to restore focus to on Cancel/Esc.
      indicator.focus();
      this.confirmUpdateFromIndicator();
    });

    // Insert left of the window controls (right of the import indicator).
    bar.insertBefore(indicator, bar.querySelector(".title-bar-controls"));
    this.updateIndicator = indicator;

    this.unsubUpdates = subscribeUpdates(() => this.refreshUpdateIndicator());
    this.refreshUpdateIndicator();
  }

  private refreshUpdateIndicator() {
    if (!this.updateIndicator) return;
    const s = getUpdateStatus();
    const show = s.state === "update-available";
    this.updateIndicator.hidden = !show;
    if (!show) return;
    const verb = currentUpdateAction() === "open-release-page" ? "open the latest release" : "install";
    const label = `Update ${s.version ?? ""} available — click to ${verb}`;
    this.updateIndicator.setAttribute("aria-label", label);
    this.updateIndicator.title = label;
  }

  private confirmUpdateFromIndicator() {
    confirmUpdate({
      onApplied: (result) => {
        if (result === "opened-release-page") {
          showToast("Opened the latest release page — download and install from there", "info");
        } else {
          showToast("Installing update — Comnd is restarting…", "info");
        }
      },
      onFailed: (err) => {
        log.error(LogTag.App, "Update install failed:", err);
        showToast(err instanceof Error ? err.message : String(err), "error");
      },
    });
  }

  private renderStatusBar() {
    const bar = document.createElement("div");
    bar.className = "statusbar";
    bar.id = "statusbar";
    bar.setAttribute("role", "contentinfo");
    bar.setAttribute("aria-label", "Application status");

    const sessions = document.createElement("button");
    sessions.type = "button";
    sessions.className = "statusbar-item sb-sessions";
    sessions.title = "Live sessions";
    sessions.setAttribute("aria-label", "Live sessions");
    sessions.setAttribute("aria-haspopup", "menu");
    sessions.setAttribute("aria-expanded", "false");
    sessions.addEventListener("click", () => {
      if (this.sessionMenu) this.closeSessionMenu(true);
      else this.openSessionMenu();
    });

    const view = document.createElement("span");
    view.className = "statusbar-item sb-view";

    const spacer = document.createElement("span");
    spacer.className = "statusbar-spacer";

    const readingComfort = document.createElement("div");
    readingComfort.className = "statusbar-item sb-rc-wrap";

    const rcToggle = document.createElement("button");
    rcToggle.className = "statusbar-item sb-rc sb-rc-toggle";
    rcToggle.innerHTML = `${icons.book}<span>Reading Comfort</span>`;
    rcToggle.addEventListener("click", () => {
      if (isReadingComfortEnabled()) rcDisable();
      else rcEnable();
    });

    const rcCog = document.createElement("button");
    rcCog.className = "statusbar-btn rc-cog";
    rcCog.title = "Reading Comfort settings";
    rcCog.setAttribute("aria-label", "Reading Comfort settings");
    rcCog.innerHTML = icons.sliders;
    rcCog.addEventListener("click", () => {
      if (this.rcPopover) this.hideRcPopover();
      else this.showRcPopover(rcCog);
    });

    readingComfort.appendChild(rcToggle);
    readingComfort.appendChild(rcCog);

    // Keyboard shortcuts viewer — the mouse-first affordance for the "?"
    // help modal (docs/specs/11 §Status Bar). Glyph-only, styled like the
    // Reading Comfort cog.
    const shortcutsBtn = document.createElement("button");
    shortcutsBtn.className = "statusbar-btn sb-shortcuts";
    shortcutsBtn.title = "Keyboard shortcuts (?)";
    shortcutsBtn.setAttribute("aria-label", "Keyboard shortcuts (?)");
    shortcutsBtn.innerHTML = icons.keyboard;
    shortcutsBtn.addEventListener("click", () => {
      this.showShortcuts = !this.showShortcuts;
      this.renderShortcutsModal();
    });

    bar.appendChild(sessions);
    bar.appendChild(view);
    bar.appendChild(spacer);
    bar.appendChild(readingComfort);
    bar.appendChild(shortcutsBtn);
    this.container.appendChild(bar);

    this.sbSessions = sessions;
    this.sbView = view;
    this.sbReadingComfort = rcToggle;
    this.refreshStatusBar();
  }

  private refreshStatusBar() {
    if (!this.sbSessions || !this.sbView) return;
    const model = buildSessionMenuModel(this.sessionMenuTabs(), this.activeTabId);
    const n = model.count;
    // A switch-port LED, not a bullet: dark when nothing is live, solid green
    // when connected, breathing while a session is still dialling.
    const led = model.connectingCount > 0 ? " is-connecting" : n > 0 ? " is-lit" : "";
    this.sbSessions.innerHTML = `<span class="sb-led${led}" aria-hidden="true"></span>${n} session${n === 1 ? "" : "s"}`;
    // The accessible name contains the visible text (WCAG 2.5.3), and the
    // list is only promised while something is live.
    this.sbSessions.title = model.buttonLabel;
    this.sbSessions.setAttribute("aria-label", model.buttonLabel);
    this.sbSessions.setAttribute("aria-expanded", String(this.sessionMenu !== null));
    // Tab add/remove and connection-state changes all come through here. An
    // open list is rebuilt in place, keeping focus on the same row.
    if (this.sessionMenu) this.openSessionMenu(this.sessionMenu.focusedKey());
    const labels: Record<AppView, string> = {
      connections: "Connections",
      terminal: "Terminal",
      "knowledge-base": "Knowledge Base",
      replay: "Command Replay",
      settings: "Settings",
    };
    this.sbView.textContent = labels[this.currentView];
    this.syncReadingComfort();
  }

  private syncReadingComfort() {
    if (!this.sbReadingComfort) return;
    const on = isReadingComfortEnabled();
    setToggleState(this.sbReadingComfort, on, on ? "Disable Reading Comfort" : "Enable Reading Comfort");
  }

  /**
   * Reading Comfort quick-adjust dropup — sliders mirror the settings pane
   * (live apply via rcUpdate/setTerminalFontSize events), available from
   * every screen. IDs are prefixed `rcp-` so both can coexist.
   */
  private showRcPopover(anchor: HTMLElement) {
    this.hideRcPopover();
    const s = getReadingComfortState();
    const on = !!s;
    const fontSize = getTerminalFontSize();
    const uiScale = s?.uiScale ?? RC_PRESET.uiScale;
    const lineHeight = s?.lineHeight ?? RC_PRESET.lineHeight;
    const letterSpacing = s?.letterSpacing ?? RC_PRESET.letterSpacing;
    const disabled = on ? "" : "disabled";

    const pop = document.createElement("div");
    pop.className = "rc-popover";
    pop.setAttribute("role", "group");
    pop.setAttribute("aria-label", "Reading Comfort adjustments");
    pop.innerHTML = `
      ${on ? "" : `<p class="rc-popover-off">Reading Comfort is off — enable it to apply adjustments.</p>`}
      <div class="import-field">
        <label for="rcp-font-size">Terminal font size</label>
        <input type="range" class="form-input" id="rcp-font-size" min="${TERMINAL_FONT_MIN}" max="${TERMINAL_FONT_MAX}" step="1" value="${fontSize}" ${disabled} />
        <span class="import-hint">${fontSize}px — shared with zoom shortcuts (Ctrl+= / Ctrl+-)</span>
      </div>
      <div class="import-field">
        <label for="rcp-ui-scale">UI text scale</label>
        <input type="range" class="form-input" id="rcp-ui-scale" min="1.0" max="1.5" step="0.05" value="${uiScale}" ${disabled} />
        <span class="import-hint">${uiScale.toFixed(2)}×</span>
      </div>
      <div class="import-field">
        <label for="rcp-line-height">Terminal line height</label>
        <input type="range" class="form-input" id="rcp-line-height" min="1.0" max="1.8" step="0.05" value="${lineHeight}" ${disabled} />
        <span class="import-hint">${lineHeight.toFixed(2)}</span>
      </div>
      <div class="import-field">
        <label for="rcp-letter-spacing">Terminal letter spacing</label>
        <input type="range" class="form-input" id="rcp-letter-spacing" min="0" max="6" step="0.5" value="${letterSpacing}" ${disabled} />
        <span class="import-hint">${letterSpacing}px</span>
      </div>
      <button type="button" class="btn-text" id="rcp-reset" ${disabled}>Reset to preset</button>
    `;

    const q = <T extends HTMLElement>(sel: string) => pop.querySelector<T>(sel)!;
    const bindRange = (id: string, apply: (v: number) => void, hint: (v: number) => string) => {
      const input = q<HTMLInputElement>(`#${id}`);
      const hintEl = input.closest(".import-field")!.querySelector<HTMLElement>(".import-hint")!;
      input.addEventListener("input", () => {
        const v = parseFloat(input.value);
        apply(v);
        hintEl.textContent = hint(v);
      });
    };
    bindRange("rcp-font-size", (v) => setTerminalFontSize(v), (v) => `${v}px — shared with zoom shortcuts (Ctrl+= / Ctrl+-)`);
    bindRange("rcp-ui-scale", (v) => rcUpdate({ uiScale: v }), (v) => `${v.toFixed(2)}×`);
    bindRange("rcp-line-height", (v) => rcUpdate({ lineHeight: v }), (v) => `${v.toFixed(2)}`);
    bindRange("rcp-letter-spacing", (v) => rcUpdate({ letterSpacing: v }), (v) => `${v}px`);
    q<HTMLButtonElement>("#rcp-reset").addEventListener("click", () => {
      rcReset();
      this.hideRcPopover();
    });

    document.body.appendChild(pop);
    // Anchor: right-aligned above the cog (dropup — status bar is at the bottom)
    const r = anchor.getBoundingClientRect();
    pop.style.left = `${Math.max(4, Math.min(r.right - pop.offsetWidth, window.innerWidth - pop.offsetWidth - 4))}px`;
    pop.style.top = `${Math.max(4, r.top - pop.offsetHeight - 6)}px`;

    // Outside click closes
    this.rcPopoverOutside = (e: MouseEvent) => {
      if (!pop.contains(e.target as Node) && !anchor.contains(e.target as Node)) this.hideRcPopover();
    };
    document.addEventListener("mousedown", this.rcPopoverOutside);
    // Escape closes — capture so xterm doesn't get it first
    this.rcPopoverEscape = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        this.hideRcPopover();
      }
    };
    document.addEventListener("keydown", this.rcPopoverEscape, true);

    this.rcPopover = pop;
    this.rcPopoverOn = on;
    q<HTMLInputElement>("#rcp-font-size").focus();
  }

  private hideRcPopover() {
    if (!this.rcPopover) return;
    this.rcPopover.remove();
    this.rcPopover = null;
    this.rcPopoverOn = false;
    if (this.rcPopoverOutside) {
      document.removeEventListener("mousedown", this.rcPopoverOutside);
      this.rcPopoverOutside = null;
    }
    if (this.rcPopoverEscape) {
      document.removeEventListener("keydown", this.rcPopoverEscape, true);
      this.rcPopoverEscape = null;
    }
  }

  private showView(view: AppView) {
    // A menu opened over the terminal must not outlive that view: its items
    // would still act on the hidden terminal. Focus is not restored because
    // the trigger is about to be hidden.
    if (view !== "terminal") this.closeTerminalControlsMenu(false);
    this.currentView = view;
    this.hostScreenWrapper.style.display = view === "connections" ? "" : "none";
    this.terminalArea.style.display = view === "terminal" ? "" : "none";
    this.kbScreenWrapper.style.display = view === "knowledge-base" ? "" : "none";
    if (this.replayWrapper) this.replayWrapper.style.display = view === "replay" ? "" : "none";
    this.settingsWrapper.style.display = view === "settings" ? "" : "none";
    // Only the active tab in the terminal view can run a pending retro pass.
    for (const t of this.tabs.values()) {
      t.view.setShown(view === "terminal" && t.sessionId === this.activeTabId);
    }
    // Nav panel keeps its current section state in the terminal view
    if (view === "connections") {
      this.navPanel.setSection("connections");
    } else if (view === "knowledge-base") {
      this.navPanel.setSection("kb");
    } else if (view === "replay") {
      this.navPanel.setSection("replay");
      void this.replayScreen?.refresh();
    }
    // One call: sub-item highlight matches the visible view everywhere.
    this.navPanel.setView(view);
    // Sync the active sub-item from the view's truth-holder so deep-links
    // and keyboard shortcuts highlight correctly without a nav click.
    // Settings has no nav sub-items — setView() alone clears kb/replay
    // highlights when it becomes the current view.
    if (view === "knowledge-base") {
      this.navPanel.syncActiveItem({ section: "kb", id: this.kbScreen.getActiveTab() });
    } else if (view === "replay") {
      this.navPanel.syncActiveItem({ section: "replay", id: "manage" });
    }
    if (view === "settings") {
      this.settingsScreen.setItem(this.settingsItemId);
    }
    if (view === "terminal") {
      this.renderSessionTabBar();
    }
    this.refreshStatusBar();
  }

  /**
   * Connect entry point for a host id chosen outside the host list (a NetBox
   * tab's cabled peer). The docked panel and the undocked window both come
   * through here, so there is one connect path and the duplicate-session
   * policy applies exactly as it does from the navigator.
   */
  private connectHostById(hostId: string): void {
    const host = this.navPanel.getHost(hostId);
    if (host) void this.onConnect(host);
  }

  /**
   * Connect entry point. Resolves the duplicate-session policy first: a host
   * that already has a live session may open a second one, focus the existing
   * one, or prompt (issue #67).
   */
  private async onConnect(
    host: Host,
    onConnected?: () => void,
    beforeDispatch?: () => Promise<boolean>,
  ) {
    // A chassis row is a tree node with no address of its own: its members
    // are the connect targets. A NetBox device with no primary IP is listed
    // for visibility only. Both leave the host-list keys as connectToHost()
    // left them, so restore them before refusing.
    if (host.id.startsWith("netbox:vc:")) {
      this.restoreConnectionsKeyboard();
      log.info(LogTag.Netbox, `Connect blocked: ${host.id} is a chassis row`);
      showToast(
        "This is a virtual chassis — connect to one of its members",
        "info",
        6000,
      );
      return;
    }
    if (isNetboxHostId(host.id) && host.hostname.trim() === "") {
      this.restoreConnectionsKeyboard();
      log.info(LogTag.Netbox, `Connect blocked: ${host.id} has no primary IP`);
      showToast(
        "This device has no primary IP in NetBox — set one to connect",
        "info",
        6000,
      );
      return;
    }
    // Only live sessions count as "already connected": a failed attempt keeps
    // its tab open for Retry but holds no SSH session, so it must neither
    // trigger the prompt nor be focused instead of connecting.
    const accountKey = connectAccountKey(host);
    const openForHost = [...this.tabs.values()].filter(
      (t) => isSameConnectAccount(t.host, host) && isLiveSession(t.view.connectionStatus),
    );

    if (openForHost.length > 0) {
      // One prompt per host at a time — a second connect while the dialog is
      // up would stack a second dialog and leave a request hanging.
      if (this.pendingDuplicatePrompt.has(accountKey)) return;
      this.pendingDuplicatePrompt.add(accountKey);
      try {
        let policy: DuplicateSessionPolicy = "ask";
        // null = the cap could not be read; that is unknown, not unlimited.
        let maxSessions: number | null = null;
        try {
          const config = await getAppConfig();
          policy = normalizeDuplicateSessionPolicy(config.duplicate_session_policy);
          maxSessions = config.max_sessions ?? 0;
        } catch (err) {
          log.warn(LogTag.App, "Could not read app config, using defaults:", err);
        }

        const limit = resolveSessionLimit(this.liveSessionCount, maxSessions);
        const action = resolveDuplicateSessionAction({ policy, limit });

        if (action === "focus") {
          if (beforeDispatch && !(await beforeDispatch())) return;
          this.focusExistingSession(host, onConnected);
          return;
        }

        if (action !== "new") {
          const result = await openDuplicateSessionDialog({
            deviceName: host.display_name,
            atLimit: limit === "at",
            maxSessions: maxSessions ?? 0,
            limitUnknown: limit === "unknown",
          });

          // "Remember my choice" — persist real choices, including "go to the
          // existing session", before branching so neither is lost. Awaited
          // while the prompt guard is still held: a connect racing this save
          // would otherwise read the stale policy and prompt again.
          const remembered = policyForRememberedChoice(result.choice, result.remember);
          if (remembered) {
            try {
              await setDuplicateSessionPolicy(remembered);
              await this.settingsScreen.reloadConfig();
            } catch (err) {
              log.warn(LogTag.App, "Could not save duplicate session policy:", err);
            }
          }

          if (result.choice === "cancel") {
            // connectToHost() unbinds the host-list keys before connecting, so
            // a cancelled connect must give them back.
            this.restoreConnectionsKeyboard();
            return;
          }
          if (result.choice === "focus") {
            if (beforeDispatch && !(await beforeDispatch())) return;
            this.focusExistingSession(host, onConnected);
            return;
          }
        }
      } finally {
        this.pendingDuplicatePrompt.delete(accountKey);
      }
    }

    if (beforeDispatch && !(await beforeDispatch())) return;
    this.openSession(host, onConnected);
  }

  /**
   * Sessions occupying a backend slot. A failed attempt keeps its tab open for
   * Retry but holds no SSH session, so it must not count against the limit.
   */
  private get liveSessionCount(): number {
    return countLiveSessions(
      [...this.tabs.values()].map((t) => t.view.connectionStatus),
    );
  }

  /** Rebind the host-list keys after a connect that stayed on Connections. */
  private restoreConnectionsKeyboard() {
    if (this.currentView === "connections") this.hostScreen.rebindGlobalKeys();
  }

  /**
   * Activate the oldest live session for a host and account. When a live
   * session is focused, run `onConnected` only once it is actually connected:
   * an already-connected session fires now, while one still connecting waits
   * for its `connected` event, so a failed attempt never persists a preference.
   */
  private focusExistingSession(host: Host, onConnected?: () => void): void {
    const candidates = [...this.tabs.values()].filter((t) => isSameConnectAccount(t.host, host));
    // Prefer a live session; fall back to any tab so the choice is never a
    // no-op if the session died while the prompt was open.
    const live = candidates.find((t) => isLiveSession(t.view.connectionStatus));
    const existing = live ?? candidates[0];
    if (!existing) return;
    this.activateTab(existing.sessionId);
    this.showView("terminal");
    if (live && onConnected) live.view.whenConnected(onConnected);
  }

  /**
   * The live session for a NetBox peer's matched host, named exactly as its
   * tab. Oldest live session wins, matching `focusExistingSession`; no live
   * session means the panel keeps offering Connect.
   */
  private sessionLabelForHost(hostId: string): NetBoxPeerSession | null {
    const tabs = [...this.tabs.values()];
    const live = tabs.find(
      (tab) => tab.host.id === hostId && isLiveSession(tab.view.connectionStatus),
    );
    if (!live) return null;
    const labels = sessionTabLabels(
      tabs.map((tab) => ({
        sessionId: tab.sessionId,
        hostId: tab.host.id,
        displayName: tab.host.display_name,
      })),
    );
    return {
      sessionId: live.sessionId,
      label: labels.get(live.sessionId)?.accessibleLabel ?? live.host.display_name,
    };
  }

  /** Create an independent session and its own tab. */
  private openSession(host: Host, onConnected?: () => void) {
    // The tab is keyed by the session id, so it must exist before the view.
    // The id is minted here and handed to the SSH channel; a reconnect inside
    // TerminalView mints a fresh transport id while the tab keeps this key.
    const sessionId = mintSessionId();

    const wrapper = document.createElement("div");
    wrapper.className = "app-view session-tab-wrapper";
    wrapper.style.display = "";
    this.terminalArea.appendChild(wrapper);

    const view = new TerminalView(
      () => this.onDetach(sessionId),
      () => this.onFullDisconnect(sessionId),
      () => this.onSessionDied(sessionId),
      () => this.onConnectionLost(sessionId),
      () => this.closeTab(sessionId),
      (hostId) => this.connectHostById(hostId),
    );
    // The scrollback-search shortcut opens the controls menu, whose first row
    // is the search field; the caret lands there ready to type. An already
    // active tab skips activation, because activateTab() focuses the terminal
    // on the next frame and would pull the caret back out of the field.
    view.onOpenSearchCb = () => {
      if (this.activeTabId !== sessionId) this.activateTab(sessionId);
      this.openTerminalControlsMenu();
    };
    // Failed attempts keep their tab open for Retry but hold no SSH session,
    // Failed attempts keep their tab open for Retry but hold no SSH session,
    // so the tab must follow each transition, not just tab add/remove.
    // The NetBox peer action follows the same transitions: a session that
    // drops while its tab stays open must stop offering Switch, and a Retry
    // that reconnects must offer it again.
    view.onStatusChange = () => {
      this.refreshStatusBar();
      this.updateTabFacts(sessionId);
      notifySidePanelSessionsChanged();
    };
    // Mode detection runs on the keystroke path: update one tab element, do
    // not rebuild the bar.
    view.onModeChange = () => this.updateTabFacts(sessionId);
    view.onControlsChange = () => {
      if (this.controlsMenuEl) this.syncTerminalControlsMenu();
    };
    view.onConnectedOnce = onConnected ?? null;
    view.mount(wrapper);

    this.tabs.set(sessionId, { sessionId, host, view, wrapper });
    this.activateTab(sessionId);
    this.showView("terminal");
    this.navPanel.refreshSessionDots();

    view.connect(host, sessionId).catch((err) => {
      // Safety net: TerminalView.connect logs its primary failure path
      // (terminal-view.ts "Connection failed: …"). This fires only if it
      // throws before that — LogTag.Ssh marks the connection lifecycle.
      log.error(LogTag.Ssh, "Connect failed:", err);
    });
  }

  private activateTab(sessionId: number) {
    const tab = this.tabs.get(sessionId);
    if (!tab) return;
    this.activeTabId = sessionId;

    // Pure transition — exactly one tab active (see tab-state.ts)
    const order = activateTabState(this.tabStates(), sessionId);
    for (const t of order) {
      const entry = this.tabs.get(t.id);
      if (entry) {
        entry.wrapper.style.display = t.active ? "" : "none";
        // Retro highlighting applies lazily: a hidden tab keeps its pending
        // pass until it is the one the terminal view is showing.
        entry.view.setShown(t.active && this.currentView === "terminal");
      }
    }

    // One app-wide panel follows the active tab (ADR-013) — every tab stays
    // mounted, so exactly one view may publish the panel's content.
    for (const t of this.tabs.values()) {
      t.view.setPanelActive(t.sessionId === sessionId);
    }

    // Kept: an explicit fit for the caller that knows the tab just appeared;
    // the observer also fires on the new box before the next paint.
    requestAnimationFrame(() => {
      tab.view.fit();
      tab.view.applyChromeTint();
      tab.view.focus();
    });

    this.renderSessionTabBar();
    // The open session list marks the active row, so an activation from the
    // tab bar or a menu rebuild must keep it in step.
    this.refreshStatusBar();
  }

  /** Tab facts in tab order, for the status-bar live-session list. */
  private sessionMenuTabs(): SessionMenuTab[] {
    return [...this.tabs.values()].map((tab) => ({
      sessionId: tab.sessionId,
      hostId: tab.host.id,
      displayName: tab.host.display_name,
      status: tab.view.connectionStatus,
    }));
  }

  /**
   * Open (or rebuild) the live-session dropup above the status-bar button.
   * With no live sessions there is nothing to list: the button keeps its
   * existing inert behaviour rather than opening an empty menu.
   */
  private openSessionMenu(focusKey?: string | null): void {
    if (!this.sbSessions) return;
    const model = buildSessionMenuModel(this.sessionMenuTabs(), this.activeTabId);
    if (model.items.length === 0) {
      this.closeSessionMenu(false);
      return;
    }

    this.sessionMenu?.close(false);
    this.sessionMenu = null;
    this.sbSessions.setAttribute("aria-expanded", "true");
    this.sessionMenu = showSessionMenu({
      model,
      anchor: this.sbSessions,
      focusKey,
      onSelect: (sessionId) => {
        this.sessionMenu = null;
        this.sbSessions?.setAttribute("aria-expanded", "false");
        this.activateTab(sessionId);
        this.showView("terminal");
      },
      onClose: () => {
        this.sessionMenu = null;
        this.sbSessions?.setAttribute("aria-expanded", "false");
      },
    });
  }

  private closeSessionMenu(restoreFocus = false): void {
    this.sessionMenu?.close(restoreFocus);
    this.sessionMenu = null;
  }

  private closeTab(sessionId: number) {
    const tab = this.tabs.get(sessionId);
    if (!tab) return;

    const doClose = () => {
      // disconnect() triggers onFullDisconnect, which removes the tab,
      // activates a neighbor (or returns to connections), and refreshes dots.
      void tab.view.disconnect();
    };

    // A dropped or failed session holds no SSH session, so closing it cannot
    // terminate one — skip the prompt (issue #306). Only a live session
    // (connecting or connected) confirms.
    if (!shouldConfirmSessionClose(tab.view.connectionStatus)) {
      doClose();
      return;
    }

    this.showCloseConfirm(tab.host.display_name, doClose);
  }

  /**
   * Back button — keep SSH session alive, just switch view.
   */
  private onDetach(sessionId: number) {
    log.info(LogTag.App, `Detached from terminal for session ${sessionId} (session stays active)`);
    this.showView("connections");
    void this.hostScreen.refresh();
  }

  /**
   * Session actually ended. Remove tab, return to host list.
   */
  private onFullDisconnect(sessionId: number) {
    log.info(LogTag.App, `Session ${sessionId} ended`);
    this.removeSessionTab(sessionId);
  }

  /**
   * Session died silently. Remove tab, refresh dots.
   */
  private onSessionDied(sessionId: number) {
    log.info(LogTag.App, `Session ${sessionId} silently ended`);
    this.removeSessionTab(sessionId);
  }

  /**
   * The SSH transport dropped, but the view keeps its Reconnect banner, so the
   * tab stays exactly where the user left it. Only the live markers follow the
   * dead session: the tab's status, the session count, the host list dots and
   * the NetBox peers' Switch/Connect labels. Nothing is closed and the panel
   * keeps the page the user selected.
   */
  private onConnectionLost(sessionId: number) {
    log.info(LogTag.App, `Session ${sessionId} lost its connection; keeping the tab for Reconnect`);
    this.navPanel.refreshSessionDots();
    this.updateTabFacts(sessionId);
    this.renderSessionTabBar();
    this.refreshStatusBar();
    void this.hostScreen.refresh();
    notifySidePanelSessionsChanged();
  }

  /**
   * Drop a tab. Other tabs — including other sessions to the same host — are
   * left untouched.
   */
  private removeSessionTab(sessionId: number) {
    const tab = this.tabs.get(sessionId);
    if (tab) {
      this.tabs.delete(sessionId);
      tab.wrapper.remove();
    }
    this.navPanel.refreshSessionDots();

    if (this.activeTabId === sessionId) {
      this.activeTabId = null;
      // Pure transition — activate last remaining tab (see tab-state.ts)
      const next = closeTabState(this.tabStates(), sessionId);
      if (next.length > 0) {
        this.activateTab(next[next.length - 1].id);
      } else if (this.currentView === "terminal") {
        this.showView("connections");
      }
    }
    this.renderSessionTabBar();
    this.refreshStatusBar();
    void this.hostScreen.refresh();
    // A peer's session may have just closed while the NetBox tab kept its
    // subject; rebuild Switch/Connect labels without a network refetch.
    notifySidePanelSessionsChanged();
    // The panel shows the active session; with no session left it has no
    // subject, so its window goes too (docked or not).
    if (this.tabs.size === 0) closeSidePanel();
  }

  // ─── Session Tab Bar ─────────────────────────────────────────────

  private tabStates(): TabState<number>[] {
    return [...this.tabs.keys()].map((sessionId) => ({
      id: sessionId,
      active: sessionId === this.activeTabId,
    }));
  }

  /**
   * Build the persistent shell of the session tab bar. Only the tab list and
   * the hidden descriptions are rebuilt; the controls and panel buttons are
   * created once, so a tab switch never recreates them.
   */
  private ensureSessionTabBar(): void {
    if (this.sessionTabBar) return;

    const bar = document.createElement("div");
    bar.className = "session-tab-bar";

    const list = document.createElement("div");
    list.className = "session-tab-list";
    list.setAttribute("role", "tablist");
    list.setAttribute("aria-label", "SSH sessions");

    const actions = document.createElement("div");
    actions.className = "session-tab-actions";

    const menuBtn = document.createElement("button");
    menuBtn.type = "button";
    menuBtn.className = "btn-icon tv-menu-btn";
    menuBtn.innerHTML = icons.sliders;
    menuBtn.title = "Terminal controls";
    menuBtn.setAttribute("aria-label", "Terminal controls");
    menuBtn.setAttribute("aria-haspopup", "menu");
    menuBtn.setAttribute("aria-controls", "tv-control-menu");
    menuBtn.setAttribute("aria-expanded", "false");
    menuBtn.addEventListener("click", () => {
      if (this.controlsMenuEl) this.closeTerminalControlsMenu();
      else this.openTerminalControlsMenu();
    });

    const panelBtn = document.createElement("button");
    panelBtn.type = "button";
    panelBtn.className = "btn-icon tv-panel-btn";
    // Icon-only: the three-line glyph is the label's whole visual, so the
    // accessible name and tooltip carry the words.
    panelBtn.innerHTML = '<span aria-hidden="true">≡</span>';
    panelBtn.title = "Toggle side panel";
    panelBtn.setAttribute("aria-label", "Toggle side panel");
    panelBtn.setAttribute("aria-controls", "tv-sidebar");
    panelBtn.setAttribute("aria-expanded", String(getSidePanelState().open));
    panelBtn.addEventListener("click", () => toggleSidePanel());
    this.updatePanelButtonShortcut(panelBtn);

    actions.append(menuBtn, panelBtn);

    const descs = document.createElement("div");
    descs.className = "visually-hidden";
    descs.id = "session-tab-descs";

    bar.append(list, actions, descs);
    this.terminalArea.insertBefore(bar, this.terminalArea.firstChild);
    this.sessionTabBar = bar;
    this.sessionTabList = list;
    this.sessionTabDescs = descs;

    // The panel is app-wide (ADR-013) and its button lives here, outside the
    // views that paint the panel itself, so the bar mirrors its state.
    this.panelStateUnsub ??= subscribeSidePanel((state) => {
      this.sessionTabBar
        ?.querySelector(".tv-panel-btn")
        ?.setAttribute("aria-expanded", String(state.open));
    });
  }

  private updatePanelButtonShortcut(btn?: HTMLElement | null): void {
    const target = btn ?? this.sessionTabBar?.querySelector<HTMLElement>(".tv-panel-btn");
    target?.setAttribute("aria-keyshortcuts", ariaKeyShortcuts("toggle-side-panel"));
  }

  private renderSessionTabBar() {
    this.closeTerminalControlsMenu(false);
    this.ensureSessionTabBar();
    const list = this.sessionTabList!;
    const descs = this.sessionTabDescs!;
    list.innerHTML = "";
    descs.innerHTML = "";

    // Duplicate sessions to one host share a visible label by design, so the
    // accessible name carries the position instead — it still contains the
    // visible text, keeping WCAG 2.5.3 "label in name" intact. The NetBox tab's
    // Switch control reuses the same label.
    const labels = sessionTabLabels(
      [...this.tabs.values()].map((tab) => ({
        sessionId: tab.sessionId,
        hostId: tab.host.id,
        displayName: tab.host.display_name,
      })),
    );

    for (const [sessionId, tab] of this.tabs) {
      const naming = labels.get(sessionId)!;
      const sessionSuffix = naming.suffix;
      const text = tabText(tab.host, tab.view.detectedMode, tab.view.connectionStatus);

      const el = document.createElement("div");
      el.className = "session-tab" + (sessionId === this.activeTabId ? " active" : "");
      el.dataset.sessionId = String(sessionId);
      el.dataset.hostId = tab.host.id;
      el.dataset.status = tab.view.connectionStatus;
      el.setAttribute("role", "tab");
      el.setAttribute("aria-describedby", `session-desc-${sessionId}`);
      el.title = text.title;
      if (sessionSuffix) {
        el.setAttribute("aria-label", naming.accessibleLabel);
      }
      el.setAttribute("aria-selected", String(sessionId === this.activeTabId));
      el.tabIndex = 0;
      el.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          this.activateTab(sessionId);
        }
      });

      // The description sits outside the tablist: role="tablist" may only
      // own tabs, and aria-describedby reaches it by id.
      const desc = document.createElement("span");
      desc.id = `session-desc-${sessionId}`;
      desc.className = "session-tab-desc";
      desc.textContent = text.description;
      descs.appendChild(desc);

      const label = document.createElement("span");
      label.className = "session-tab-label";
      // Duplicate sessions to one host share the same label — the tab bar
      // does not disambiguate them.
      label.textContent = naming.label;

      const close = document.createElement("button");
      close.className = "session-tab-close";
      close.innerHTML = icons.x;
      close.setAttribute("aria-label", `Close session ${naming.accessibleLabel}`);
      close.title = `Close session ${naming.accessibleLabel}`;
      close.addEventListener("click", (e) => {
        e.stopPropagation();
        this.closeTab(sessionId);
      });

      el.appendChild(label);
      el.appendChild(close);
      el.addEventListener("click", () => this.activateTab(sessionId));
      list.appendChild(el);
    }
  }

  /**
   * Refresh one tab's tooltip, description and data-status in place. Called
   * from the status and mode observers, so the keystroke path never rebuilds
   * the tab bar.
   */
  private updateTabFacts(sessionId: number): void {
    const tab = this.tabs.get(sessionId);
    const el = this.sessionTabList?.querySelector<HTMLElement>(
      `.session-tab[data-session-id="${sessionId}"]`,
    );
    if (!tab || !el) return;

    const status = tab.view.connectionStatus;
    const text = tabText(tab.host, tab.view.detectedMode, status);
    el.dataset.status = status;
    el.title = text.title;
    const desc = document.getElementById(`session-desc-${sessionId}`);
    if (desc) desc.textContent = text.description;
  }

  // ─── Terminal controls menu ──────────────────────────────────────

  private openTerminalControlsMenu(): void {
    const view = this.activeTabId === null ? null : this.tabs.get(this.activeTabId)?.view;
    const trigger = this.sessionTabBar?.querySelector<HTMLElement>(".tv-menu-btn");
    if (!view || !trigger) return;

    this.closeTerminalControlsMenu(false);

    const menu = buildControlsMenu();
    this.controlsMenuView = view;

    menu.addEventListener("click", (e) => {
      // The info glyph opens its own tip; it is not the row's control.
      if ((e.target as HTMLElement).closest(".ctx-info")) return;
      const target = (e.target as HTMLElement).closest<HTMLElement>(".ctx-item");
      if (!target || target.classList.contains("ctx-disabled")) return;
      const control = target.dataset.control;
      // A row applies its change in place: the menu stays open so several
      // settings can be changed in a row (the theme row cycles). Focus moves to
      // the row so Enter/Space repeats it and the arrows continue from here;
      // the preference events repaint the open menu. Escape, Tab, an outside
      // mousedown, the trigger and leaving the view are the close paths.
      target.focus();
      switch (control) {
        case "timestamps": view.toggleTimestamps(); break;
        case "suggestions": view.toggleSuggestions(); break;
        case "ghost-text": view.toggleGhostText(); break;
        case "auto-copy": view.toggleAutoCopy(); break;
        case "highlight": view.toggleOutputHighlight(); break;
        case "theme": view.cycleTerminalTheme(); break;
      }
    });

    // The search field is the menu's first row: typing searches the scrollback
    // as it goes, Enter steps forward and Shift+Enter back, and the step arrows
    // appear once there is more than one match to move between.
    const search = menu.querySelector<HTMLInputElement>(".ctx-search");
    const searchCount = menu.querySelector<HTMLElement>(".ctx-search-count");
    const searchNav = menu.querySelector<HTMLElement>(".ctx-search-nav");
    if (search) {
      this.controlsMenuUnsubSearch = view.onSearchResults((n) => {
        // "0" is the no-match state: an empty slot only means "not searched
        // yet", so a query that found nothing must say so.
        if (searchCount) {
          searchCount.textContent = n > 0 || search.value.length > 0 ? String(n) : "";
        }
        if (searchNav) searchNav.hidden = n < 2;
      });
      search.addEventListener("input", () => {
        view.search(search.value);
      });
      search.addEventListener("keydown", (e) => {
        if (e.key !== "Enter") return;
        // An IME confirmation is not a request to step matches; it must reach
        // the field so the composed text is committed.
        if (e.isComposing) return;
        e.preventDefault();
        e.stopPropagation();
        view.search(search.value, e.shiftKey ? -1 : 1);
      });
      for (const step of ["prev", "next"] as const) {
        searchNav
          ?.querySelector<HTMLButtonElement>(`[data-step="${step}"]`)
          ?.addEventListener("click", () => {
            view.search(search.value, step === "prev" ? -1 : 1);
          });
      }
    }

    document.body.appendChild(menu);
    this.controlsMenuEl = menu;
    this.syncTerminalControlsMenu();

    const rect = menu.getBoundingClientRect();
    const anchor = trigger.getBoundingClientRect();
    menu.style.top = `${anchor.bottom + 4}px`;
    menu.style.left = `${Math.max(4, Math.min(
      anchor.right - rect.width,
      window.innerWidth - rect.width - 4,
    ))}px`;

    trigger.setAttribute("aria-expanded", "true");
    initContextMenu(menu, () => this.closeTerminalControlsMenu());
    // The field is the reason the menu exists now: open with the caret in it
    // and the previous query selected, so typing replaces it.
    search?.focus();
    search?.select();

    // A preference change from a shortcut or another tab must reach the open
    // menu's checked state, not only the next time it opens.
    const prefEvents = [
      "comnd:timestamps", "comnd:suggestions", "comnd:ghost-text", "comnd:auto-copy",
      "comnd:output-highlight", "comnd:terminal-theme",
    ];
    const onPref = () => this.syncTerminalControlsMenu();
    for (const name of prefEvents) window.addEventListener(name, onPref);
    this.controlsMenuUnsubPrefs = () => {
      for (const name of prefEvents) window.removeEventListener(name, onPref);
    };

    this.controlsMenuOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (this.controlsMenuEl?.contains(target) || trigger.contains(target)) return;
      this.closeTerminalControlsMenu(false);
    };
    document.addEventListener("mousedown", this.controlsMenuOutside);
  }

  /** Paint the open menu from the active session's current control state. */
  private syncTerminalControlsMenu(): void {
    const view = this.activeTabId === null ? null : this.tabs.get(this.activeTabId)?.view;
    if (!view || !this.controlsMenuEl) return;
    syncControlsMenu(this.controlsMenuEl, view.getControlState());
  }

  private closeTerminalControlsMenu(restoreFocus = true): void {
    this.controlsMenuUnsubPrefs?.();
    this.controlsMenuUnsubPrefs = null;
    this.controlsMenuUnsubSearch?.();
    this.controlsMenuUnsubSearch = null;
    if (this.controlsMenuOutside) {
      document.removeEventListener("mousedown", this.controlsMenuOutside);
      this.controlsMenuOutside = null;
    }
    const hadMenu = this.controlsMenuEl !== null;
    this.controlsMenuEl?.remove();
    this.controlsMenuEl = null;
    // The marks belong to the session that opened the menu, not to whichever tab
    // is active by the time it closes — switching tabs closes it.
    if (hadMenu) this.controlsMenuView?.clearSearch();
    this.controlsMenuView = null;
    const trigger = this.sessionTabBar?.querySelector<HTMLElement>(".tv-menu-btn");
    trigger?.setAttribute("aria-expanded", "false");
    if (restoreFocus) trigger?.focus();
  }

  // ─── Close Confirm Modal ─────────────────────────────────────────

  private showCloseConfirm(hostName: string, onConfirm: () => void) {
    confirmDialog({
      title: "Close session",
      message: `Close session to <strong>${escHtml(hostName)}</strong>?<br/>Your SSH session will be terminated.`,
      confirmLabel: "Close session",
      destructive: true,
      onConfirm,
    });
  }

  private renderShortcutsModal() {
    this.shortcutsModalHandle?.close();
    this.shortcutsModalHandle = null;
    if (!this.showShortcuts) return;

    // Registry-driven grid (docs/specs/11): the modal reads the same
    // SHORTCUT_DEFS table the handlers use, so documentation cannot drift
    // from behaviour. Fixed-semantics keys (Tab, arrows, Ctrl+W) are
    // deliberately absent — they are interaction semantics, not actions.
    const items = SHORTCUT_SECTIONS.map((section) => {
      const rows = SHORTCUT_DEFS.filter((d) => d.section === section)
        .map(
          (d) => `
          <span class="shortcut-key">${escHtml(formatCombo(resolvedCombo(d.id)))}</span>
          <span class="shortcut-action">${escHtml(d.label)}</span>`,
        )
        .join("");
      return `<div class="shortcuts-section">${escHtml(SECTION_TITLES[section])}</div>${rows}`;
    }).join("");

    const handle = openModal({
      panelClass: "shortcuts-modal",
      content: `
        <h2 id="app-shortcuts-title">Keyboard Shortcuts</h2>
        <div class="shortcuts-grid">${items}</div>
        <div class="form-actions">
          <button class="btn-text" id="app-shortcuts-customize-btn">Customize</button>
          <button class="btn-primary" id="app-shortcuts-close-btn">Got it</button>
        </div>`,
      onDismiss: () => this.closeShortcutsModal(),
    });
    handle.panel.setAttribute("aria-labelledby", "app-shortcuts-title");
    this.shortcutsModalHandle = handle;
    handle.panel.querySelector("#app-shortcuts-close-btn")!.addEventListener("click", () =>
      this.closeShortcutsModal(),
    );
    handle.panel.querySelector("#app-shortcuts-customize-btn")!.addEventListener("click", () => {
      // Settings → Shortcuts owns rebinding (docs/specs/11 §Status Bar);
      // close the modal first so focus lands in the pane.
      this.closeShortcutsModal();
      this.settingsItemId = "shortcuts";
      this.showView("settings");
    });
  }

  private closeShortcutsModal() {
    this.showShortcuts = false;
    this.renderShortcutsModal();
  }

  // ─── ssh:// link handling (issue #358) ─────────────────────────────

  /**
   * Rust owns OS registration, argv capture and forwarding and queues raw
   * URLs; the frontend gates on the persisted opt-in, validates every URL and
   * opens the confirmation dialog or connects through the normal entry point.
   */
  private initSshLinkBridge(): void {
    void (async () => {
      try {
        await listen("comnd:ssh-link", () => {
          this.enqueueSshLinkDrain();
        });
      } catch (err) {
        log.warn(LogTag.Ssh, "Could not listen for ssh:// links:", err);
      }
      // Attach the listener before draining so a link queued during startup
      // cannot slip into the gap between the first drain and registration.
      this.enqueueSshLinkDrain();
    })();
  }

  private enqueueSshLinkDrain(): void {
    this.sshLinkQueue = this.sshLinkQueue
      .then(() => this.drainPendingSshLinks())
      .catch((err) => {
        log.warn(LogTag.Ssh, "ssh:// link handling failed:", err);
      });
  }

  private async readSshLinkConfig(): Promise<AppConfig | null> {
    try {
      return await getAppConfig();
    } catch (err) {
      log.warn(LogTag.Ssh, "Could not read ssh:// link settings:", err);
      showToast("Could not check ssh:// link settings", "error", 6000);
      return null;
    }
  }

  /**
   * Final policy check before a link-originated connection reaches the tab
   * router. Link admission is not a one-shot snapshot: the handler may be
   * turned off, or confirmation turned back on, while host lookup or a
   * duplicate-session prompt is pending.
   */
  private async ensureSshLinkDispatchAllowed(confirmed: boolean): Promise<boolean> {
    const config = await this.readSshLinkConfig();
    if (!config) return false;
    if (!config.ssh_link_handler) {
      log.info(LogTag.Ssh, "Ignoring ssh:// link because the handler is off");
      showToast("ssh:// link handling is off — the link was not opened", "info", 6000);
      return false;
    }
    if (config.confirm_ssh_link && !confirmed) {
      log.info(LogTag.Ssh, "Aborting ssh:// link because confirmation was turned on");
      showToast("ssh:// link confirmation is on — open the link again to confirm", "info", 6000);
      return false;
    }
    return true;
  }

  private async persistSshLinkConfirmOff(): Promise<void> {
    try {
      await setConfirmSshLink(false);
      await this.settingsScreen.reloadConfig();
    } catch (err) {
      log.warn(LogTag.Ssh, "Could not save ssh:// link confirmation setting:", err);
      showToast("Could not save the ssh:// link confirmation setting", "error", 6000);
    }
  }

  private async drainPendingSshLinks(): Promise<void> {
    for (;;) {
      let urls: string[];
      try {
        urls = await takePendingSshLinks();
      } catch (err) {
        log.warn(LogTag.Ssh, "Could not read pending ssh:// links:", err);
        return;
      }
      if (urls.length === 0) return;

      for (const raw of urls) {
        const config = await this.readSshLinkConfig();
        if (!config) return;
        if (!config.ssh_link_handler) {
          log.info(LogTag.Ssh, "Ignoring incoming ssh:// link because the handler is off");
          return;
        }
        await this.handleSshLink(raw);
      }
    }
  }

  private async handleSshLink(raw: string): Promise<void> {
    const parsed = parseSshLink(raw);
    if (!parsed.ok) {
      log.warn(LogTag.Ssh, `Rejected incoming ssh:// link: ${parsed.error}`);
      showToast(`Could not open ssh:// link: ${parsed.error}`, "error", 8000);
      return;
    }
    const { link } = parsed;

    let hosts: readonly Host[] = [];
    try {
      hosts = await getHosts();
    } catch (err) {
      log.warn(LogTag.Ssh, "Could not load hosts for ssh:// link matching:", err);
      hosts = this.navPanel.getHosts();
    }
    const savedHost = findMatchingHost(hosts, link);
    const initialUsername = (link.username ?? savedHost?.username ?? "").trim();

    // Settings may have changed while hosts were loading.
    const config = await this.readSshLinkConfig();
    if (!config) return;
    if (!config.ssh_link_handler) {
      log.info(LogTag.Ssh, "Ignoring incoming ssh:// link because the handler is off");
      return;
    }

    if (config.confirm_ssh_link) {
      const result = await openSshLinkDialog({
        link,
        initialUsername,
        savedHostName: savedHost?.display_name ?? null,
      });
      if (result.action !== "connect") return;

      // Settings may have changed while the dialog was open.
      if (!(await this.ensureSshLinkDispatchAllowed(true))) return;

      const checked = validateSshLinkUsername(result.username);
      if (!checked.ok) {
        showToast(`Could not open ssh:// link: ${checked.error}`, "error", 8000);
        return;
      }
      const resolved = resolveSshLinkHost(link, savedHost, checked.username);
      const onConnected = result.dontAskAgain
        ? () => { void this.persistSshLinkConfirmOff(); }
        : undefined;
      await this.onConnect(resolved.host, onConnected, () =>
        this.ensureSshLinkDispatchAllowed(true),
      );
      return;
    }

    if (!initialUsername) {
      const endpoint = formatSshLinkEndpoint(link);
      showToast(
        `Could not open ssh://${endpoint}: no username was given and no saved connection has one`,
        "error",
        8000,
      );
      return;
    }
    const checked = validateSshLinkUsername(initialUsername);
    if (!checked.ok) {
      showToast(`Could not open ssh:// link: ${checked.error}`, "error", 8000);
      return;
    }
    const resolved = resolveSshLinkHost(link, savedHost, checked.username);
    await this.onConnect(resolved.host, undefined, () =>
      this.ensureSshLinkDispatchAllowed(false),
    );
  }

  // ─── Side panel (docs/plans/066-plan-side-panel-undock.md) ─────────

  /**
   * The panel's state lives in `lib/side-panel.ts`; this window owns the IPC
   * edges around it — publish state to the undocked window and route the
   * actions it sends back to the active session.
   */
  private initSidePanelBridge(): void {
    window.addEventListener("comnd:terminal-events", () => {
      setSidePanelEventsEnabled(getTerminalEvents().enabled);
    });
    void initSidePanel({
      publish: () => this.publishPanelState(),
      // The main window owns the host list; the undocked window renders only
      // the resolved hostId/label that this resolver puts in the snapshot.
      resolvePeerHost: (peer) => matchNetboxPeerHost(peer, this.navPanel.getHosts()),
      // Same for live sessions: the panel carries the exact session id and
      // the tab bar's label, so Switch never has to look anything up.
      resolvePeerSession: (hostId) => this.sessionLabelForHost(hostId),
    }).then(() => {
      // An undocked panel window may have been created while we booted.
      this.publishPanelState();
    });

    void listen<SidePanelAction>("comnd:panel-action", (event) => {
      this.onPanelAction(event.payload);
    });

    // The docked home routes the same new interactions through
    // applySidePanelAction; handle them in one place so both homes agree.
    onSidePanelAction((action) => {
      if (action.type === "switch" || action.type === "open-url") {
        this.onPanelAction(action);
      }
      if (action.type === "event-filter" || action.type === "event-navigate" ||
          action.type === "files-navigate" || action.type === "files-refresh" ||
          action.type === "files-toggle-directory" ||
          action.type === "files-upload" || action.type === "files-download" ||
          action.type === "files-cancel") this.onPanelAction(action);
    });

    // The panel window's own close button (and Escape) end in Rust
    // destroying the window, which then reports back to this one.
    void listen("comnd:panel-closed", () => {
      handlePanelWindowClosed();
    });

    // A panel window that just mounted asks for the current state.
    void listen("comnd:panel-ready", () => {
      this.publishPanelState();
      this.publishPanelPreferences();
    });
  }

  /** Send the panel state to the undocked window, if it exists. */
  private publishPanelState(): void {
    const state = getSidePanelState();
    if (!state.open || !state.undocked) return;
    void emitTo("panel", "comnd:panel-state", state).catch(() => {});
  }

  /** Mirror the per-document preferences the panel window applies itself. */
  private publishPanelPreferences(): void {
    const state = getSidePanelState();
    if (!state.open || !state.undocked) return;
    void emitTo("panel", "comnd:panel-prefs", {
      theme: getAppTheme(),
      readingComfort: getReadingComfortState(),
    }).catch(() => {});
  }

  private activeView(): TerminalView | null {
    if (this.activeTabId == null) return null;
    return this.tabs.get(this.activeTabId)?.view ?? null;
  }

  /**
   * An action from the undocked window. Session-bound actions go to the active
   * tab — the session the docked panel would be showing (ADR-013).
   */
  private onPanelAction(action: SidePanelAction): void {
    switch (action.type) {
      case "files-navigate":
        void this.activeView()?.navigateFiles(action.sessionId, action.path);
        return;
      case "files-toggle-directory":
        void this.activeView()?.toggleFilesDirectory(action.sessionId, action.path);
        return;
      case "files-refresh":
        void this.activeView()?.refreshFilesPanel(action.sessionId);
        return;
      case "files-upload":
        void this.activeView()?.uploadFile(action.sessionId, action.path, action.folder);
        return;
      case "files-download":
        void this.activeView()?.downloadFile(action.sessionId, action.path, action.name, action.folder);
        return;
      case "files-cancel":
        void this.activeView()?.cancelFileTransfer(action.sessionId, action.transferId);
        return;
      case "event-filter":
        this.activeView()?.filterEvents(
          action.owner, action.query, action.ruleId, action.checked, action.queryId,
        );
        return;
      case "event-navigate":
        this.activeView()?.navigateEvent(action.owner, action.target);
        return;
      case "event-add-temporary":
        this.activeView()?.addTemporaryEvent(action.owner, action.text);
        return;
      case "event-remove-temporary":
        this.activeView()?.removeTemporaryEvent(action.owner, action.id);
        return;
      case "connect":
        this.connectHostById(action.hostId);
        return;
      case "switch":
        // An exact existing tab, never a second session to the same device.
        if (!this.tabs.has(action.sessionId)) return;
        this.activateTab(action.sessionId);
        this.showView("terminal");
        return;
      case "open-url":
        // External navigation is the main window's command, in both homes.
        openUrl(action.url).catch(() => {});
        return;
      case "play":
        this.activeView()?.playReplayById(action.id);
        return;
      case "add":
        this.activeView()?.openReplaySave();
        return;
      case "run":
        this.activeView()?.runExampleCommand(action.command);
        return;
      default:
        applySidePanelAction(action);
        if (action.type === "mode" && action.mode === "replay") {
          void this.activeView()?.refreshReplayPanel();
        }
        if (action.type === "mode" && action.mode === "events") this.activeView()?.refreshEventsPanel();
        if (action.type === "mode" && action.mode === "files") void this.activeView()?.refreshFilesPanel();
    }
  }

  private registerGlobalShortcuts() {
    window.addEventListener("keydown", (e: KeyboardEvent) => {
      // Ctrl+W — MUST pass through to remote. Prevent browser/app close.
      // Never a registry action (AGENTS.md rule 6; spec 11 Fixed table) —
      // the guard stays hardcoded and first so no override can ever
      // swallow the delete-word byte.
      if (e.ctrlKey && !e.shiftKey && e.key === "w") {
        if (this.currentView === "terminal") {
          e.preventDefault();
        }
        return;
      }

      // Open / undock / dock the side panel — terminal scope, because the
      // panel belongs to the active session (ADR-013). TerminalView's xterm
      // handler swallows the byte for this combo, so the key never reaches the
      // remote and this listener is its only owner.
      if (
        this.currentView === "terminal" && this.activeTabId &&
        matches(e, "terminal") === "toggle-side-panel"
      ) {
        e.preventDefault();
        cycleSidePanel();
        return;
      }

      // Registry-driven actions (docs/specs/11). The cases call the exact
      // code paths the old per-combo if-chains had, preventDefault at the
      // same points included.
      switch (matches(e, "global")) {
        case "toggle-kb": {
          e.preventDefault();
          if (this.currentView === "knowledge-base") {
            this.showView("connections");
          } else {
            // Detach terminal if needed (keep session alive)
            if (this.currentView === "terminal" && this.activeTabId) {
              this.onDetach(this.activeTabId);
            }
            this.showView("knowledge-base");
          }
          return;
        }

        // Ctrl+Shift+N — hide/expand the nav column (issue #287).
        case "toggle-nav":
          e.preventDefault();
          this.setNavCollapsed(!this.navCollapsed);
          return;

        // Ctrl+N — new connection, the same seam as the nav panel's
        // New Connection button (spec 11 "Also decided").
        case "new-connection":
          e.preventDefault();
          this.showView("connections");
          this.hostScreen.openNewConnection();
          return;

        // Ctrl+, — open Settings
        case "open-settings":
          e.preventDefault();
          this.showView("settings");
          return;

        // Ctrl+Shift+W / Ctrl+Shift+Q — close active tab with confirm.
        // Two registry ids, one behaviour: both were promised by the old
        // help modal and stay separately mappable (spec 11 "Also decided").
        case "close-session-tab":
        case "disconnect":
          if (this.currentView === "terminal" && this.activeTabId) {
            e.preventDefault();
            this.closeTab(this.activeTabId);
          }
          return;

        // Ctrl+= / Ctrl++ — zoom in
        case "font-zoom-in":
          if (this.currentView === "terminal" && this.activeTabId) {
            e.preventDefault();
            setTerminalFontSize(getTerminalFontSize() + 2);
          }
          return;

        // Ctrl+- — zoom out
        case "font-zoom-out":
          if (this.currentView === "terminal" && this.activeTabId) {
            e.preventDefault();
            setTerminalFontSize(getTerminalFontSize() - 2);
          }
          return;

        // Ctrl+0 — zoom reset
        case "font-zoom-reset":
          if (this.currentView === "terminal" && this.activeTabId) {
            e.preventDefault();
            setTerminalFontSize(TERMINAL_FONT_DEFAULT);
          }
          return;

        // / — focus global search (bareKeyOnly gate lives in the matcher)
        case "focus-search":
          e.preventDefault();
          this.globalSearch?.focus();
          return;

        // ? — toggle shortcuts modal (bareKeyOnly gate lives in the matcher)
        case "shortcuts-modal":
          e.preventDefault();
          this.showShortcuts = !this.showShortcuts;
          this.renderShortcutsModal();
          return;
      }

      // Escape — from KB / settings view, return to connections.
      // Open modals handle Escape themselves (modal shell, capture phase).
      // Not a registry action: fixed cascade semantics (spec 11 Fixed table).
      if (e.key === "Escape" && !e.ctrlKey && !e.altKey && !e.metaKey) {
        if (this.currentView === "knowledge-base" || this.currentView === "settings") {
          e.preventDefault();
          this.showView("connections");
          return;
        }
      }
    });
  }
}

/**
 * The undocked panel is its own OS window and mounts the panel component only:
 * no App, no terminal, no SSH. Everything it shows arrives from the main
 * window over `comnd:panel-state`.
 */
async function bootstrap(): Promise<void> {
  let label = "main";
  try {
    label = getCurrentWindow().label;
  } catch {
    // Not under Tauri (unit test) — treat it as the main window.
  }

  if (label === "panel") {
    document.documentElement.dataset.comndWindow = "panel";
    setAppTheme(getAppTheme());
    applyReadingComfort();
    // The panel window has its own registry (no App): without this its matcher
    // keeps the default binding and a rebound Dock shortcut is dead here.
    await initShortcuts();
    const { mountPanelWindowInAppRoot } = await import("./components/panel-window");
    const root = document.getElementById("app");
    if (root) mountPanelWindowInAppRoot(root);
    return;
  }

  document.documentElement.dataset.comndWindow = "main";
  await holdWindowClose();
  if (import.meta.env.MODE === "smoke") {
    void import("./lib/smoke-mutation")
      .then((m) => m.applySmokeMutation())
      .catch(() => {})
      .finally(() => startApp(() => new App()));
  } else {
    startApp(() => new App());
  }
}

/**
 * Closing the window must not silently terminate live SSH sessions: the tab
 * close path asks first (showCloseConfirm), so quitting does too. The count
 * and the copy come from describeWindowClose(); App supplies the tab states.
 *
 * A docked width dragged inside its 400 ms debounce would also be lost on
 * close, so every close — confirmed or not — awaits the flush first.
 */
async function holdWindowClose(): Promise<void> {
  let state: "idle" | "prompting" | "closing" = "idle";
  // Settles once the confirmed close's width write has finished. A second flush
  // would find no pending timer and return at once, so a close request racing
  // the confirmed one has to await this instead of calling the flush again.
  let closingFlush: Promise<void> = Promise.resolve();

  const onCloseRequested = async (event: CloseRequestedEvent) => {
    // A request while the prompt is up must not stack a second dialog, and one
    // that races the confirmed close must not prompt again.
    if (state === "prompting") {
      event.preventDefault();
      return;
    }
    if (state === "closing") {
      // The confirmed close is passing through (destroy() in flight, or the
      // close() fallback). Let it continue once the width write settles, and
      // re-arm for a refused close.
      await closingFlush;
      state = "idle";
      return;
    }

    const prompt = describeWindowClose(sessionStatesForClose());
    if (!prompt) {
      // Nothing live to lose — the path before this guard existed.
      await flushSidePanelWidth();
      return;
    }

    event.preventDefault();
    state = "prompting";
    confirmDialog({
      title: prompt.title,
      message: prompt.message,
      confirmLabel: prompt.confirmLabel,
      destructive: true,
      onConfirm: () => {
        state = "closing";
        // destroy() forces the close instead of emitting close-requested, so
        // the confirmation cannot re-enter itself.
        closingFlush = flushSidePanelWidth();
        void closingFlush
          .then(() => getCurrentWindow().destroy())
          .catch(() => {
            // destroy() refused or failed: close() still re-enters this
            // handler and is let through by the "closing" state.
            void getCurrentWindow()
              .close()
              .catch(() => {
                state = "idle";
              });
          });
      },
      onCancel: () => {
        // Cancel/Esc/backdrop: nothing is torn down, so nothing to undo.
        state = "idle";
      },
    });
  };

  try {
    await getCurrentWindow().onCloseRequested(onCloseRequested);
  } catch {
    // Not under Tauri (unit test) — there is no close to hold.
  }
}

void bootstrap();
