/**
 * Session tab coordination — owns the tab map, the active tab id and the
 * duplicate-session guard (issue #360, ADR-013).
 *
 * Tabs are keyed by session id, never host id: two live sessions to the same
 * host are independent tabs. The App passes narrow DOM/IPC effect ports; this
 * module decides open, activate, close, removal and duplicate-session
 * transitions on top of the pure helpers in tab-state.ts, session-close.ts,
 * duplicate-session.ts and session-label.ts.
 */

import {
  getAppConfig, type AppConfig, type Host,
} from "./tauri-api";
import type { AppView } from "./app-view";
import type { NetBoxPeerSession } from "./netbox-peer";
import type { SessionMenuTab } from "./session-menu";
import { sessionTabLabels, type SessionTabLabel } from "./session-label";
import {
  activateTab as activateTabState, closeTab as closeTabState, type TabState,
} from "./tab-state";
import { shouldConfirmSessionClose } from "./session-close";
import {
  countLiveSessions, isLiveSession, normalizeDuplicateSessionPolicy,
  resolveDuplicateSessionAction, resolveSessionLimit, type DuplicateSessionPolicy,
  type SessionLifecycle,
} from "./duplicate-session";
import {
  openDuplicateSessionDialog, policyForRememberedChoice,
  type DuplicateSessionDialogOptions, type DuplicateSessionDialogResult,
} from "./duplicate-session-dialog";
import { connectAccountKey, isSameConnectAccount } from "./ssh-link";
import { mintSessionId } from "./session-id";
import { log, LogTag } from "./logger";

/** Narrow view of a session tab as seen by the tab coordinator. */
export interface SessionTabView {
  readonly connectionStatus: SessionLifecycle;
  connect(host: Host, sessionId: number): Promise<void>;
  disconnect(): Promise<void> | void;
  setShown(shown: boolean): void;
  setPanelActive(active: boolean): void;
  fit(): void;
  applyChromeTint(): void;
  focus(): void;
  whenConnected(cb: () => void): void;
}

export interface SessionTab<V extends SessionTabView = SessionTabView> {
  /** Tab key — the SSH session id, not the host id. */
  sessionId: number;
  host: Host;
  view: V;
  wrapper: HTMLElement;
}

export interface CreatedSessionTab<V extends SessionTabView = SessionTabView> {
  view: V;
  wrapper: HTMLElement;
}

export interface SessionTabsDeps<V extends SessionTabView = SessionTabView> {
  /** Create and mount the wrapper and view for a new session id. */
  createTab(sessionId: number, host: Host, onConnected?: () => void): CreatedSessionTab<V>;
  showTabWrapper(tab: SessionTab<V>, visible: boolean): void;
  removeTabWrapper(tab: SessionTab<V>): void;
  getView(): AppView;
  showView(view: AppView): void;
  refreshTabBar(): void;
  refreshStatusBar(): void;
  refreshTabFacts(sessionId: number): void;
  refreshSessionDots(): void;
  refreshHostScreen(): void;
  sessionsChanged(): void;
  closeSidePanel(): void;
  restoreConnectionsKeyboard(): void;
  confirmClose(hostName: string, onConfirm: () => void): void;
  scheduleFrame(cb: () => void): void;
  mintSessionId?: () => number;
  readConfig?: () => Promise<AppConfig>;
  promptDuplicate?: (options: DuplicateSessionDialogOptions) => Promise<DuplicateSessionDialogResult>;
  persistDuplicatePolicy: (policy: DuplicateSessionPolicy) => Promise<void>;
}

export class SessionTabs<V extends SessionTabView = SessionTabView> {
  private readonly tabs = new Map<number, SessionTab<V>>();
  private tabId: number | null = null;
  /** Account keys with a duplicate-session prompt on screen. */
  private readonly pendingDuplicatePrompt = new Set<string>();

  constructor(private readonly deps: SessionTabsDeps<V>) {}

  /** Active tab key, or null when there is none. */
  get activeTabId(): number | null {
    return this.tabId;
  }

  get size(): number {
    return this.tabs.size;
  }

  has(sessionId: number): boolean {
    return this.tabs.has(sessionId);
  }

  get(sessionId: number): SessionTab<V> | null {
    return this.tabs.get(sessionId) ?? null;
  }

  entries(): IterableIterator<[number, SessionTab<V>]> {
    return this.tabs.entries();
  }

  /** Host ids with at least one tab, for the host list and nav dots. */
  get activeSessions(): Set<string> {
    return new Set([...this.tabs.values()].map((t) => t.host.id));
  }

  /** Sessions occupying a backend slot — live states only. */
  get liveSessionCount(): number {
    return countLiveSessions([...this.tabs.values()].map((t) => t.view.connectionStatus));
  }

  activeView(): V | null {
    if (this.tabId === null) return null;
    return this.tabs.get(this.tabId)?.view ?? null;
  }

  lifecycleStates(): SessionLifecycle[] {
    return [...this.tabs.values()].map((t) => t.view.connectionStatus);
  }

  sessionMenuTabs(): SessionMenuTab[] {
    return [...this.tabs.values()].map((tab) => ({
      sessionId: tab.sessionId,
      hostId: tab.host.id,
      displayName: tab.host.display_name,
      status: tab.view.connectionStatus,
    }));
  }

  tabLabels(): Map<number, SessionTabLabel> {
    return sessionTabLabels(
      [...this.tabs.values()].map((tab) => ({
        sessionId: tab.sessionId,
        hostId: tab.host.id,
        displayName: tab.host.display_name,
      })),
    );
  }

  /**
   * The live session for a NetBox peer's matched host, named exactly as its
   * tab. Oldest live session wins; no live session means no label.
   */
  sessionLabelForHost(hostId: string): NetBoxPeerSession | null {
    const tabs = [...this.tabs.values()];
    const live = tabs.find(
      (tab) => tab.host.id === hostId && isLiveSession(tab.view.connectionStatus),
    );
    if (!live) return null;
    const labels = this.tabLabels();
    return {
      sessionId: live.sessionId,
      label: labels.get(live.sessionId)?.accessibleLabel ?? live.host.display_name,
    };
  }

  /**
   * Connect entry point. Applies the duplicate-session policy when the host
   * already has a live session (issue #67).
   */
  async connect(
    host: Host,
    onConnected?: () => void,
    beforeDispatch?: () => Promise<boolean>,
  ): Promise<void> {
    const accountKey = connectAccountKey(host);
    const openForHost = [...this.tabs.values()].filter(
      (t) => isSameConnectAccount(t.host, host) && isLiveSession(t.view.connectionStatus),
    );

    if (openForHost.length > 0) {
      if (this.pendingDuplicatePrompt.has(accountKey)) return;
      this.pendingDuplicatePrompt.add(accountKey);
      try {
        let policy: DuplicateSessionPolicy = "ask";
        // null = the cap could not be read; that is unknown, not unlimited.
        let maxSessions: number | null = null;
        try {
          const config = await (this.deps.readConfig ?? getAppConfig)();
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
          const result = await (this.deps.promptDuplicate ?? openDuplicateSessionDialog)({
            deviceName: host.display_name,
            atLimit: limit === "at",
            maxSessions: maxSessions ?? 0,
            limitUnknown: limit === "unknown",
          });

          const remembered = policyForRememberedChoice(result.choice, result.remember);
          if (remembered) {
            try {
              await this.deps.persistDuplicatePolicy(remembered);
            } catch (err) {
              log.warn(LogTag.App, "Could not save duplicate session policy:", err);
            }
          }

          if (result.choice === "cancel") {
            this.deps.restoreConnectionsKeyboard();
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
    this.open(host, onConnected);
  }

  /**
   * Activate the oldest live session for a host and account. When a live
   * session is focused, run `onConnected` only once it is connected.
   */
  private focusExistingSession(host: Host, onConnected?: () => void): void {
    const candidates = [...this.tabs.values()].filter((t) => isSameConnectAccount(t.host, host));
    const live = candidates.find((t) => isLiveSession(t.view.connectionStatus));
    const existing = live ?? candidates[0];
    if (!existing) return;
    this.activate(existing.sessionId);
    this.deps.showView("terminal");
    if (live && onConnected) live.view.whenConnected(onConnected);
  }

  /** Create an independent session and its own tab. */
  open(host: Host, onConnected?: () => void): SessionTab<V> {
    const sessionId = (this.deps.mintSessionId ?? mintSessionId)();
    const { view, wrapper } = this.deps.createTab(sessionId, host, onConnected);
    const tab: SessionTab<V> = { sessionId, host, view, wrapper };
    this.tabs.set(sessionId, tab);
    this.activate(sessionId);
    this.deps.showView("terminal");
    this.deps.refreshSessionDots();

    view.connect(host, sessionId).catch((err) => {
      log.error(LogTag.Ssh, "Connect failed:", err);
    });
    return tab;
  }

  activate(sessionId: number): void {
    const tab = this.tabs.get(sessionId);
    if (!tab) return;
    this.tabId = sessionId;

    const order = activateTabState(this.tabStates(), sessionId);
    for (const t of order) {
      const entry = this.tabs.get(t.id);
      if (entry) {
        this.deps.showTabWrapper(entry, t.active);
        // Retro highlighting applies lazily: a hidden tab keeps its pending
        // pass until it is the one the terminal view is showing.
        entry.view.setShown(t.active && this.deps.getView() === "terminal");
      }
    }

    // One app-wide panel follows the active tab (ADR-013).
    for (const t of this.tabs.values()) {
      t.view.setPanelActive(t.sessionId === sessionId);
    }

    this.deps.scheduleFrame(() => {
      tab.view.fit();
      tab.view.applyChromeTint();
      tab.view.focus();
    });

    this.deps.refreshTabBar();
    this.deps.refreshStatusBar();
  }

  /** Toggle terminal visibility when switching views. */
  setTerminalShown(shown: boolean): void {
    for (const t of this.tabs.values()) {
      t.view.setShown(shown && t.sessionId === this.tabId);
    }
  }

  /** Ask before closing a live session; dead tabs close silently. */
  requestClose(sessionId: number): void {
    const tab = this.tabs.get(sessionId);
    if (!tab) return;

    const doClose = () => {
      void tab.view.disconnect();
    };

    if (!shouldConfirmSessionClose(tab.view.connectionStatus)) {
      doClose();
      return;
    }

    this.deps.confirmClose(tab.host.display_name, doClose);
  }

  /** Drop a tab; other tabs, including duplicates to the same host, stay. */
  remove(sessionId: number): void {
    const tab = this.tabs.get(sessionId);
    if (tab) {
      this.tabs.delete(sessionId);
      this.deps.removeTabWrapper(tab);
    }
    this.deps.refreshSessionDots();

    if (this.tabId === sessionId) {
      this.tabId = null;
      const next = closeTabState(this.tabStates(), sessionId);
      if (next.length > 0) {
        this.activate(next[next.length - 1].id);
      } else if (this.deps.getView() === "terminal") {
        this.deps.showView("connections");
      }
    }
    this.deps.refreshTabBar();
    this.deps.refreshStatusBar();
    this.deps.refreshHostScreen();
    this.deps.sessionsChanged();
    if (this.tabs.size === 0) this.deps.closeSidePanel();
  }

  /** Transport dropped but the tab stays for Reconnect; refresh live markers. */
  connectionLost(sessionId: number): void {
    this.deps.refreshSessionDots();
    this.deps.refreshTabFacts(sessionId);
    this.deps.refreshTabBar();
    this.deps.refreshStatusBar();
    this.deps.refreshHostScreen();
    this.deps.sessionsChanged();
  }

  private tabStates(): TabState<number>[] {
    return [...this.tabs.keys()].map((sessionId) => ({
      id: sessionId,
      active: sessionId === this.tabId,
    }));
  }
}
